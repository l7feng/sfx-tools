//! 单声卡工作线程；只有显式播放命令打开设备。波形读取不打开声卡。
use crate::catalog::CatalogState;
use rodio::{OutputStream, OutputStreamHandle, Sink, Source};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs::{self, File}, io::Read, path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex, OnceLock, atomic::{AtomicBool, AtomicUsize, Ordering}, mpsc::{self, Receiver, SyncSender, TrySendError}},
    time::{Duration, Instant, UNIX_EPOCH},
};

const COMMAND_TIMEOUT: Duration = Duration::from_secs(8);
/// 波形一律覆盖整条音频，不再按秒数截断。这里只保留「文件头读不到时长」时的安全上限，
/// 防止无限合成源把分析拖死（约 4.5 分钟 @44.1kHz 双声道）。
const WAVE_MAX_SAMPLES: u64 = 24_000_000;
/// 绝对样本上限（约 6 小时 @44.1kHz 双声道），仅防御文件头时长损坏的异常输入。
const WAVE_ABSOLUTE_MAX_SAMPLES: u64 = 2_000_000_000;
const WAVE_MAX_PEAKS: usize = 4096;
// 列表小波形「简化模式」：整条音频压缩成一条 512 峰单色包络，不做声道分轨。
// 提速来自单条包络、恒定内存的流式降采样与缓存复用，绝不靠只画前一段。
const WAVE_MINI_PEAKS: usize = 512;
const WAVE_MINI_BUCKET_DIVISOR: u64 = 2_000;
/// 波形解码并发闸门（2026-12-15）：列表行可以并行解码（最多 fg_limit 个前台任务），
/// 后台预热只在没有前台任务时跑一个，避免抢走正在看的波形和 CPU。
#[derive(Clone,Copy,PartialEq,Eq)]
enum WavePriority { Foreground, Background }
struct WaveGateState { active_fg:usize, active_bg:usize, waiting_fg:usize }
struct WaveDecodeGate { state:Mutex<WaveGateState>, ready:Condvar, fg_limit:usize }
struct WaveSlot<'a>{ gate:&'a WaveDecodeGate, background:bool }
impl Drop for WaveSlot<'_>{
    fn drop(&mut self){
        if let Ok(mut state)=self.gate.state.lock(){
            if self.background{state.active_bg=state.active_bg.saturating_sub(1);}else{state.active_fg=state.active_fg.saturating_sub(1);}
            self.gate.ready.notify_all();
        }
    }
}
impl WaveDecodeGate{
    fn new()->Self{Self::with_limit(std::thread::available_parallelism().map(|n|n.get().clamp(2,3)).unwrap_or(2))}
    fn with_limit(fg_limit:usize)->Self{Self{state:Mutex::new(WaveGateState{active_fg:0,active_bg:0,waiting_fg:0}),ready:Condvar::new(),fg_limit:fg_limit.max(1)}}
    fn acquire(&self,priority:WavePriority)->Result<WaveSlot<'_>,String>{
        let mut state=self.state.lock().map_err(|_|"波形分析锁不可用".to_string())?;
        match priority{
            WavePriority::Foreground=>{
                state.waiting_fg+=1;
                while state.active_fg>=self.fg_limit{
                    state=match self.ready.wait(state){Ok(next)=>next,Err(poison)=>poison.into_inner()};
                }
                state.waiting_fg=state.waiting_fg.saturating_sub(1);
                state.active_fg+=1;
            }
            WavePriority::Background=>{
                // 后台只在没有任何前台等待/解码时拿一个槽位，确保滚动列表时预热自动让路。
                while state.waiting_fg>0||state.active_fg>0||state.active_bg>=1{
                    state=match self.ready.wait(state){Ok(next)=>next,Err(poison)=>poison.into_inner()};
                }
                state.active_bg+=1;
            }
        }
        Ok(WaveSlot{gate:self,background:priority==WavePriority::Background})
    }
}
static WAVE_GATE:OnceLock<WaveDecodeGate>=OnceLock::new();
fn wave_gate()->&'static WaveDecodeGate{WAVE_GATE.get_or_init(WaveDecodeGate::new)}

#[cfg(test)]
#[path = "wave_acceptance.rs"]
mod acceptance;
#[cfg(test)]
#[path = "wave_bench.rs"]
mod bench;

#[derive(Clone, Debug, Serialize)]
pub struct PlayerSnapshot {
    pub id: Option<String>, pub state: String, pub position: f64,
    pub duration: Option<f64>, pub volume: f32, pub looping: bool, pub error: Option<String>,
}
impl Default for PlayerSnapshot {
    fn default() -> Self {
        Self { id:None, state:"idle".into(), position:0.0, duration:None, volume:0.8, looping:false, error:None }
    }
}

#[derive(Clone)]
pub struct PlayerState { inner:Arc<Inner> }
struct Inner {
    sender:Mutex<Option<SyncSender<Request>>>,
    snapshot:Arc<Mutex<PlayerSnapshot>>,
    /// 用户选择的输出设备名；空串或 "default" 表示系统默认。
    device:Arc<Mutex<String>>,
}
enum Command { Load { id:String, path:PathBuf, position:f64, stop_if_same:bool }, Control { action:String, value:Option<f64> } }
struct Request {
    command:Command, response:SyncSender<Result<PlayerSnapshot,String>>,
    cancelled:Arc<AtomicBool>, deadline:Instant,
}
impl PlayerState {
    pub fn new() -> Self {
        Self { inner:Arc::new(Inner {
            sender:Mutex::new(None), snapshot:Arc::new(Mutex::new(PlayerSnapshot::default())),
            device:Arc::new(Mutex::new(String::new())),
        }) }
    }
    /// 界面切换输出设备；设备不存在或已拔出时 start_audio 自动回落系统默认。
    pub fn set_output_device(&self,name:String){
        let value=if name.trim().is_empty()||name=="default"{String::new()}else{name};
        if let Ok(mut slot)=self.inner.device.lock(){*slot=value;}
    }
    pub(crate) fn play_derived(&self,id:String,path:PathBuf)->Result<PlayerSnapshot,String>{self.request(Command::Load{id,path,position:0.0,stop_if_same:false})}
    fn snapshot(&self) -> Result<PlayerSnapshot,String> {
        self.inner.snapshot.lock().map(|v|v.clone()).map_err(|_|"播放器状态锁不可用".into())
    }
    fn request(&self,command:Command) -> Result<PlayerSnapshot,String> {
        let sender = {
            let mut slot=self.inner.sender.lock().map_err(|_|"播放器命令锁不可用".to_string())?;
            if slot.is_none() {
                let (tx,rx)=mpsc::sync_channel(1);
                let snapshot=self.inner.snapshot.clone();
                let device=self.inner.device.clone();
                std::thread::Builder::new().name("sound-workbench-player".into())
                    .spawn(move||{
                        let recovery=snapshot.clone();
                        if std::panic::catch_unwind(std::panic::AssertUnwindSafe(||worker(rx,snapshot,device))).is_err(){
                            if let Ok(mut state)=recovery.lock(){fail(&mut state,"音频线程异常退出，已释放播放资源；请重新发起播放。".into());}
                        }
                    }).map_err(|e|format!("无法启动音频线程：{e}"))?;
                *slot=Some(tx);
            }
            slot.as_ref().unwrap().clone()
        };
        let (response,answer)=mpsc::sync_channel(1);
        let cancelled=Arc::new(AtomicBool::new(false));
        let request=Request {command,response,cancelled:cancelled.clone(),deadline:Instant::now()+COMMAND_TIMEOUT};
        match sender.try_send(request) {
            Ok(())=>{},
            Err(TrySendError::Full(_))=>return Err("播放器正在处理其他操作，请稍后重试。".into()),
            Err(TrySendError::Disconnected(_))=>{
                if let Ok(mut slot)=self.inner.sender.lock(){*slot=None;}
                return Err("音频线程已退出；请重新发起播放。".into());
            }
        }
        match answer.recv_timeout(COMMAND_TIMEOUT) {
            Ok(result)=>result,
            Err(mpsc::RecvTimeoutError::Timeout)=>{
                cancelled.store(true,Ordering::Release);
                Err("音频操作等待超过8秒；设备或文件系统可能仍在处理，未宣称已强制取消。请查看播放器状态后重试。".into())
            },
            Err(_)=>Err("音频线程未能返回结果，请重新发起播放。".into()),
        }
    }
}

struct Playing {
    sink:Sink,
    // Decoder preview seeking happens before Sink's position tracker starts.
    position_offset:f64,
    handle:OutputStreamHandle,
    _stream:OutputStream,
}
// rodio 0.20.1's Symphonia adapter miscomputes fractional duration, then
// clamps valid seeks to EOF. Keep playback on a direct, time-base-aware source.
pub(crate) struct PlaybackSource {
    path:PathBuf,
    format:Box<dyn symphonia::core::formats::FormatReader>,
    codec:Box<dyn symphonia::core::codecs::Decoder>,
    track:u32, base:symphonia::core::units::TimeBase,
    rate:u32, channels:u16, duration:Option<Duration>,
    buffer:Vec<f32>, offset:usize, ended:bool, last_error:Option<String>,
}
impl PlaybackSource {
    pub(crate) fn open(path:&Path)->Result<Self,String>{
        use symphonia::core::{io::MediaSourceStream,probe::Hint};
        let stream=MediaSourceStream::new(Box::new(File::open(path).map_err(|e|e.to_string())?),Default::default());
        let mut hint=Hint::new();if let Some(ext)=path.extension().and_then(|e|e.to_str()){hint.with_extension(ext);}
        // MP3有效时长已在duration.rs扣除编码延迟/尾部填充；解码也必须做同一裁切。
        // 此处开启gapless只影响包时间戳与解码采样，不再次扣减独立计算的时长。
        let format_options=symphonia::core::formats::FormatOptions{enable_gapless:true,..Default::default()};
        let probed=symphonia::default::get_probe().format(&hint,stream,&format_options,&Default::default()).map_err(|e|e.to_string())?;
        let track=probed.format.default_track().ok_or("没有音频轨道")?;
        let params=&track.codec_params;
        let rate=params.sample_rate.ok_or("缺少采样率")?;
        // AAC in MP4：声道配置可能只在首个可解码帧里，文件头给不出；先置0，由fill首帧认领。
        let channels=params.channels.map(|value|value.count() as u16).unwrap_or(0);
        if rate==0{return Err("音频规格无效".into());}
        let base=params.time_base.unwrap_or(symphonia::core::units::TimeBase::new(1,rate));
        let codec=symphonia::default::get_codecs().make(params,&Default::default()).map_err(|e|e.to_string())?;
        let mut source=Self{path:path.to_path_buf(),track:track.id,format:probed.format,codec,base,rate,channels,
            duration:crate::duration::seconds(path).map(Duration::from_secs_f64),buffer:Vec::new(),offset:0,ended:false,last_error:None};
        source.fill(None)?;Ok(source)
    }
    /// 流式渲染需要区分正常结束与解码失败；读取此状态不会打开声卡。
    pub(crate) fn decode_error(&self)->Option<String>{self.last_error.clone()}
    fn decode_failure(&mut self,message:String)->String{self.last_error=Some(message.clone());message}
    fn fill(&mut self,target:Option<u64>)->Result<(),String>{
        use symphonia::core::audio::SampleBuffer;
        loop {
            let packet=match self.format.next_packet(){
                Ok(packet)=>packet,
                Err(symphonia::core::errors::Error::IoError(error)) if error.kind()==std::io::ErrorKind::UnexpectedEof=>return Err(error.to_string()),
                Err(error)=>return Err(self.decode_failure(format!("读取音频包失败：{error}"))),
            };
            if packet.track_id()!=self.track{continue;}
            let decoded=match self.codec.decode(&packet){
                Ok(decoded)=>decoded,
                Err(error)=>{let message=format!("解码音频包失败：{error}");self.last_error=Some(message.clone());return Err(message);},
            };
            let spec=*decoded.spec();
            if self.channels==0{
                self.channels=spec.channels.count() as u16;
                if self.channels==0{return Err(self.decode_failure("音频规格无效".into()));}
            }
            if spec.rate!=self.rate || spec.channels.count()!=self.channels as usize{return Err(self.decode_failure("不支持播放中改变采样规格".into()));}
            let mut buffer=SampleBuffer::<f32>::new(decoded.capacity() as u64,spec);
            buffer.copy_interleaved_ref(decoded);
            self.buffer=buffer.samples().to_vec();self.offset=0;
            if let Some(target)=target {
                // Packet timestamps are time-base ticks, not necessarily sample frames.
                let delta=self.base.calc_time(target.saturating_sub(packet.ts()));
                let frames=((delta.seconds as f64+delta.frac)*self.rate as f64).round() as usize;
                self.offset=frames.saturating_mul(self.channels as usize).min(self.buffer.len());
            }
            if self.offset<self.buffer.len(){return Ok(());}
        }
    }
    fn seek_to(&mut self,pos:Duration)->Result<(),String>{
        use symphonia::core::formats::{SeekMode,SeekTo};
        if self.duration.is_some_and(|d|pos>d){return Err("定位位置超出音频范围".into());}
        if self.duration==Some(pos){self.buffer.clear();self.offset=0;self.ended=true;return Ok(());}
        // FLAC's demuxer retains parser state at EOF: a reused seek(0) can
        // return only the last partial packet. Reopen for a clean demuxer and
        // codec, then use indexed seeking; never decode the whole prefix.
        // Commit only after success, so a failed seek keeps the current source.
        let mut next=Self::open(&self.path)?;
        if !pos.is_zero(){
            let result=next.format.seek(SeekMode::Accurate,SeekTo::Time{time:pos.as_secs_f64().into(),track_id:Some(next.track)}).map_err(|e|e.to_string())?;
            next.codec.reset();next.buffer.clear();next.offset=0;
            next.fill(Some(result.required_ts))?;
        }
        *self=next;Ok(())
    }
}
impl Iterator for PlaybackSource {
    type Item=f32;
    fn next(&mut self)->Option<f32>{
        if self.ended{return None;}
        if self.offset>=self.buffer.len() && self.fill(None).is_err(){self.ended=true;return None;}
        let value=self.buffer.get(self.offset).copied();self.offset+=1;value
    }
}
impl Source for PlaybackSource {
    fn current_frame_len(&self)->Option<usize>{Some(self.buffer.len().saturating_sub(self.offset))}
    fn channels(&self)->u16{self.channels}
    fn sample_rate(&self)->u32{self.rate}
    fn total_duration(&self)->Option<Duration>{self.duration}
    fn try_seek(&mut self,pos:Duration)->Result<(),rodio::source::SeekError>{
        self.seek_to(pos).map_err(|e|rodio::source::SeekError::Other(Box::new(std::io::Error::other(e))))
    }
}
fn prepared_source(path:&Path,position:f64)->Result<(PlaybackSource,Option<f64>),String>{
    let mut source=PlaybackSource::open(path)?;
    // 时长按文件头自算，不用 rodio 的 total_duration()（0.20.1 换算缺陷，见 duration.rs）。
    let duration=crate::duration::seconds(path);
    if source.channels()==0 || source.sample_rate()==0 {return Err("音频格式信息无效".into());}
    if position>0.0 {
        if !position.is_finite() || position<0.0 || duration.is_some_and(|seconds|position>seconds){return Err("试听位置超出音频范围".into());}
        source.try_seek(Duration::from_secs_f64(position)).map_err(|e|format!("当前音频无法定位试听：{e}"))?;
    } else {validate_preview(position,duration.unwrap_or(f64::MAX))?;}
    Ok((source,duration))
}
/// 波形现在覆盖全长，试听位置的边界由调用方按真实文件时长给出，不再限制在前 60 秒。
fn validate_preview(position:f64,bound:f64)->Result<(),String>{
    if !position.is_finite() || position<0.0 || position>bound{
        return Err("试听位置超出音频范围".into());
    }
    Ok(())
}
/// 优先打开用户指定的声卡；找不到或打开失败（例如设备被拔掉）时静默回落系统默认。
fn open_output(device:&Arc<Mutex<String>>)->Result<(OutputStream,OutputStreamHandle),String>{
    let name=device.lock().map(|value|value.clone()).unwrap_or_default();
    if !name.is_empty(){
        if let Some(found)=crate::settings_ops::find_output_device(&name){
            if let Ok(pair)=OutputStream::try_from_device(&found){return Ok(pair);}
        }
    }
    OutputStream::try_default().map_err(|e|format!("无法打开音频输出：{e}"))
}
fn start_audio(path:&Path,volume:f32,position:f64,cancelled:&AtomicBool,device:&Arc<Mutex<String>>)->Result<(Playing,Option<f64>),String> {
    let (source,duration)=prepared_source(path,position)?;
    if cancelled.load(Ordering::Acquire){return Err("播放准备已超时，本次未开始发声。".into());}
    let (stream,handle)=open_output(device)?;
    let sink=Sink::try_new(&handle).map_err(|e|format!("创建播放通路失败：{e}"))?;
    sink.pause();sink.set_volume(volume);sink.append(source);
    if cancelled.load(Ordering::Acquire){return Err("播放准备已超时，本次未开始发声。".into());}
    sink.play();
    Ok((Playing{sink,position_offset:position,handle,_stream:stream},duration))
}
fn publish(shared:&Mutex<PlayerSnapshot>,snapshot:&PlayerSnapshot) {
    if let Ok(mut value)=shared.lock(){*value=snapshot.clone();}
}
fn fail(snapshot:&mut PlayerSnapshot,message:String) {
    snapshot.state="error".into();snapshot.error=Some(message);
}
fn numeric(value:Option<f64>,label:&str)->Result<f64,String> {
    value.filter(|v|v.is_finite()).ok_or_else(||format!("{label}需要有限数值"))
}
fn validate_control(action:&str,value:Option<f64>,duration:Option<f64>)->Result<(),String> {
    match action {
        "pause"|"resume"|"stop"=>Ok(()),
        "volume"=>{let v=numeric(value,"音量")?;if !(0.0..=1.0).contains(&v){Err("音量必须在0到1之间".into())}else{Ok(())}},
        "loop"=>{let v=numeric(value,"循环状态")?;if v!=0.0&&v!=1.0{Err("循环状态只能为0或1".into())}else{Ok(())}},
        "seek"=>{
            let v=numeric(value,"定位秒数")?;
            if v<0.0 || duration.is_some_and(|d|v>d){return Err("定位位置超出音频范围".into());}
            Duration::try_from_secs_f64(v).map(|_|()).map_err(|_|"定位秒数超出可处理范围".into())
        },
        _=>Err("未知播放控制操作".into()),
    }
}
/// 没有活动播放通道时（已停止 / 已播完），定位只移动播放头并进入「已暂停（已定位）」，
/// 不打开声卡；随后 resume / 播放从该位置开始。
fn cue_position(snapshot:&mut PlayerSnapshot,position:f64) {
    snapshot.position=position;
    snapshot.state="paused".into();
}
/// 无 sink 时 resume 的起点：只有暂停/已定位状态沿用播放头，停止/已结束仍从头部开始。
fn resume_start_position(snapshot:&PlayerSnapshot)->f64 {
    if snapshot.state=="paused"{snapshot.position.max(0.0)}else{0.0}
}
/// 再次点击正在试听/暂停的同一条素材小波形时切到停止；已停止/已结束或无活动声道的「已暂停（已定位）」不拦截，仍从点击位置试听。
fn preview_toggle_stops(snapshot:&PlayerSnapshot,active_sink:bool,id:&str)->bool {
    active_sink && snapshot.id.as_deref()==Some(id) && matches!(snapshot.state.as_str(),"playing"|"paused")
}
fn worker(receiver:Receiver<Request>,shared:Arc<Mutex<PlayerSnapshot>>,device:Arc<Mutex<String>>) {
    let mut snapshot=PlayerSnapshot::default();
    let mut playing:Option<Playing>=None;
    let mut last:Option<(String,PathBuf)>=None;
    loop {
        match receiver.recv_timeout(Duration::from_millis(25)) {
            Ok(request)=>{
                if request.cancelled.load(Ordering::Acquire)||Instant::now()>request.deadline {
                    let _=request.response.send(Err("排队操作已超时，未执行。".into()));continue;
                }
                let result:Result<(),String>=(||{
                    match request.command {
                        Command::Load{id,path,position,stop_if_same}=>{
                            let active_sink=playing.as_ref().is_some_and(|audio|!audio.sink.empty());
                            if stop_if_same&&preview_toggle_stops(&snapshot,active_sink,&id){
                                if let Some(audio)=playing.take(){audio.sink.stop();}
                                snapshot.state="stopped".into();snapshot.position=0.0;snapshot.error=None;
                            } else {
                                if let Some(old)=playing.take(){old.sink.stop();}
                                snapshot.id=Some(id.clone());snapshot.state="loading".into();snapshot.position=0.0;
                                snapshot.duration=None;snapshot.error=None;last=Some((id,path.clone()));publish(&shared,&snapshot);
                                match start_audio(&path,snapshot.volume,position,&request.cancelled,&device){
                                    Ok((audio,duration))=>{playing=Some(audio);snapshot.duration=duration;snapshot.position=position;snapshot.state="playing".into();},
                                    Err(e)=>{fail(&mut snapshot,e.clone());return Err(e);}
                                }
                            }
                        },
                        Command::Control{action,value}=>{
                            validate_control(&action,value,snapshot.duration)?;
                            match action.as_str() {
                                "stop"=>{if let Some(audio)=playing.take(){audio.sink.stop();}snapshot.state="stopped".into();snapshot.position=0.0;snapshot.error=None;},
                                "volume"=>{snapshot.volume=value.unwrap() as f32;if let Some(audio)=&playing{audio.sink.set_volume(snapshot.volume);}},
                                "loop"=>snapshot.looping=value==Some(1.0),
                                "pause"=>{let audio=playing.as_ref().ok_or("当前没有可暂停的音频")?;audio.sink.pause();snapshot.state="paused".into();snapshot.position=audio.position_offset+audio.sink.get_pos().as_secs_f64();},
                                "resume"=>{
                                    if playing.as_ref().is_some_and(|audio|!audio.sink.empty()) {
                                        let audio=playing.as_ref().unwrap();audio.sink.play();snapshot.state="playing".into();
                                    }
                                    else {
                                        if let Some(audio)=playing.take(){audio.sink.stop();}
                                        let (_,path)=last.as_ref().ok_or("请先选择一条素材并播放")?;
                                        // 已暂停/已定位沿用播放头；停止/已结束从头部开始。
                                        let position=resume_start_position(&snapshot);
                                        match start_audio(path,snapshot.volume,position,&request.cancelled,&device){
                                            Ok((audio,duration))=>{playing=Some(audio);snapshot.duration=duration;snapshot.position=position;snapshot.state="playing".into();},
                                            Err(e)=>{fail(&mut snapshot,e.clone());return Err(e);}
                                        }
                                    }
                                },
                                "seek"=>{
                                    if playing.as_ref().is_some_and(|audio|!audio.sink.empty()) {
                                        let audio=playing.as_mut().unwrap();
                                        audio.sink.try_seek(Duration::try_from_secs_f64(value.unwrap()).map_err(|e|e.to_string())?)
                                            .map_err(|e|format!("当前音频无法定位：{e}"))?;
                                        audio.position_offset=0.0;
                                        snapshot.position=audio.sink.get_pos().as_secs_f64();
                                    } else {
                                        // 已停止/已播完（或 sink 刚好结束）时不拦截，直接把播放头定位到目标位置。
                                        if let Some(audio)=playing.take(){audio.sink.stop();}
                                        if last.is_none(){return Err("请先选择一条素材再定位".into());}
                                        cue_position(&mut snapshot,value.unwrap());
                                    }
                                },
                                _=>unreachable!(),
                            }
                            snapshot.error=None;
                        }
                    }
                    Ok(())
                })();
                if let Err(message)=&result {snapshot.error=Some(message.clone());}
                publish(&shared,&snapshot);
                let _=request.response.send(result.map(|_|snapshot.clone()));
            },
            Err(mpsc::RecvTimeoutError::Disconnected)=>break,
            Err(mpsc::RecvTimeoutError::Timeout)=>{},
        }
        if let Some(audio)=&mut playing {
            snapshot.position=audio.position_offset+audio.sink.get_pos().as_secs_f64();
            if audio.sink.empty() {
                if snapshot.looping&&snapshot.state=="playing" {
                    let restart=(||{
                        let (_,path)=last.as_ref().ok_or("没有循环素材")?;
                        let source=PlaybackSource::open(path)?;
                        let sink=Sink::try_new(&audio.handle).map_err(|e|e.to_string())?;
                        sink.set_volume(snapshot.volume);sink.append(source);
                        audio.sink=sink;audio.position_offset=0.0;snapshot.position=0.0;Ok::<(),String>(())
                    })();
                    if let Err(e)=restart{fail(&mut snapshot,e);playing=None;}
                } else {
                    snapshot.state="ended".into();
                    if let Some(duration)=snapshot.duration{snapshot.position=duration;}
                    playing=None;
                }
            }
        }
        publish(&shared,&snapshot);
    }
    if let Some(audio)=playing{audio.sink.stop();}
}

#[tauri::command]
pub async fn player_load(id:String,catalog:tauri::State<'_,CatalogState>,player:tauri::State<'_,PlayerState>)->Result<PlayerSnapshot,String>{
    let catalog=catalog.inner().clone();let player=player.inner().clone();
    tauri::async_runtime::spawn_blocking(move||{
        let path=catalog.resolve_asset(&id)?;
        let snapshot=player.request(Command::Load{id:id.clone(),path,position:0.0,stop_if_same:false})?;
        let _=catalog.record_played(&id);Ok(snapshot)
    }).await.map_err(|e|e.to_string())?
}
#[tauri::command]
pub async fn player_preview_at(id:String,position:f64,catalog:tauri::State<'_,CatalogState>,player:tauri::State<'_,PlayerState>)->Result<PlayerSnapshot,String>{
    // 先挡掉 NaN/负数；真实上界在解析出源文件后按文件头时长校验，波形现在覆盖全长。
    validate_preview(position,f64::MAX)?;
    let catalog=catalog.inner().clone();let player=player.inner().clone();
    tauri::async_runtime::spawn_blocking(move||{
        let path=catalog.resolve_asset(&id)?;
        validate_preview(position,crate::duration::seconds(&path).unwrap_or(f64::MAX))?;
        let snapshot=player.request(Command::Load{id:id.clone(),path,position,stop_if_same:false})?;
        let _=catalog.record_played(&id);Ok(snapshot)
    }).await.map_err(|e|e.to_string())?
}
/// 小波形试听切换：同一条素材正在播放或暂停（有活动声道）时再次点击只停止；否则从点击位置试听。
#[tauri::command]
pub async fn player_preview_toggle_at(id:String,position:f64,catalog:tauri::State<'_,CatalogState>,player:tauri::State<'_,PlayerState>)->Result<PlayerSnapshot,String>{
    validate_preview(position,f64::MAX)?;
    let catalog=catalog.inner().clone();let player=player.inner().clone();
    tauri::async_runtime::spawn_blocking(move||{
        let path=catalog.resolve_asset(&id)?;
        validate_preview(position,crate::duration::seconds(&path).unwrap_or(f64::MAX))?;
        let snapshot=player.request(Command::Load{id:id.clone(),path,position,stop_if_same:true})?;
        if snapshot.state=="playing"{let _=catalog.record_played(&id);}
        Ok(snapshot)
    }).await.map_err(|e|e.to_string())?
}
/// 只接收本次会话已完成渲染的任务ID；调用方不能指定文件路径。
#[tauri::command]
pub async fn player_render_preview(job_id:String,render:tauri::State<'_,crate::layer_render::LayerRenderState>,player:tauri::State<'_,PlayerState>)->Result<PlayerSnapshot,String>{
    let render=render.inner().clone();let player=player.inner().clone();
    tauri::async_runtime::spawn_blocking(move||request_render_preview(&render,&player,&job_id)).await.map_err(|e|e.to_string())?
}
fn request_render_preview(render:&crate::layer_render::LayerRenderState,player:&PlayerState,job_id:&str)->Result<PlayerSnapshot,String>{
    // 必须先核验受控任务输出，未知任务不会启动播放器线程或打开设备。
    let path=render.resolve_output(job_id)?;
    // 派生渲染结果不作为素材库原文件，也不写入素材试听历史。
    player.request(Command::Load{id:format!("render:{job_id}"),path,position:0.0,stop_if_same:false})
}
#[tauri::command]
pub async fn player_preview_full_at(id:String,position:f64,job_id:String,catalog:tauri::State<'_,CatalogState>,full:tauri::State<'_,crate::full_wave::FullWaveState>,player:tauri::State<'_,PlayerState>)->Result<PlayerSnapshot,String>{
 let catalog=catalog.inner().clone();let full=full.inner().clone();let player=player.inner().clone();
 tauri::async_runtime::spawn_blocking(move||{let path=full.resolve_position(&id,&job_id,position)?;let snapshot=player.request(Command::Load{id:id.clone(),path,position,stop_if_same:false})?;let _=catalog.record_played(&id);Ok(snapshot)}).await.map_err(|e|e.to_string())?
}
#[tauri::command]
pub async fn player_control(action:String,value:Option<f64>,player:tauri::State<'_,PlayerState>)->Result<PlayerSnapshot,String>{
    // 在入队前验证基本输入，非法命令不会打开音频线程或设备。
    validate_control(&action,value,player.snapshot()?.duration)?;
    let player=player.inner().clone();
    tauri::async_runtime::spawn_blocking(move||player.request(Command::Control{action,value})).await.map_err(|e|e.to_string())?
}
#[tauri::command]
pub fn player_status(player:tauri::State<'_,PlayerState>)->Result<PlayerSnapshot,String>{player.snapshot()}

#[derive(Clone,Debug,Serialize,Deserialize)]
pub struct Waveform {
    pub peaks:Vec<f32>, pub duration:Option<f64>, pub analyzed_duration:f64, pub truncated:bool,
    /// 源文件声道数；0 表示旧缓存记录，前端按单声道处理。
    #[serde(default)] pub channels:u16,
    /// 每声道独立峰值包络，长度与 peaks 相同；单声道或旧缓存时为空。
    #[serde(default)] pub channel_peaks:Vec<Vec<f32>>,
}
// Bump when decoding, duration calculation or bucket semantics change.
// 5：新增「简化小波形」变体，身份里带 variant 后旧记录一律失效。
// 6：波形改为覆盖整条音频（流式归并降采样，不再截断到 12/60 秒）；
//    之前所有缓存都只含片段峰值，必须整批失效重算，否则界面会把片段误当全长。
const WAVE_CACHE_VERSION: u32 = 6;
// 持久缓存预算（2026-12-15 调大）：默认音效库上千条，旧版 256 条/16MB 会不断淘汰仍在列表里的行。
// 简化小波形单条约 2~4KB，完整波形单条约 16~40KB；预算按变体分开，避免列表缓存被完整波形挤掉。
const CACHE_ENTRIES_MINI: usize = 16_384;
const CACHE_BYTES_MINI: u64 = 128 * 1024 * 1024;
const CACHE_ENTRIES_FULL: usize = 1_024;
const CACHE_BYTES_FULL: u64 = 64 * 1024 * 1024;
const CACHE_RECORD_BYTES: u64 = 128 * 1024;
fn cache_limits(variant:u8)->(usize,u64){
    if variant==1{(CACHE_ENTRIES_MINI,CACHE_BYTES_MINI)}else{(CACHE_ENTRIES_FULL,CACHE_BYTES_FULL)}
}
/// 目录清理很贵（要 read_dir + stat 全部记录），不再每次命中都扫；
/// 写入时每 32 次才裁剪一次，超限最多多出 31 条，下次裁剪即回落。
static CACHE_WRITE_SEQ: AtomicUsize = AtomicUsize::new(0);
const CACHE_TRIM_EVERY: usize = 32;
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
struct WaveIdentity { path:PathBuf, size:u64, modified_ns:u128, version:u32, variant:u8 }
impl WaveIdentity {
    /// 完整波形的身份；生产路径统一走 for_variant，供测试与验收脚本沿用旧名字。
    #[cfg(test)]
    fn read(path:&Path)->std::io::Result<Self>{Self::for_variant(path,0)}
    /// 完整波形 variant=0，简化小波形 variant=1；两者分析和缓存目录都不同，禁止互用。
    fn for_variant(path:&Path,variant:u8)->std::io::Result<Self>{
        let path=path.canonicalize()?;
        let metadata=fs::metadata(&path)?;
        if !metadata.is_file(){return Err(std::io::Error::other("not a file"));}
        let modified_ns=metadata.modified()?.duration_since(UNIX_EPOCH).map_err(std::io::Error::other)?.as_nanos();
        let identity=Self{path,size:metadata.len(),modified_ns,version:WAVE_CACHE_VERSION,variant};
        // Non-Unicode native paths may not serialize as JSON; skip caching, not playback.
        serde_json::to_vec(&identity).map_err(std::io::Error::other)?;
        Ok(identity)
    }
    fn filename(&self)->String{
        let encoded=serde_json::to_vec(self).expect("wave identity serialization");
        format!("{:x}.json",Sha256::digest(encoded))
    }
}
#[derive(Serialize,Deserialize)]
struct WaveRecord { identity:WaveIdentity, wave:Waveform }
fn valid_wave(wave:&Waveform)->bool{
    !wave.peaks.is_empty() && wave.peaks.len()<=WAVE_MAX_PEAKS
        && wave.peaks.iter().all(|p|p.is_finite() && (0.0..=1.0).contains(p))
        && wave.analyzed_duration.is_finite() && wave.analyzed_duration>0.0
        // 全长波形：已分析时长应与文件头时长基本一致，留 1 秒容错给 gapless/编码填充。
        // 旧缓存只分析前 12/60 秒，虽然也满足正数检查，但已被 version=6 整批挡掉。
        && wave.duration.is_none_or(|d|d.is_finite() && d>0.0 && wave.analyzed_duration<=d+1.0)
        && (wave.channel_peaks.is_empty() || (
            wave.channels>1
            && wave.channel_peaks.len()==wave.channels as usize
            && wave.channel_peaks.iter().all(|row|row.len()==wave.peaks.len()
                && row.iter().all(|p|p.is_finite() && (0.0..=1.0).contains(p)))))
}
fn read_cached(dir:&Path,identity:&WaveIdentity)->Option<Waveform>{
    let path=dir.join(identity.filename());
    let file=File::open(&path).ok()?;
    if file.metadata().ok()?.len()>CACHE_RECORD_BYTES{return None;}
    let mut data=Vec::new();
    file.take(CACHE_RECORD_BYTES+1).read_to_end(&mut data).ok()?;
    if data.len() as u64>CACHE_RECORD_BYTES{return None;}
    let record:WaveRecord=serde_json::from_slice(&data).ok()?;
    (record.identity==*identity && valid_wave(&record.wave)).then_some(record.wave)
}
// This directory is dedicated to disposable waveform records. Never follow links.
fn trim_cache(dir:&Path,max_entries:usize,max_bytes:u64)->std::io::Result<()>{
    let mut entries=Vec::new();
    for item in fs::read_dir(dir)?{
        let item=item?;let name=item.file_name();let name=name.to_string_lossy();
        if !(name.ends_with(".json") || name.ends_with(".tmp")){continue;}
        let meta=fs::symlink_metadata(item.path())?;
        if !meta.is_file() || meta.file_type().is_symlink(){continue;}
        entries.push((meta.modified().unwrap_or(UNIX_EPOCH),item.path(),meta.len()));
    }
    entries.sort_by(|a,b|a.0.cmp(&b.0).then_with(||a.1.cmp(&b.1)));
    let mut count=entries.len();let mut bytes=entries.iter().map(|e|e.2).sum::<u64>();
    for (_,path,size) in entries{
        if count<=max_entries && bytes<=max_bytes{break;}
        fs::remove_file(path)?;count-=1;bytes=bytes.saturating_sub(size);
    }
    Ok(())
}
fn write_cached(dir:&Path,identity:WaveIdentity,wave:&Waveform)->std::io::Result<()>{
    if !valid_wave(wave){return Ok(());}
    fs::create_dir_all(dir)?;
    let (max_entries,max_bytes)=cache_limits(identity.variant);
    // 写入前按间隔裁剪并给新记录留位置；裁剪失败时不继续写入，避免缓存无限增长。
    if CACHE_WRITE_SEQ.fetch_add(1,Ordering::Relaxed)%CACHE_TRIM_EVERY==0{
        trim_cache(dir,max_entries.saturating_sub(1),max_bytes.saturating_sub(CACHE_RECORD_BYTES))?;
    }
    let target=dir.join(identity.filename());
    let data=serde_json::to_vec(&WaveRecordRef{identity:&identity,wave}).map_err(std::io::Error::other)?;
    if data.len() as u64>CACHE_RECORD_BYTES{return Ok(());}
    let temporary=dir.join(format!("{}.tmp",uuid::Uuid::new_v4()));
    fs::write(&temporary,data)?;
    // Windows rename does not replace an existing file. A corrupt record is disposable.
    if target.exists(){let _=fs::remove_file(&target);}
    if let Err(error)=fs::rename(&temporary,&target){let _=fs::remove_file(&temporary);return Err(error);}
    Ok(())
}
#[derive(Serialize)]
struct WaveRecordRef<'a>{identity:&'a WaveIdentity,wave:&'a Waveform}
/// 同一缓存记录只允许一个解码者：后到的前台/预热请求直接等结果，不重复打开解码器。
struct WaveInflight{result:Mutex<Option<Result<Waveform,String>>>,ready:Condvar}
impl WaveInflight{
    fn new()->Self{Self{result:Mutex::new(None),ready:Condvar::new()}}
    fn finish(&self,result:Result<Waveform,String>){
        let mut slot=self.result.lock().unwrap_or_else(|e|e.into_inner());
        *slot=Some(result);
        self.ready.notify_all();
    }
    fn finish_interrupted(&self,message:&str){
        let mut slot=self.result.lock().unwrap_or_else(|e|e.into_inner());
        if slot.is_none(){*slot=Some(Err(message.to_string()));self.ready.notify_all();}
    }
    fn wait(&self)->Result<Waveform,String>{
        let mut slot=self.result.lock().unwrap_or_else(|e|e.into_inner());
        loop{
            if let Some(result)=slot.as_ref(){return result.clone();}
            slot=self.ready.wait(slot).unwrap_or_else(|e|e.into_inner());
        }
    }
}
struct InflightGuard{key:String,entry:Arc<WaveInflight>,map:&'static Mutex<HashMap<String,Arc<WaveInflight>>>}
impl Drop for InflightGuard{
    fn drop(&mut self){
        if let Ok(mut map)=self.map.lock(){
            if map.get(&self.key).is_some_and(|entry|Arc::ptr_eq(entry,&self.entry)){map.remove(&self.key);}
        }
        self.entry.finish_interrupted("波形解码意外中断，请重试");
    }
}
static WAVE_INFLIGHT:OnceLock<Mutex<HashMap<String,Arc<WaveInflight>>>>=OnceLock::new();
fn wave_inflight()->&'static Mutex<HashMap<String,Arc<WaveInflight>>>{WAVE_INFLIGHT.get_or_init(||Mutex::new(HashMap::new()))}
fn inflight_key(cache:Option<&Path>,path:&Path,identity:Option<&WaveIdentity>,variant:u8)->String{
    match (cache,identity){
        (Some(dir),Some(identity))=>format!("cache|{}|{}",dir.display(),identity.filename()),
        _=>format!("direct|{}|{}",path.display(),variant),
    }
}
/// 有效命中：读记录后再确认一次源文件身份没变（大小/修改时间/metadata 未被改写）。
fn fresh_cached(dir:&Path,path:&Path,identity:&WaveIdentity,variant:u8)->Option<Waveform>{
    let wave=read_cached(dir,identity)?;
    (WaveIdentity::for_variant(path,variant).ok().as_ref()==Some(identity)).then_some(wave)
}
/// 核心读取：命中缓存不占解码槽位；未命中时先占槽位再按记录去重，前台最多并行 fg_limit 个。
fn cached_waveform_with_priority(path:&Path,cache:Option<&Path>,simple:bool,priority:WavePriority)->Result<Waveform,String>{
    let variant=if simple{1}else{0};
    let identity=WaveIdentity::for_variant(path,variant).ok();
    // 快路径：缓存在磁盘上就直接返回，不排队等正在解码的其他文件。
    if let (Some(dir),Some(identity))=(cache,identity.as_ref()){
        if let Some(wave)=fresh_cached(dir,path,identity,variant){return Ok(wave);}
    }
    let key=inflight_key(cache,path,identity.as_ref(),variant);
    let slot=wave_gate().acquire(priority)?;
    // 等槽位期间别的请求可能已经生成并写入同一记录；再查一次避免重复解码。
    if let (Some(dir),Some(identity))=(cache,identity.as_ref()){
        if let Some(wave)=fresh_cached(dir,path,identity,variant){return Ok(wave);}
    }
    let (leader, entry)={
        let mut map=wave_inflight().lock().unwrap_or_else(|e|e.into_inner());
        if let Some(existing)=map.get(&key).cloned(){(false,existing)}
        else{
            let entry=Arc::new(WaveInflight::new());
            map.insert(key.clone(),entry.clone());
            (true,entry)
        }
    };
    if !leader{
        // 已有解码者：先释放自己的槽位再等结果，避免等待者占着并发额度。
        drop(slot);
        return entry.wait();
    }
    // 注意：从这里开始不能再持有 map 锁，否则 guard 析构时重入同一把锁会自锁。
    let guard=InflightGuard{key:key.clone(),entry:entry.clone(),map:wave_inflight()};
    let outcome=(|| -> Result<Waveform,String> {
        let wave=analyze_waveform(path,simple)?;
        if let (Some(dir),Some(identity))=(cache,identity.as_ref()){
            if WaveIdentity::for_variant(path,variant).ok().as_ref()==Some(identity){let _=write_cached(dir,identity.clone(),&wave);}
        }
        Ok(wave)
    })();
    entry.finish(outcome.clone());
    drop(guard);
    outcome
}
fn cached_waveform(path:&Path,cache:Option<&Path>,simple:bool)->Result<Waveform,String>{
    cached_waveform_with_priority(path,cache,simple,WavePriority::Foreground)
}
/// 后台预热队列：只保留最新要预热的 id（去重、限量 512），单个工作线程逐条写入持久缓存。
struct PreheatState{queue:VecDeque<(String,PathBuf)>,seen:HashSet<String>,worker:bool,catalog:Option<CatalogState>}
static WAVE_PREHEAT:OnceLock<Mutex<PreheatState>>=OnceLock::new();
fn wave_preheat_state()->&'static Mutex<PreheatState>{
    WAVE_PREHEAT.get_or_init(||Mutex::new(PreheatState{queue:VecDeque::new(),seen:HashSet::new(),worker:false,catalog:None}))
}
fn preheat_key(dir:&Path,id:&str)->String{format!("{}|{}",dir.display(),id)}
fn preheat_worker(catalog:CatalogState){
    loop{
        if !crate::settings_ops::cache_enabled(){
            let mut state=wave_preheat_state().lock().unwrap_or_else(|e|e.into_inner());
            state.queue.clear();state.seen.clear();state.worker=false;state.catalog=None;
            return;
        }
        let next={
            let mut state=wave_preheat_state().lock().unwrap_or_else(|e|e.into_inner());
            match state.queue.pop_front(){
                Some((id,dir))=>{state.seen.remove(&preheat_key(&dir,&id));(id,dir)},
                None=>{state.worker=false;state.catalog=None;return;}
            }
        };
        let (id,dir)=next;
        if let Ok(path)=catalog.resolve_asset(&id){
            let _=cached_waveform_with_priority(&path,Some(&dir),true,WavePriority::Background);
        }
        // 温和让出：后台预热不连续吃满磁盘/CPU，用户操作时立即由前台槽位优先。
        std::thread::sleep(Duration::from_millis(20));
    }
}
/// 把一批素材 id 排入简化小波形预热队列；后台线程只在没有前台解码时运行，生成写入持久缓存。
fn enqueue_preheat(catalog:CatalogState,ids:impl IntoIterator<Item=String>,dir:PathBuf)->usize{
    if !crate::settings_ops::cache_enabled(){return 0;}
    let mut state=wave_preheat_state().lock().unwrap_or_else(|e|e.into_inner());
    let mut added=0;
    for id in ids{
        if id.is_empty()||state.queue.len()>=512{continue;}
        let key=preheat_key(&dir,&id);
        if !state.seen.insert(key){continue;}
        state.queue.push_back((id,dir.clone()));
        added+=1;
    }
    if added==0{return 0;}
    if !state.worker{
        state.worker=true;state.catalog=Some(catalog.clone());
        let spawned=std::thread::Builder::new().name("sound-workbench-wave-preheat".into()).spawn(move||preheat_worker(catalog));
        if spawned.is_err(){
            state.worker=false;state.catalog=None;state.queue.clear();state.seen.clear();return 0;
        }
    }
    added
}
/// 前台页面/启动时预热简化小波形：只入队不阻塞界面，实际解码由后台闸门调度。
pub fn request_preheat(catalog:CatalogState,ids:Vec<String>,simple:bool)->usize{
    enqueue_preheat(catalog,ids,crate::settings_ops::wave_dir(simple))
}
fn startup_preheat_ids(db:&Path)->Vec<String>{
    let Ok(conn)=rusqlite::Connection::open_with_flags(db,rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)else{return Vec::new();};
    let Ok(mut stmt)=conn.prepare("SELECT a.id FROM assets a WHERE a.status='ready' AND EXISTS(SELECT 1 FROM asset_libraries l WHERE l.asset_id=a.id AND l.library='sound') ORDER BY a.name COLLATE NOCASE, a.id LIMIT 60")else{return Vec::new();};
    let Ok(rows)=stmt.query_map([],|row|row.get::<_,String>(0))else{return Vec::new();};
    rows.flatten().collect()
}
/// 应用启动后在后台预热默认列表前 60 条的简化小波形；库为空或数据库不可读时静默跳过。
pub fn startup_preheat(catalog:CatalogState)->usize{
    let ids=startup_preheat_ids(&catalog.database_path());
    if ids.is_empty(){return 0;}
    request_preheat(catalog,ids,true)
}
#[tauri::command]
pub fn waveform_preheat(ids:Vec<String>,simple:Option<bool>,catalog:tauri::State<'_,CatalogState>)->usize{
    request_preheat(catalog.inner().clone(),ids,simple.unwrap_or(false))
}
fn analyze_waveform(path:&Path,simple:bool)->Result<Waveform,String>{
    // 与试听/混音共用gapless解码时间轴，避免MP3峰值包含编码延迟和填充。
    let mut source=PlaybackSource::open(path)?;
    let wave=analyze_source_with(&mut source,crate::duration::seconds(path),if simple{WaveOptions::mini()}else{WaveOptions::full()})?;
    if let Some(error)=source.decode_error(){return Err(format!("波形解码失败：{error}"));}
    Ok(wave)
}
#[derive(Clone,Copy)]
/// 两种规格都覆盖整条音频；差别只在峰值密度、是否分声道、起始分桶密度。
struct WaveOptions{max_peaks:usize,bucket_divisor:u64,split:bool}
impl WaveOptions{
    fn full()->Self{Self{max_peaks:WAVE_MAX_PEAKS,bucket_divisor:10_000,split:true}}
    fn mini()->Self{Self{max_peaks:WAVE_MINI_PEAKS,bucket_divisor:WAVE_MINI_BUCKET_DIVISOR,split:false}}
}
fn reduce_buckets(buckets:&[f32],bins:usize)->Vec<f32>{
    (0..bins).map(|i|{
        let start=i*buckets.len()/bins;let end=((i+1)*buckets.len()/bins).max(start+1);
        buckets[start..end].iter().copied().fold(0.0f32,f32::max)
    }).collect()
}
/// 测试用的「完整规格」入口；生产路径走 analyze_waveform -> analyze_source_with。
#[cfg(test)]
fn analyze_source(source:impl Source<Item=f32>,duration:Option<f64>)->Result<Waveform,String>{
    analyze_source_with(source,duration,WaveOptions::full())
}
fn analyze_source_with(source:impl Source<Item=f32>,duration:Option<f64>,options:WaveOptions)->Result<Waveform,String>{
    let rate=source.sample_rate() as u64;let channels=source.channels() as u64;
    if rate==0||channels==0{return Err("音频规格无效".into());}
    let per_second=rate.checked_mul(channels).ok_or("音频规格超出分析范围")?;
    // 覆盖整条音频：按文件头时长算读取上限（多留 1 秒容错），不再截断到 12/60 秒。
    // 只有读不到时长的源（无限合成源/损坏头）才退回安全上限，并由绝对上限兜底。
    let limit=duration.filter(|d|d.is_finite()&&*d>0.0)
        .map(|d|(d*per_second as f64).ceil() as u64+per_second)
        .unwrap_or(WAVE_MAX_SAMPLES).min(WAVE_ABSOLUTE_MAX_SAMPLES);
    // 分桶数超过 2×目标峰值时两两归并、桶宽翻倍：内存恒定，末尾瞬态不会因截断丢失。
    // 这是全长显示下的提速关键——省的是内存与最终 SVG 点数，不是音频内容。
    let mut bucket_samples=(per_second/options.bucket_divisor).max(1);
    let merge_at=(options.max_peaks*2).max(64);
    let mut buckets:Vec<f32>=Vec::with_capacity(merge_at);let mut count=0u64;
    // 每声道独立包络：立体声上下分轨渲染靠它，简化模式合并成一条。
    let split=options.split&&channels>1;
    let mut lanes:Vec<Vec<f32>>=if split{(0..channels).map(|_|Vec::with_capacity(merge_at)).collect()}else{Vec::new()};
    for sample in source.take(limit as usize){
        if !sample.is_finite(){return Err("波形解码出现非有限采样值".into());}
        let mut bucket=(count/bucket_samples) as usize;
        if bucket>=merge_at{
            let kept=buckets.len().div_ceil(2);
            for i in 0..kept{buckets[i]=buckets[2*i].max(buckets.get(2*i+1).copied().unwrap_or(0.0));}
            buckets.truncate(kept);
            for lane in lanes.iter_mut(){
                for i in 0..kept{lane[i]=lane[2*i].max(lane.get(2*i+1).copied().unwrap_or(0.0));}
                lane.truncate(kept);
            }
            bucket_samples=bucket_samples.saturating_mul(2);
            bucket=(count/bucket_samples) as usize;
        }
        if bucket>=buckets.len(){
            buckets.resize(bucket+1,0.0);
            for lane in lanes.iter_mut(){lane.resize(bucket+1,0.0);}
        }
        let value=sample.abs().min(1.0);
        buckets[bucket]=buckets[bucket].max(value);
        if split{lanes[(count%channels) as usize][bucket]=lanes[(count%channels) as usize][bucket].max(value);}
        count+=1;
    }
    if count==0{return Err("音频没有可分析的采样".into());}
    let bins=buckets.len().min(options.max_peaks);
    let peaks=reduce_buckets(&buckets,bins);
    let channel_peaks=lanes.iter().map(|lane|reduce_buckets(lane,bins)).collect();
    Ok(Waveform{peaks,duration,analyzed_duration:count as f64/per_second as f64,truncated:count>=limit,channels:if split{channels as u16}else{1},channel_peaks})
}
#[tauri::command]
pub async fn player_waveform(id:String,simple:Option<bool>,catalog:tauri::State<'_,CatalogState>)->Result<Waveform,String>{
    // 并发闸门/缓存命中快路径都在 cached_waveform_with_priority 内处理，在 spawn_blocking 线程内运行，
    // 不占 async runtime 工作线程；缓存目录在调用时解析，保证自定义路径与开关实时生效。
    let catalog=catalog.inner().clone();
    let simple=simple.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move||{
        let cache=crate::settings_ops::cache_enabled().then(||crate::settings_ops::wave_dir(simple));
        let path=catalog.resolve_asset(&id)?;
        cached_waveform_with_priority(&path,cache.as_deref(),simple,WavePriority::Foreground)
    }).await.map_err(|e|e.to_string())?
}
/// 设置页「预生成波形缓存」用：已有有效缓存返回 Ok(false) 直接跳过，否则生成简化小波形返回 Ok(true)。
/// 调用方在批量循环里逐个检查取消标记；本函数只负责单条，且与界面读取共用并发闸门与去重。
pub fn pregenerate_wave_cache(source:&Path,dir:&Path,simple:bool)->Result<bool,String>{
    let variant=if simple{1}else{0};
    if let Ok(identity)=WaveIdentity::for_variant(source,variant){
        if fresh_cached(dir,source,&identity,variant).is_some(){return Ok(false);}
    }
    cached_waveform_with_priority(source,Some(dir),simple,WavePriority::Foreground)?;
    Ok(true)
}

#[cfg(test)]
mod tests{
    use super::*;
    #[test]
    fn dense_waveform_retains_real_transients_without_interpolation(){
        let mut samples=vec![0.0f32;8192];samples[1024]=0.75;samples[4096]=-0.9;
        let source=rodio::buffer::SamplesBuffer::new(1,8192,samples);
        let wave=analyze_source(source,Some(1.0)).unwrap();
        assert_eq!(wave.peaks.len(),4096);
        assert_eq!(wave.peaks[512],0.75);assert_eq!(wave.peaks[2048],0.9);
        assert_eq!(wave.peaks.iter().filter(|v|**v!=0.0).count(),2);
        assert_eq!(wave.analyzed_duration,1.0);
    }
    #[test]
    fn stereo_waveform_keeps_per_channel_lanes(){
        // 左右声道电平不同：立体声要能上下分轨，单声道不应产生分轨数据。
        let frames=2048usize;
        let mut samples=Vec::with_capacity(frames*2);
        for i in 0..frames{
            let first=i<frames/2;
            samples.push(if first{0.8f32}else{0.1});
            samples.push(if first{0.1f32}else{0.8});
        }
        let wave=analyze_source(rodio::buffer::SamplesBuffer::new(2,48000,samples),Some(frames as f64/48000.0)).unwrap();
        assert_eq!(wave.channels,2);
        assert_eq!(wave.channel_peaks.len(),2);
        assert!(wave.channel_peaks.iter().all(|row|row.len()==wave.peaks.len()));
        let (left,right)=(&wave.channel_peaks[0],&wave.channel_peaks[1]);
        assert!(left.first().copied().unwrap()>0.7&&left.last().copied().unwrap()<0.2);
        assert!(right.first().copied().unwrap()<0.2&&right.last().copied().unwrap()>0.7);
        let mono=analyze_source(rodio::buffer::SamplesBuffer::new(1,48000,vec![0.5f32;1024]),Some(1024.0/48000.0)).unwrap();
        assert_eq!(mono.channels,1);assert!(mono.channel_peaks.is_empty());
    }
    #[test]
    fn very_short_waveform_keeps_only_existing_samples(){        let wave=analyze_source(rodio::buffer::SamplesBuffer::new(1,1000,vec![0.1f32,-0.5,0.0]),Some(0.003)).unwrap();
        assert_eq!(wave.peaks,vec![0.1,0.5,0.0]);assert_eq!(wave.analyzed_duration,0.003);assert!(!wave.truncated);
    }
    #[test]
    fn mini_waveform_covers_full_length_as_single_lane(){
        // 3 秒音频、末尾一个瞬态：简化模式也必须把末尾画出来，不能只显示开头一段。
        let rate=44100u32;let total=(rate as usize)*3;
        let mut samples=vec![0.0f32;total];samples[0]=0.2;samples[total-1]=0.9;
        let wave=analyze_source_with(rodio::buffer::SamplesBuffer::new(1,rate,samples),Some(3.0),WaveOptions::mini()).unwrap();
        assert!(wave.peaks.len()<=WAVE_MINI_PEAKS,"简化模式峰值数必须收窄：{}",wave.peaks.len());
        assert_eq!(wave.channels,1);
        assert!(wave.channel_peaks.is_empty(),"简化模式只画一条，不得产生声道分轨数据");
        assert!(!wave.truncated,"波形不得截断");
        assert!((wave.analyzed_duration-3.0).abs()<1e-6,"必须覆盖整条 3 秒音频：{}",wave.analyzed_duration);
        assert!(wave.peaks.last().copied().unwrap()>0.8,"末尾瞬态必须仍在波形里");
        let file=analyze_waveform(&sample("pcm-44100.wav"),true).unwrap();
        assert!(!file.truncated,"真实文件的简化波形也不得截断");
    }
    #[test]
    fn mini_and_full_wave_identities_are_separate(){
        let path=sample("pcm-44100.wav");
        let full=WaveIdentity::read(&path).unwrap();
        let mini=WaveIdentity::for_variant(&path,1).unwrap();
        assert_ne!(full.filename(),mini.filename(),"简化与完整波形不得共用缓存记录");
    }
    #[test]
    fn pregenerate_creates_missing_cache_and_skips_existing(){
        let temp=TestDir::new();let source=sample("pcm-44100.wav");
        assert!(pregenerate_wave_cache(&source,&temp.0,true).unwrap(),"首次应生成缓存");
        assert!(!pregenerate_wave_cache(&source,&temp.0,true).unwrap(),"已有缓存应跳过");
        let identity=WaveIdentity::for_variant(&source,1).unwrap();
        let cached=read_cached(&temp.0,&identity).unwrap();
        assert!(cached.peaks.len()<=WAVE_MINI_PEAKS);
        assert!(cached.channel_peaks.is_empty());
    }
    #[test]
    fn old_wave_algorithm_records_are_not_reused(){
        let temp=TestDir::new();let path=sample("pcm-44100.wav");let identity=WaveIdentity::read(&path).unwrap();
        let mut old=WaveIdentity::read(&path).unwrap();old.version=2;
        let old_wave=Waveform{peaks:vec![0.2;256],duration:Some(0.5),analyzed_duration:0.5,truncated:false,channels:1,channel_peaks:Vec::new()};
        assert_ne!(old.filename(),identity.filename());
        // Even a stale record placed at the new key is rejected by its embedded identity.
        fs::write(temp.0.join(identity.filename()),serde_json::to_vec(&WaveRecordRef{identity:&old,wave:&old_wave}).unwrap()).unwrap();
        assert!(read_cached(&temp.0,&identity).is_none());
        let wave=cached_waveform(&path,Some(&temp.0),false).unwrap();assert_eq!(wave.peaks.len(),4096);
        assert!(fs::metadata(temp.0.join(identity.filename())).unwrap().len()<=CACHE_RECORD_BYTES);
        assert!(read_cached(&temp.0,&identity).is_some());
    }
    #[test]
    fn preview_prepares_seek_without_opening_device(){
        for position in [f64::NAN,f64::INFINITY,-0.1,60.1]{assert!(validate_preview(position,60.0).is_err());}
        assert!(validate_preview(0.6,0.5).is_err());
        let path=sample("pcm-44100.wav");
        assert!(prepared_source(&path,0.6).is_err());
        let (source,duration)=prepared_source(&path,0.25).unwrap();
        assert!(duration.is_some_and(|d|(d-0.5).abs()<0.01));
        let samples=source.sample_rate() as usize*source.channels() as usize;
        let remaining=source.count();
        assert!(remaining>samples/5 && remaining<samples*3/10,"seek should leave ~0.25 seconds, got {remaining} samples");
    }
    #[test]
    fn mp3_gapless_samples_match_effective_duration_without_padding(){
        let path=sample("lossy-44100.mp3");let before=fs::read(&path).unwrap();
        let mut source=PlaybackSource::open(&path).unwrap();
        assert_eq!(source.sample_rate(),44100);assert_eq!(source.channels(),1);
        assert!((source.total_duration().unwrap().as_secs_f64()-0.5).abs()<1e-9);
        let full:Vec<f32>=source.by_ref().collect();
        assert_eq!(full.len(),22050,"0.5秒MP3必须只输出有效采样，不能保留编码延迟或填充");
        assert!(source.decode_error().is_none());
        source.try_seek(Duration::from_secs_f64(0.25)).unwrap();let tail:Vec<f32>=source.by_ref().collect();
        assert_eq!(tail.len(),11025,"gapless时间戳应从有效音频起点定位");
        let error=tail.iter().zip(&full[11025..]).map(|(a,b)|(a-b).abs() as f64).sum::<f64>()/tail.len() as f64;
        assert!(error<0.005,"MP3非零定位应与有效音频对齐，平均采样误差{error}");
        source.try_seek(Duration::ZERO).unwrap();let reset:Vec<f32>=source.by_ref().collect();
        assert!(reset.len()==full.len()&&reset.iter().zip(&full).all(|(a,b)|a==b),"MP3 seek0应完整复现有效采样");
        assert_eq!(fs::read(&path).unwrap(),before);
    }
    #[test]
    fn playback_seek_matches_decoded_samples_in_four_formats(){
        for name in ["pcm-44100.wav","pcm-48000.aiff","lossless-48000.flac","lossy-44100.mp3"]{
            let path=sample(name);let mut source=PlaybackSource::open(&path).unwrap();
            let rate=source.sample_rate() as usize;let channels=source.channels() as usize;
            let full:Vec<f32>=PlaybackSource::open(&path).unwrap().collect();
            source.try_seek(Duration::from_secs_f64(0.25)).unwrap();
            let tail:Vec<f32>=source.by_ref().collect();let start=rate/4*channels;
            assert_eq!(tail.len(),full.len()-start,"{name}: incorrect remaining samples");
            let error=tail.iter().zip(&full[start..]).map(|(a,b)|(a-b).abs() as f64).sum::<f64>()/tail.len() as f64;
            // Lossy decoders may reconstruct a few boundary samples differently after reset.
            let tolerance=if name.ends_with("mp3"){0.005}else{0.000001};
            assert!(error<tolerance,"{name}: seek sample alignment error {error}");
            source.try_seek(Duration::ZERO).unwrap();let reset:Vec<f32>=source.by_ref().collect();
            let first_difference=reset.iter().zip(&full).position(|(a,b)|a!=b);
            assert!(reset.len()==full.len() && first_difference.is_none(),"{name}: seek0 len={} expected={} first_difference={:?} values={:?}",reset.len(),full.len(),first_difference,first_difference.map(|i|(reset[i],full[i])));
            source.try_seek(source.total_duration().unwrap()).unwrap();assert!(source.next().is_none(),"{name}: seek to end");
        }
    }
    #[test]
    fn m4a_playback_decodes_seeks_and_reports_duration(){
        let path=sample("aac-44100.m4a");let mut source=PlaybackSource::open(&path).unwrap();
        assert_eq!(source.sample_rate(),44100);assert_eq!(source.channels(),1);
        let duration=source.total_duration().unwrap().as_secs_f64();
        assert!((0.45..=0.56).contains(&duration),"m4a duration {duration}");
        let full:Vec<f32>=PlaybackSource::open(&path).unwrap().collect();
        assert!((full.len() as f64/44100.0-0.5).abs()<0.06,"m4a decoded {} samples",full.len());
        source.try_seek(Duration::from_secs_f64(0.25)).unwrap();
        let tail:Vec<f32>=source.by_ref().collect();
        assert!(!tail.is_empty()&&tail.len()<full.len(),"m4a seek should shorten remaining samples");
        source.try_seek(Duration::ZERO).unwrap();let reset:Vec<f32>=source.by_ref().collect();
        assert_eq!(reset.len(),full.len(),"m4a seek0 should restore full length");
        source.try_seek(source.total_duration().unwrap()).unwrap();assert!(source.next().is_none(),"m4a seek to end");
    }
    struct TestDir(PathBuf);
    impl TestDir{fn new()->Self{let path=std::env::temp_dir().join(format!("sound-workbench-wave-test-{}",uuid::Uuid::new_v4()));fs::create_dir_all(&path).unwrap();Self(path)}}
    impl Drop for TestDir{fn drop(&mut self){let _=fs::remove_dir_all(&self.0);}}
    #[test]
    fn waveform_cache_persists_and_recovers_from_corruption(){
        let temp=TestDir::new();let source=sample("pcm-44100.wav");
        let first=cached_waveform(&source,Some(&temp.0),false).unwrap();
        let identity=WaveIdentity::read(&source).unwrap();let record=temp.0.join(identity.filename());
        let cached=read_cached(&temp.0,&identity).unwrap();assert_eq!(first.peaks,cached.peaks);
        // An invalid but well-formed record cannot be served.
        let invalid=Waveform{peaks:vec![2.0],duration:Some(1.0),analyzed_duration:1.0,truncated:false,channels:1,channel_peaks:Vec::new()};
        fs::write(&record,serde_json::to_vec(&WaveRecordRef{identity:&identity,wave:&invalid}).unwrap()).unwrap();
        assert!(read_cached(&temp.0,&identity).is_none());
        let recovered=cached_waveform(&source,Some(&temp.0),false).unwrap();assert_eq!(first.peaks,recovered.peaks);
        fs::write(&record,b"broken JSON").unwrap();assert!(read_cached(&temp.0,&identity).is_none());
        assert!(cached_waveform(&source,Some(&temp.0),false).is_ok());
        fs::write(&record,vec![b' ';CACHE_RECORD_BYTES as usize+1]).unwrap();assert!(read_cached(&temp.0,&identity).is_none());
    }
    #[test]
    fn waveform_identity_invalidates_each_source_attribute(){
        let temp=TestDir::new();let path=temp.0.join("source.wav");fs::copy(sample("pcm-44100.wav"),&path).unwrap();
        let original=WaveIdentity::read(&path).unwrap();let key=original.filename();
        let mut changed=WaveIdentity::read(&path).unwrap();changed.version+=1;assert_ne!(key,changed.filename());
        changed=WaveIdentity::read(&path).unwrap();changed.path=temp.0.join("other.wav");assert_ne!(key,changed.filename());
        let file=File::options().write(true).open(&path).unwrap();
        file.set_modified(UNIX_EPOCH+Duration::from_secs(1_600_000_000)).unwrap();
        let modified=WaveIdentity::read(&path).unwrap();assert_ne!(original.modified_ns,modified.modified_ns);assert_ne!(key,modified.filename());
        file.set_len(original.size+1).unwrap();let resized=WaveIdentity::read(&path).unwrap();assert_ne!(resized.size,original.size);assert_ne!(modified.filename(),resized.filename());
    }
    #[test]
    fn waveform_cache_eviction_bounds_entries_and_bytes(){
        let temp=TestDir::new();
        for i in 0..10{fs::write(temp.0.join(format!("{i}.json")),vec![0u8;100]).unwrap();}
        fs::write(temp.0.join("unrelated.txt"),b"keep").unwrap();
        trim_cache(&temp.0,4,250).unwrap();
        let records:Vec<_>=fs::read_dir(&temp.0).unwrap().map(Result::unwrap).filter(|e|e.path().extension().is_some_and(|s|s=="json")).collect();
        assert_eq!(records.len(),2);assert!(temp.0.join("unrelated.txt").exists());
        trim_cache(&temp.0,1,1000).unwrap();
        assert_eq!(fs::read_dir(&temp.0).unwrap().count(),2);
    }
    #[test]
    fn unavailable_cache_does_not_block_waveform(){
        let temp=TestDir::new();let invalid=temp.0.join("file-not-directory");fs::write(&invalid,b"x").unwrap();
        assert!(cached_waveform(&sample("pcm-44100.wav"),Some(&invalid),false).is_ok());
    }
    fn sample(name:&str)->PathBuf{Path::new(env!("CARGO_MANIFEST_DIR")).join("../build/s1-samples").join(name)}
    #[test]
    fn unknown_render_preview_is_rejected_before_starting_player_thread(){
        let temp=TestDir::new();let render=crate::layer_render::LayerRenderState::new(temp.0.join("render-cache"));let player=PlayerState::new();
        for id in ["", "../source.wav", "render:unknown", "00000000-0000-0000-0000-000000000000"]{
            assert!(request_render_preview(&render,&player,id).is_err(),"unknown render id {id:?} must not reach playback");
        }
        assert!(player.inner.sender.lock().unwrap().is_none());let snapshot=player.snapshot().unwrap();assert_eq!(snapshot.state,"idle");assert!(snapshot.id.is_none());
    }
    #[test]
    fn new_player_is_idle_without_opening_device(){let state=PlayerState::new();let s=state.snapshot().unwrap();assert_eq!(s.state,"idle");assert_eq!(s.volume,0.8);assert!(state.inner.sender.lock().unwrap().is_none());}
    #[test]
    fn controls_reject_invalid_and_out_of_range_values(){
        for value in [f64::NAN,f64::INFINITY,-1.0,1.1]{assert!(validate_control("volume",Some(value),None).is_err());}
        assert!(validate_control("seek",Some(-0.1),Some(5.0)).is_err());assert!(validate_control("seek",Some(5.1),Some(5.0)).is_err());
        assert!(validate_control("seek",Some(5.0),Some(5.0)).is_ok());assert!(validate_control("loop",Some(0.5),None).is_err());assert!(validate_control("unknown",None,None).is_err());
    }
    #[test]
    fn waveform_reads_four_formats_without_sound_device(){
        for name in ["pcm-44100.wav","pcm-48000.aiff","lossless-48000.flac","lossy-44100.mp3"]{
            let path=sample(name);let before=std::fs::read(&path).unwrap();let wave=analyze_waveform(&path,false).unwrap();
            assert_eq!(wave.peaks.len(),WAVE_MAX_PEAKS);assert!(wave.peaks.iter().all(|v|v.is_finite()&&(0.0..=1.0).contains(v)));assert!(wave.peaks.iter().any(|v|*v>0.0));
            assert!((0.4..0.7).contains(&wave.analyzed_duration));assert!(!wave.truncated);assert_eq!(before,std::fs::read(&path).unwrap());
        }
    }
    #[test]
    fn mp3_waveform_uses_same_gapless_timeline_as_playback(){
        let path=sample("lossy-44100.mp3");let before=fs::read(&path).unwrap();let wave=analyze_waveform(&path,false).unwrap();
        assert_eq!(WAVE_CACHE_VERSION,6,"含MP3填充的旧峰值、以及只含片段峰值的旧记录都不得复用");
        assert!((wave.analyzed_duration-0.5).abs()<1e-9,"波形时间轴必须只覆盖有效0.5秒，实际{}",wave.analyzed_duration);
        assert_eq!(wave.duration,Some(0.5));assert!(!wave.truncated);assert_eq!(wave.peaks.len(),WAVE_MAX_PEAKS);
        assert_eq!(fs::read(&path).unwrap(),before);
    }
    #[test]
    fn waveform_lock_releases_after_decode_error(){let lock=Arc::new(Mutex::new(()));{let _guard=lock.lock().unwrap();assert!(analyze_waveform(Path::new("missing-waveform-input.wav"),false).is_err());}assert!(lock.try_lock().is_ok());}
    #[test]
    fn waveform_covers_entire_source_instead_of_first_minute(){
        // 90 秒源，末尾一个瞬态：旧的 60 秒截断会把末尾整个丢掉。
        let rate=8000u32;let total=(rate as usize)*90;
        let mut samples=vec![0.0f32;total];samples[0]=0.2;samples[total-1]=0.95;
        let wave=analyze_source(rodio::buffer::SamplesBuffer::new(1,rate,samples),Some(90.0)).unwrap();
        assert!(!wave.truncated,"全长波形不得标记截断");
        assert!((wave.analyzed_duration-90.0).abs()<1e-6,"必须覆盖整条 90 秒音频：{}",wave.analyzed_duration);
        assert_eq!(wave.peaks.len(),WAVE_MAX_PEAKS);
        assert!(wave.peaks.last().copied().unwrap()>0.9,"90 秒处的末尾瞬态必须显示出来");
    }
    #[test]
    fn wave_gate_bounds_foreground_concurrency_and_defers_background(){
        let gate=Arc::new(WaveDecodeGate::with_limit(2));
        let (started_tx,started_rx)=mpsc::channel::<()>();
        let (release_tx,release_rx)=mpsc::channel::<()>();
        let release=Arc::new(Mutex::new(release_rx));
        let active=Arc::new(AtomicUsize::new(0));let peak=Arc::new(AtomicUsize::new(0));
        let mut handles=Vec::new();
        for _ in 0..4{
            let gate=gate.clone();let started_tx=started_tx.clone();let release=release.clone();let active=active.clone();let peak=peak.clone();
            handles.push(std::thread::spawn(move||{
                let _slot=gate.acquire(WavePriority::Foreground).unwrap();
                let now=active.fetch_add(1,Ordering::SeqCst)+1;peak.fetch_max(now,Ordering::SeqCst);
                let _=started_tx.send(());
                let _=release.lock().unwrap().recv_timeout(Duration::from_secs(5));
                active.fetch_sub(1,Ordering::SeqCst);
            }));
        }
        drop(started_tx);
        started_rx.recv_timeout(Duration::from_secs(2)).unwrap();started_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(started_rx.recv_timeout(Duration::from_millis(80)).is_err(),"超过并发上限的请求不应进入解码");
        assert_eq!(peak.load(Ordering::SeqCst),2);
        let bg_gate=gate.clone();let (bg_tx,bg_rx)=mpsc::channel::<()>();
        let bg_done=std::thread::spawn(move||{let _slot=bg_gate.acquire(WavePriority::Background).unwrap();let _=bg_tx.send(());});
        assert!(bg_rx.recv_timeout(Duration::from_millis(80)).is_err(),"前台解码期间后台预热必须让路");
        release_tx.send(()).unwrap();release_tx.send(()).unwrap();
        started_rx.recv_timeout(Duration::from_secs(2)).unwrap();started_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(peak.load(Ordering::SeqCst),2,"补位后前台并发仍不得超过上限");
        release_tx.send(()).unwrap();release_tx.send(()).unwrap();
        for handle in handles{handle.join().unwrap();}
        bg_rx.recv_timeout(Duration::from_secs(2)).expect("前台空闲后后台预热应能继续");
        bg_done.join().unwrap();
    }
    #[test]
    fn inflight_waiter_receives_leader_result_and_interruption(){
        let entry=Arc::new(WaveInflight::new());
        let waiter={let entry=entry.clone();std::thread::spawn(move||entry.wait())};
        std::thread::sleep(Duration::from_millis(40));
        assert!(!waiter.is_finished(),"等待者不能绕过正在进行的解码");
        entry.finish(Err("解码失败".into()));
        assert_eq!(waiter.join().unwrap().unwrap_err(),"解码失败");
        let entry=Arc::new(WaveInflight::new());
        let waiter={let entry=entry.clone();std::thread::spawn(move||entry.wait())};
        entry.finish_interrupted("解码线程中断");
        assert!(waiter.join().unwrap().unwrap_err().contains("中断"));
    }
    #[test]
    fn concurrent_same_waveform_requests_share_one_cache_record(){
        let temp=TestDir::new();let source=sample("pcm-44100.wav");
        let mut handles=Vec::new();
        for _ in 0..3{
            let source=source.clone();let dir=temp.0.clone();
            handles.push(std::thread::spawn(move||cached_waveform_with_priority(&source,Some(&dir),true,WavePriority::Foreground).unwrap()));
        }
        let waves:Vec<Waveform>=handles.into_iter().map(|handle|handle.join().unwrap()).collect();
        assert!(!waves[0].peaks.is_empty());
        assert!(waves.iter().all(|wave|wave.peaks==waves[0].peaks));
        let records=fs::read_dir(&temp.0).unwrap().filter(|entry|entry.as_ref().is_ok_and(|entry|entry.path().extension().is_some_and(|ext|ext=="json"))).count();
        assert_eq!(records,1,"并发命中同一素材只应生成一份记录");
        let identity=WaveIdentity::for_variant(&source,1).unwrap();
        assert!(read_cached(&temp.0,&identity).is_some());
        // 解码失败要释放闸门与在途记录，后续请求不能卡死。
        for _ in 0..6{assert!(cached_waveform_with_priority(Path::new("missing-waveform-input.wav"),None,false,WavePriority::Foreground).is_err());}
    }
    #[test]
    fn cache_limits_are_variant_specific_and_generous(){
        let (mini_entries,mini_bytes)=cache_limits(1);let (full_entries,full_bytes)=cache_limits(0);
        assert!(mini_entries>=8_000&&mini_bytes>=64*1024*1024);
        assert!(full_entries>=512&&full_bytes>=64*1024*1024);
        assert!(mini_entries>full_entries);
    }
    fn wait_preheat_idle(){
        let until=Instant::now()+Duration::from_secs(8);
        loop{
            let idle={let state=wave_preheat_state().lock().unwrap_or_else(|e|e.into_inner());state.queue.is_empty()&&!state.worker};
            if idle{return;}
            assert!(Instant::now()<until,"preheat worker timed out");
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    #[test]
    fn preheat_writes_mini_cache_for_ready_assets_and_skips_existing(){
        let temp=TestDir::new();
        let catalog=CatalogState::new(temp.0.join("catalog.sqlite")).unwrap();
        let canonical=fs::canonicalize(sample("pcm-44100.wav")).unwrap();
        let meta=fs::metadata(&canonical).unwrap();
        let modified=meta.modified().unwrap().duration_since(UNIX_EPOCH).unwrap().as_nanos().to_string();
        let id=uuid::Uuid::new_v4().to_string();
        let conn=rusqlite::Connection::open(catalog.database_path()).unwrap();
        conn.execute("INSERT INTO assets(id,path_key,path,name,format,size,modified,rate,channels,duration,status) VALUES(?1,?2,?2,'pcm-44100.wav','WAV',?3,?4,44100,1,0.5,'ready')",rusqlite::params![id,canonical.display().to_string(),meta.len(),modified]).unwrap();
        conn.execute("INSERT INTO asset_libraries(asset_id,library) VALUES(?1,'sound')",[&id]).unwrap();
        drop(conn);
        assert_eq!(startup_preheat_ids(&catalog.database_path()),vec![id.clone()]);
        let dir=temp.0.join("mini-cache");
        assert_eq!(enqueue_preheat(catalog.clone(),vec![id.clone(),id.clone()],dir.clone()),1,"同一批重复 id 只入队一次");
        wait_preheat_idle();
        let identity=WaveIdentity::for_variant(&canonical,1).unwrap();
        let record=dir.join(identity.filename());
        let cached=read_cached(&dir,&identity).expect("预热应写入简化小波形缓存");
        assert!(cached.peaks.len()<=WAVE_MINI_PEAKS);
        let bytes=fs::read(&record).unwrap();
        assert_eq!(enqueue_preheat(catalog.clone(),vec![id.clone()],dir.clone()),1);
        wait_preheat_idle();
        assert_eq!(fs::read(&record).unwrap(),bytes,"已有有效缓存不应被重写");
        let records=fs::read_dir(&dir).unwrap().filter(|entry|entry.as_ref().is_ok_and(|entry|entry.path().extension().is_some_and(|ext|ext=="json"))).count();
        assert_eq!(records,1);
    }
    #[test]
    fn volume_and_stop_commands_do_not_require_a_device(){
        let player=PlayerState::new();
        let volume=player.request(Command::Control{action:"volume".into(),value:Some(0.25)}).unwrap();
        assert_eq!(volume.volume,0.25);assert_eq!(volume.state,"idle");
        let stopped=player.request(Command::Control{action:"stop".into(),value:None}).unwrap();
        assert_eq!(stopped.state,"stopped");assert!(stopped.id.is_none());
    }
    #[test]
    fn seek_without_active_sink_cues_playhead_instead_of_blocking(){
        let player=PlayerState::new();
        let missing=std::env::temp_dir().join(format!("sound-workbench-missing-{}.wav",uuid::Uuid::new_v4()));
        // 加载失败会留下已选素材记录（last/id）且没有 sink，正好覆盖停止/结束后的无通道状态。
        assert!(player.request(Command::Load{id:"fixture".into(),path:missing,position:0.0,stop_if_same:false}).is_err());
        let cue=player.request(Command::Control{action:"seek".into(),value:Some(0.625)}).unwrap();
        assert_eq!(cue.state,"paused");assert!((cue.position-0.625).abs()<1e-9);assert!(cue.error.is_none());
        let stopped=player.request(Command::Control{action:"stop".into(),value:None}).unwrap();
        assert_eq!(stopped.state,"stopped");assert_eq!(stopped.position,0.0);
        let cue=player.request(Command::Control{action:"seek".into(),value:Some(0.25)}).unwrap();
        assert_eq!(cue.state,"paused");assert!((cue.position-0.25).abs()<1e-9);
        // 从未选择过素材时仍拒绝定位，但不再出现旧的「请先播放音频再定位」拦截文案。
        let fresh=PlayerState::new();
        let error=fresh.request(Command::Control{action:"seek".into(),value:Some(0.2)}).unwrap_err();
        assert!(error.contains("请先选择一条素材再定位"),"unexpected error: {error}");
        assert!(!error.contains("请先播放音频再定位"));
    }
    #[test]
    fn resume_uses_cued_position_only_after_pause_or_seek(){
        let cued=PlayerSnapshot{id:Some("fixture".into()),state:"paused".into(),position:0.75,duration:Some(2.0),..Default::default()};
        assert_eq!(resume_start_position(&cued),0.75);
        let stopped=PlayerSnapshot{state:"stopped".into(),position:0.75,..cued.clone()};
        assert_eq!(resume_start_position(&stopped),0.0);
        let ended=PlayerSnapshot{state:"ended".into(),position:2.0,..cued.clone()};
        assert_eq!(resume_start_position(&ended),0.0);
    }
    #[test]
    fn preview_toggle_stops_only_live_same_asset_playback(){
        let live=PlayerSnapshot{id:Some("asset-a".into()),state:"playing".into(),position:1.2,duration:Some(3.0),..Default::default()};
        assert!(preview_toggle_stops(&live,true,"asset-a"),"播放中再次点同一小波形应停止");
        let paused=PlayerSnapshot{state:"paused".into(),..live.clone()};
        assert!(preview_toggle_stops(&paused,true,"asset-a"),"暂停中再次点同一小波形应停止");
        assert!(!preview_toggle_stops(&paused,false,"asset-a"),"无活动声道的定位待播仍应按点击位置试听");
        assert!(!preview_toggle_stops(&live,true,"asset-b"),"点其他小波形保持切换试听");
        assert!(!preview_toggle_stops(&live,false,"asset-a"),"声道已释放（播完/结束）按点击位置重新试听");
        for state in ["stopped","ended","error","idle"]{
            let other=PlayerSnapshot{state:state.into(),..live.clone()};
            assert!(!preview_toggle_stops(&other,true,"asset-a"),"非播放/暂停态不拦截: {state}");
        }
        assert!(!preview_toggle_stops(&PlayerSnapshot{id:None,..live.clone()},true,"asset-a"));
    }
}
