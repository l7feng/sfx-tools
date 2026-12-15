import React,{useEffect,useRef,useState,useSyncExternalStore} from 'react';
import {invoke,isTauri} from '@tauri-apps/api/core';
import {formatBytes,type CatalogAsset} from './catalog-client';
import {beginDragOut,endDragOut} from './drag-out';
import {timeLabel} from './demo-data';
import {AudioToolbar,DEFAULT_TOOL_OPTIONS} from './audio-toolbar';
import {clearArmedIf,getArmed,setArmed,subscribeArmed} from './audio-armed';
import {ProcessedDragHandle} from './processed-drag';
import {Envelope,channelLanes} from './waveform';
import {getWaveform,reverseEnvelope,type WaveformData} from './waveform-data';
import {getFullWaveform,type FullWaveSnapshot} from './full-wave-client';
import {usePlaybackClock} from './playback-clock';
import {SpectralView,type VisualData,type VisualSnapshot} from './spectral-view';
import {safeWaveMode,waveModes,type WaveMode} from './spectral-state';
import {analyzeVisual} from './visual-client';
import {ContextMenu} from './context-menu';
import {closestFromTarget} from './dom-target';
import {clipsInitialFolder} from './settings-client';
type Snapshot={id:string|null;state:string;position:number;duration:number|null;volume:number;looping:boolean;error:string|null};
type Waveform=WaveformData;
const initial:Snapshot={id:null,state:'idle',position:0,duration:null,volume:.8,looping:false,error:null};
export function NativePlayer({selected,collapsed=false,onToggle,defaultVolume=80,stopOnDragToDaw=true,onUnavailable}:{selected:CatalogAsset|null;collapsed?:boolean;onToggle?:()=>void;defaultVolume?:number;stopOnDragToDaw?:boolean;onUnavailable?:(id:string)=>void}){
 const native=isTauri(),[snapshot,setSnapshot]=useState(initial),[wave,setWave]=useState<Waveform|null>(null),[waveError,setWaveError]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false),[waveLoading,setWaveLoading]=useState(false),[retry,setRetry]=useState(0),[volumeDraft,setVolumeDraft]=useState<number|null>(null),[loaded,setLoaded]=useState<{id:string;name:string}|null>(null);
 // 2026-12-15：加载失败时不保留上一首的标题/波形——记住这次失败（id + 提示），界面改显示选中项与「文件不可访问」，
 // 引擎里真正还在的那一首只在参数区标成「上次播放」。上一首的名字在 loaded 对不上时按 id 回查目录。
 const [failed,setFailed]=useState<{id:string;name:string;message:string}|null>(null),[snapshotName,setSnapshotName]=useState<string|null>(null);
 const rendered=!!snapshot.id?.startsWith('render:');
 const processed=!!snapshot.id?.startsWith('tool:');const derived=rendered||processed;
 const failedHere=!!selected&&failed?.id===selected.id;
 const unavailable=!derived&&!!selected&&(selected.status!=='ready'||failedHere);
 // 统一处理结果通道：反转激活时把已解码的峰值镜像显示（不伪造波形），变速结果条直接提供「拖到 DAW」。
 const armed=useSyncExternalStore(subscribeArmed,getArmed,getArmed);
 const reversePreview=!derived&&!unavailable&&!!selected&&armed?.op==='reverse'&&armed.assetId===selected.id;
 const speedArmed=armed?.op==='speed'&&armed.assetId===selected?.id&&!!armed.jobId?armed:null;
 const displayPosition=usePlaybackClock(snapshot);
 // 换选素材或文件本身更新（modified 变化）时清掉旧的加载失败；同一素材在原地失联时保留失败提示。
 useEffect(()=>{setFailed(null);setError('');},[selected?.id,selected?.modified]);
 // 重新扫描把同一素材恢复为可用后，之前的失败标记自动作废，可直接再播。
 useEffect(()=>{if(selected?.status==='ready')setFailed(old=>old?.id===selected.id?null:old);},[selected?.id,selected?.status]);
 useEffect(()=>{
  if(!snapshot.id||derived||loaded?.id===snapshot.id){setSnapshotName(null);return;}
  let cancelled=false;
  void invoke<CatalogAsset[]>('catalog_get_items',{ids:[snapshot.id]}).then(items=>{if(!cancelled)setSnapshotName(items[0]?.name??null);}).catch(()=>{if(!cancelled)setSnapshotName(null);});
  return()=>{cancelled=true;};
 },[snapshot.id,derived,loaded?.id]);
 const [waveMode,setWaveMode]=useState<WaveMode>(()=>{try{return safeWaveMode(localStorage.getItem('sound-workbench-wave-mode-v1'));}catch{return 'peaks';}}),[waveMenu,setWaveMenu]=useState(false),[visual,setVisual]=useState<VisualData|null>(null),[visualKey,setVisualKey]=useState<string|null>(null),[visualStatus,setVisualStatus]=useState<VisualSnapshot|null>(null),[visualError,setVisualError]=useState(''),[visualRetry,setVisualRetry]=useState(0);const visualAbort=useRef<AbortController|null>(null);
 const needsVisual=waveMode!=='peaks';
 const selectedVisualKey=JSON.stringify([selected?.id,selected?.size,selected?.modified]);const shownVisual=visualKey===selectedVisualKey?visual:null;
 useEffect(()=>{try{localStorage.setItem('sound-workbench-wave-mode-v1',waveMode);}catch{/* 配色存储不可用仍可操作 */}},[waveMode]);
 useEffect(()=>{setVisual(null);setVisualStatus(null);setVisualError('');if(!selected||!native||derived||unavailable||!needsVisual||reversePreview)return;const abort=new AbortController();setVisualKey(selectedVisualKey);visualAbort.current=abort;let done=false;void analyzeVisual(selected.id,abort.signal,value=>{if(!done)setVisualStatus(value);}).then(value=>{if(!done)setVisual(value);},error=>{if(!done&&(error as Error).name!=='AbortError')setVisualError(String(error));});return()=>{done=true;abort.abort();if(visualAbort.current===abort)visualAbort.current=null;};},[selected?.id,selected?.modified,selected?.size,native,derived,needsVisual,visualRetry,unavailable,reversePreview]);
 const [fullWave,setFullWave]=useState<FullWaveSnapshot|null>(null),[fullJob,setFullJob]=useState<string|null>(null),[fullError,setFullError]=useState('');const fullAbort=useRef<AbortController|null>(null);
 const [waveSeek,setWaveSeek]=useState<number|null>(null),[fullSeek,setFullSeek]=useState<number|null>(null),[speed,setSpeed]=useState(1),[speedNote,setSpeedNote]=useState('');
 const [selection,setSelection]=useState<{start:number;end:number}|null>(null),[dragging,setDragging]=useState<{anchor:number;current:number}|null>(null),[segmentStop,setSegmentStop]=useState<number|null>(null),[message,setMessage]=useState('');
 const [segmentMenu,setSegmentMenu]=useState<{x:number;y:number}|null>(null);
 // 3B 拖拽导出：后台预渲染好的选区临时片段信息；Ctrl+左键在已有选区内按下拖动时记录的起点与拖拽锁。
 const [clipPrep,setClipPrep]=useState<{id:string;start:number;end:number;name:string;bytes:number;duration:number}|null>(null);
 const clipDrag=useRef<{pointer:number;x:number;y:number}|null>(null),clipDragLock=useRef(false);
 const dragAnchor=useRef<{x:number;fraction:number}|null>(null);
 const appliedVolume=useRef<number|null>(null);
 const lock=useRef(false),alive=useRef(true),statusRevision=useRef(0);
 useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
 useEffect(()=>{
  if(!native)return;let done=false,timer:number;
  const poll=async()=>{const version=statusRevision.current;try{const next=await invoke<Snapshot>('player_status');if(!done&&version===statusRevision.current)setSnapshot(next);}catch(e){if(!done)setError(String(e));}finally{if(!done)timer=window.setTimeout(poll,250);}};
  void poll();return()=>{done=true;clearTimeout(timer);};
 },[native]);
 useEffect(()=>{
  let done=false,fullReady=false;setWave(null);setWaveError('');setFullError('');setFullWave(null);setFullJob(null);setWaveLoading(false);setWaveSeek(null);
  if(!selected||!native||derived||unavailable)return;
  setWaveLoading(true);const abort=new AbortController(),quickAbort=new AbortController();fullAbort.current=abort;
  // 详情页瞬时波形先取简化小波形（与列表/预热的 mini 缓存共用），完整 8192 点由 full-wave 单独接管，避免冷选时同一文件做两次全长解码。
  void getWaveform(selected,10,quickAbort.signal,{simple:true}).then(result=>{if(!done&&!fullReady)setWave(result);}).catch(e=>{if(!done&&!fullReady)setWaveError(String(e));}).finally(()=>{if(!done)setWaveLoading(false);});
  void getFullWaveform(selected,abort.signal,value=>{if(!done)setFullWave(value);}).then(result=>{if(!done){fullReady=true;quickAbort.abort();setWave(result.wave);setFullJob(result.jobId);setWaveError('');setWaveLoading(false);}}).catch(e=>{if(!done&&(e as Error).name!=='AbortError')setFullError(String(e));});
  return()=>{done=true;abort.abort();quickAbort.abort();if(fullAbort.current===abort)fullAbort.current=null;};
 },[selected?.id,selected?.modified,selected?.size,native,retry,derived,unavailable]);
 async function run(command:string,args:Record<string,unknown>){
  if(lock.current)return;lock.current=true;setBusy(true);setError('');statusRevision.current++;
  const loading=command==='player_load'||command==='player_preview_at'||command==='player_preview_full_at';
  try{const next=await invoke<Snapshot>(command,args);if(alive.current){setSnapshot(next);if(loading)setFailed(null);if(command==='player_load'&&selected)setLoaded({id:selected.id,name:selected.name});}}
  catch(e){if(alive.current){const message=String(e);setError(message);if(loading&&selected&&args.id===selected.id){setFailed({id:selected.id,name:selected.name,message});onUnavailable?.(selected.id);}}}finally{statusRevision.current++;lock.current=false;if(alive.current)setBusy(false);}
 }
 useEffect(()=>{setFullSeek(null);setWaveSeek(null);},[snapshot.id]);
 const volume=volumeDraft??Math.round(snapshot.volume*100);
 const commitVolume=(value:number)=>{void control('volume',value/100).finally(()=>setVolumeDraft(null));};
 /** Ctrl+左击复位（2026-11-18）：变速回 1.00× 且不生成文件；音量回设置里的默认试听音量。 */
 const resetSpeed=()=>{if(busy)return;setSpeed(1);setSpeedNote('已回到原速 1.00×，不会生成新文件。');clearArmedIf(current=>current.op==='speed'&&current.assetId===selected?.id);};
 const resetVolume=()=>{if(busy||!native)return;setVolumeDraft(null);void control('volume',Math.max(0,Math.min(100,defaultVolume))/100);};
 const same=!!selected&&snapshot.id===selected.id;
 const control=(action:string,value:number|null=null)=>run('player_control',{action,value});
 useEffect(()=>{if(native&&!busy&&appliedVolume.current!==defaultVolume){appliedVolume.current=defaultVolume;void control('volume',Math.max(0,Math.min(100,defaultVolume))/100);}},[native,busy,defaultVolume]);
 useEffect(()=>{if(selected&&snapshot.id===selected.id)setLoaded({id:selected.id,name:selected.name});},[snapshot.id,selected?.id,selected?.name]);
 const playSelected=()=>{if(!selected||unavailable)return;if(same&&snapshot.state==='playing')void control('pause');else if(same&&snapshot.state==='paused')void control('resume');else void run('player_load',{id:selected.id});};
 useEffect(()=>{const key=(event:KeyboardEvent)=>{if(!native||document.querySelector('dialog[open]')||closestFromTarget(event.target,'input,textarea,select,button:not(.asset-name),a,summary,[role=separator]'))return;if(event.code==='Space'){event.preventDefault();if(derived){if(snapshot.state==='playing')void control('pause');else if(snapshot.state==='paused')void control('resume');else if(snapshot.id){if(rendered)void run('player_render_preview',{jobId:snapshot.id.slice('render:'.length)});else{const parts=snapshot.id.split(':');void run('audio_tools_preview',{jobId:parts[1],index:Number(parts[2]??0)});}}}else playSelected();}};window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key);});
 // 2026-12-15：trackName 是引擎里实际加载的那一首；加载失败时它退到参数区的「上次播放：…」，标题区改显示选中项。
 const trackName=processed?'处理结果试听':rendered?'叠层渲染试听':snapshot.id?(loaded?.id===snapshot.id?loaded.name:snapshotName):null;
 const playingName=trackName??(snapshot.id?snapshot.id:'尚未播放');
 const lastPlayedName=trackName;
 // 反转预览时显示的波形时间轴是镜像的：定位/播放都换算回原音频的对应位置（总时长 - 显示位置）。
 const seekWave=(position:number)=>{if(!selected)return;const at=reversePreview?Math.max(0,shownDuration-position):position;if(same)void control('seek',at);else void run(fullJob?'player_preview_full_at':'player_preview_at',{id:selected.id,position:at,...(fullJob?{jobId:fullJob}:{})});};
 const shownDuration=needsVisual&&shownVisual?shownVisual.duration:wave?.analyzed_duration??0;
 const baseProgress=same?Math.min(1,displayPosition/(shownDuration||1)):0;
 const progress=reversePreview&&baseProgress>0?1-baseProgress:baseProgress;
 const waveFraction=(event:React.PointerEvent<HTMLDivElement>)=>{const rect=event.currentTarget.getBoundingClientRect();return Math.max(0,Math.min(1,(event.clientX-rect.left)/Math.max(1,rect.width)));};
 const beginSelect=(event:React.PointerEvent<HTMLDivElement>)=>{if(event.button!==0||busy||!shownDuration||derived)return;const fraction=waveFraction(event);setSegmentMenu(null);const position=fraction*shownDuration;
  // 反转预览只做镜像波形的单击定位，不进入拖选/片段拖出（选区对应原音频时间轴，容易误会）。
  if(reversePreview){seekWave(position);return;}
  // 3B：只有按住 Ctrl 并在已有选区范围内按下，才进入「拖出选区临时片段」手势；普通左键/其他位置仍是拖选。
  if((event.ctrlKey||event.metaKey)&&selection&&position>=selection.start&&position<=selection.end&&native&&selected&&selected.status==='ready'&&!lock.current&&!clipDragLock.current){event.preventDefault();event.currentTarget.setPointerCapture(event.pointerId);clipDrag.current={pointer:event.pointerId,x:event.clientX,y:event.clientY};return;}
  event.currentTarget.setPointerCapture(event.pointerId);dragAnchor.current={x:event.clientX,fraction};setDragging({anchor:fraction,current:fraction});};
 const moveSelect=(event:React.PointerEvent<HTMLDivElement>)=>{
  const clip=clipDrag.current;
  if(clip){
   if(clip.pointer!==event.pointerId||clipDragLock.current)return;
   if(!(event.buttons&1)){clipDrag.current=null;return;}
   if(Math.hypot(event.clientX-clip.x,event.clientY-clip.y)<6)return;
   clipDrag.current=null;
   if(!selected||!selection)return;
   event.preventDefault();clipDragLock.current=true;setSegmentMenu(null);setError('');setMessage('');
   const {start,end}=selection;const id=selected.id;const layer=event.currentTarget;
   if(layer.hasPointerCapture(event.pointerId))layer.releasePointerCapture(event.pointerId);
   if(stopOnDragToDaw)void invoke('player_control',{action:'stop',value:null}).catch(()=>{});
   beginDragOut();document.body.classList.add('is-drag-out');
   void invoke<string>('audio_clip_drag_out',{id,start,end}).then(result=>{if(alive.current)setMessage(`选区片段已作为临时 WAV 拖出 · ${result}`);}).catch(error=>{if(alive.current)setError(String(error));}).finally(()=>{document.body.classList.remove('is-drag-out');endDragOut();clipDragLock.current=false;});
   return;
  }
  if(!dragAnchor.current)return;setDragging({anchor:dragAnchor.current.fraction,current:waveFraction(event)});
 };
 const endSelect=(event:React.PointerEvent<HTMLDivElement>)=>{if(clipDrag.current){clipDrag.current=null;return;}const anchor=dragAnchor.current;dragAnchor.current=null;setDragging(null);if(!anchor||!shownDuration)return;const fraction=waveFraction(event);setSegmentMenu(null);if(Math.abs(event.clientX-anchor.x)<4){const position=fraction*shownDuration;if(selection&&(position<selection.start||position>selection.end)){setSelection(null);setSegmentStop(null);setMessage('');}seekWave(position);return;}const start=Math.min(anchor.fraction,fraction)*shownDuration,end=Math.max(anchor.fraction,fraction)*shownDuration;if(end-start<0.05)return;setSelection({start,end});setSegmentStop(null);setMessage('');};
 const clearSelection=()=>{setSelection(null);setSegmentStop(null);setMessage('');setSegmentMenu(null);};
 /** 右键菜单入口：只在已有选区时接管右键，避免无选区时吞掉浏览器原生菜单。 */
 const openSegmentMenu=(event:React.MouseEvent<HTMLElement>)=>{if(derived||unavailable||reversePreview||!selection||!shownDuration)return;event.preventDefault();event.stopPropagation();setSegmentMenu({x:event.clientX,y:event.clientY});};
 // 0.1.53 选区两端手柄：11px 命中区，按下变握拳，拖动只改被抓住的那一端。
 const edgeRef=useRef<{edge:'start'|'end';fixed:number}|null>(null);
 const fractionAt=(clientX:number,element:Element)=>{const host=element.closest('.real-wave-area')??element;const rect=host.getBoundingClientRect();return Math.max(0,Math.min(1,(clientX-rect.left)/Math.max(1,rect.width)));};
 const beginEdgeSelect=(event:React.PointerEvent<HTMLSpanElement>,edge:'start'|'end')=>{if(event.button!==0||busy||!shownDuration||!selection)return;event.preventDefault();event.stopPropagation();setSegmentMenu(null);const fixed=edge==='start'?selection.end:selection.start;event.currentTarget.setPointerCapture(event.pointerId);edgeRef.current={edge,fixed};const at=(edge==='start'?selection.start:selection.end)/shownDuration;dragAnchor.current={x:event.clientX,fraction:fixed/shownDuration};setDragging({anchor:fixed/shownDuration,current:at});};
 const moveEdgeSelect=(event:React.PointerEvent<HTMLSpanElement>)=>{if(!edgeRef.current||!dragAnchor.current)return;setDragging({anchor:dragAnchor.current.fraction,current:fractionAt(event.clientX,event.currentTarget)});};
 const endEdgeSelect=(event:React.PointerEvent<HTMLSpanElement>)=>{const edge=edgeRef.current;edgeRef.current=null;dragAnchor.current=null;setDragging(null);setSegmentMenu(null);if(!edge||!shownDuration)return;const at=fractionAt(event.clientX,event.currentTarget)*shownDuration;const start=edge.edge==='start'?Math.min(at,edge.fixed):edge.fixed,end=edge.edge==='start'?edge.fixed:Math.max(at,edge.fixed);if(end-start<0.05)return;setSelection({start,end});setSegmentStop(null);setMessage('');};
 async function auditionSegment(){
  if(!selection||!selected)return;const {start,end}=selection;setError('');setMessage('');
  if(same&&['playing','paused'].includes(snapshot.state)){
   await run('player_control',{action:'seek',value:start});
   if(alive.current){await run('player_control',{action:'resume'});}
  }else{
   await run(fullJob?'player_preview_full_at':'player_preview_at',{id:selected.id,position:start,...(fullJob?{jobId:fullJob}:{})});
  }
  if(alive.current)setSegmentStop(end);
 }
 async function exportSegment(){
  if(!selection||!selected||lock.current)return;const {start,end}=selection;
  lock.current=true;setBusy(true);setError('');setMessage('');
  try{
   const folder=await invoke<string|null>('catalog_pick_folder',{initial:await clipsInitialFolder()});if(!folder)return;
   const result=await invoke<{paths:string[];bytes:number}>('audio_clip_export',{id:selected.id,start,end,folder});
   if(alive.current)setMessage(`已导出片段 WAV：${result.paths[0]?.split(/[\\/]/).pop()??'片段文件'}，原音频未改写。`);
  }catch(e){if(alive.current)setError(String(e));}
  finally{lock.current=false;if(alive.current)setBusy(false);}
 }
 async function commitSpeed(value:number){
  if(!native||!selected||selected.status!=='ready'||failedHere||busy||lock.current)return;
  if(Math.abs(value-1)<0.005){setSpeedNote('原速，不生成新文件。');return;}
  lock.current=true;setBusy(true);setError('');setSpeedNote(`正在生成 ${value.toFixed(2)}×…`);
  clearArmedIf(current=>current.op==='speed'&&current.assetId===selected.id);
  try{
   const jobId=await invoke<string>('audio_tools_start',{id:selected.id,operation:'speed',options:{...DEFAULT_TOOL_OPTIONS,speed:value}});
   let status=await invoke<{job_id:string|null;status:string;progress:number;error:string|null}>('audio_tools_status');
   while(alive.current&&['preparing','queued','running','cancelling'].includes(status.status)){
    setSpeedNote(`正在生成 ${value.toFixed(2)}× · ${Math.round(Math.max(0,Math.min(1,status.progress||0))*100)}%`);
    await new Promise(resolve=>window.setTimeout(resolve,400));
    status=await invoke<{job_id:string|null;status:string;progress:number;error:string|null}>('audio_tools_status');
   }
   if(!alive.current)return;
   if(status.job_id!==jobId||status.status!=='completed'){setSpeedNote('');setError(status.error||'变速生成未完成，请重试。');return;}
   await invoke('audio_tools_preview',{jobId,index:0});
   // 统一「处理结果」通道（2026-12-15）：变速结果激活后可直接拖到 DAW（结果条按钮或拖出列表行）。
   setArmed({op:'speed',jobId,assetId:selected.id,outputIndex:0,speed:value});
   if(alive.current)setSpeedNote(`已生成 ${value.toFixed(2)}× 并开始试听；可直接拖到 DAW 或拖出列表行`);
  }catch(e){if(alive.current){setSpeedNote('');setError(String(e));}}
  finally{lock.current=false;if(alive.current)setBusy(false);}
 }
 useEffect(()=>{setSegmentStop(null);setMessage('');setSegmentMenu(null);},[selected?.id]);
 // 进入反转预览时清掉原时间轴上的选区/片段菜单，避免选区拖出与镜像波形错位。
 useEffect(()=>{if(!reversePreview)return;dragAnchor.current=null;clipDrag.current=null;edgeRef.current=null;setDragging(null);setSelection(null);setSegmentStop(null);setSegmentMenu(null);},[reversePreview]);
 // 3B 拖拽导出：选区确定后由后台渲染成应用临时目录里的 WAV 片段（不弹导出窗口），拖出时直接传给 OLE 拖拽。
 useEffect(()=>{
  setClipPrep(null);
  if(!native||!selected||!selection||derived||selected.status!=='ready')return;
  let cancelled=false;const {start,end}=selection;const id=selected.id;
  const timer=window.setTimeout(()=>{
   void invoke<{name:string;bytes:number;duration:number}>('audio_clip_drag_prepare',{id,start,end}).then(file=>{
    if(!cancelled&&alive.current)setClipPrep({id,start,end,name:file.name,bytes:file.bytes,duration:file.duration});
   }).catch(()=>{/* 预生成失败不打扰；真正拖出时会重新生成并提示错误 */});
  },120);
  return()=>{cancelled=true;window.clearTimeout(timer);};
 },[native,selected?.id,selected?.status,selection?.start,selection?.end,derived]);
 useEffect(()=>{
  if(segmentStop==null)return;
  if(!same){setSegmentStop(null);return;}
  if(snapshot.state!=='playing'){if(['ended','stopped','error'].includes(snapshot.state))setSegmentStop(null);return;}
  if(snapshot.position>=segmentStop-0.015){setSegmentStop(null);void control('pause');}
 },[snapshot.position,snapshot.state,segmentStop,same]);
 const stateLabels:Record<string,string>={idle:'待机',loading:'加载中',playing:'播放中',paused:'已暂停',stopped:'已停止',ended:'已结束',error:'播放错误'};
 /** 空状态单独走结构化排版；加载中 / 报错 / 派生结果仍是一行说明文字。 */
 const waveMessage=unavailable?(failedHere?'文件不可访问，未加载波形。':(selected?.error||'文件不可访问：可能已被移动、删除，或所在磁盘未连接；可重新扫描所在目录，或从库中删除。')):derived?'派生处理结果可使用下方整段定位。':reversePreview?(!wave?(waveLoading?'正在读取音频并生成完整波形…':waveError||''):''):needsVisual?(visualError||visualStatus?.status==='cancelled'?'高级视图暂不可用，请重试或切回峰值。':selected?'正在读取真实采样生成高级波形概览…':'选择素材查看真实RMS与频谱。'):waveLoading?'正在读取音频并生成完整波形…':waveError||'';
 const rangeFractions=reversePreview?null:dragging?{start:Math.min(dragging.anchor,dragging.current),end:Math.max(dragging.anchor,dragging.current)}:selection&&shownDuration?{start:Math.max(0,Math.min(1,selection.start/shownDuration)),end:Math.max(0,Math.min(1,selection.end/shownDuration))}:null;
 // 反转预览只镜像已解码的峰值/声道轨道；视觉分析在反转期间暂停，切回普通波形后自动重新开始。
 const envelopePeaks=needsVisual&&shownVisual?shownVisual.peaks:wave?.peaks??[];
 const envelopeLanes=needsVisual&&shownVisual?channelLanes({channel_peaks:shownVisual.channel_peaks}):wave?channelLanes(wave):null;
 const displayEnvelope=reversePreview?reverseEnvelope(envelopePeaks,envelopeLanes):{peaks:envelopePeaks,lanes:envelopeLanes};
 const canShowWave=!derived&&!unavailable&&(reversePreview?displayEnvelope.peaks.length>0:needsVisual?!!shownVisual:displayEnvelope.peaks.length>0);
 const clipReady=!!clipPrep&&!!selected&&!!selection&&clipPrep.id===selected.id&&clipPrep.start===selection.start&&clipPrep.end===selection.end;
 const clipTitle=`按住 Ctrl 在选区范围内按下左键并拖动：拖出的是后台渲染的选区临时 WAV${clipReady?`（${clipPrep!.name} · ${formatBytes(clipPrep!.bytes)}）`:''}，不弹窗、不是原文件；拖入 DAW 后不能回扩到选区外。`;
 return <section className={`player real-player ${collapsed?'is-collapsed':''}`} aria-label="真实音频播放器"><div className="player-heading"><div><span className={`player-status${unavailable?' is-unavailable':''}`}>{unavailable?'文件不可访问':stateLabels[snapshot.state]??snapshot.state}</span><strong title={unavailable?selected!.name:playingName}>{unavailable?selected!.name:playingName}</strong></div><span className="player-spec">{derived?`${processed?'处理':'叠层混音'}结果 · 使用整段定位`:unavailable?<>上次播放：{lastPlayedName??(snapshot.id?'上一首素材':'尚未播放过素材')}</>:<>波形：{selected?.name??'先选择素材'}{reversePreview?' · 反转预览（时间轴已镜像）':needsVisual&&shownVisual?` · 高级概览 ${timeLabel(shownVisual.duration)}`:wave?` · ${wave.truncated?'前段':'已分析'} ${timeLabel(wave.analyzed_duration)}`:''}</>}</span>{!derived&&!unavailable&&!reversePreview&&!collapsed&&<div className="wave-mode-menu"><button type="button" className="wave-mode-trigger" aria-haspopup="listbox" aria-expanded={waveMenu} onClick={()=>setWaveMenu(v=>!v)}><span>波形视图</span><b>{waveModes.find(item=>item.id===waveMode)?.label??'峰值'}</b><span className="wave-mode-caret" aria-hidden="true">▾</span></button>{waveMenu&&<><div className="wave-mode-scrim" onClick={()=>setWaveMenu(false)}/><div className="wave-mode-pop" role="listbox" aria-label="波形显示模式">{waveModes.map(item=><button key={item.id} type="button" role="option" aria-selected={item.id===waveMode} className={item.id===waveMode?'is-active':''} onClick={()=>{setWaveMode(item.id);setWaveMenu(false)}}>{item.label}</button>)}</div></>}</div>}{onToggle&&<button onClick={onToggle} aria-label={collapsed?'展开底部播放器':'折叠底部播放器'} aria-expanded={!collapsed}>{collapsed?'⌃':'⌄'}</button>}</div>
 {!collapsed&&<div className="real-wave-area" onContextMenu={openSegmentMenu}>{!derived&&!unavailable&&!reversePreview&&<div className="wave-view-controls wave-overlay">{needsVisual&&visualStatus?.status==='running'&&<><span role="status">真实RMS/频谱分析 {Math.round((visualStatus.progress??0)*100)}%</span><button onClick={()=>{visualAbort.current?.abort();setVisualStatus(old=>old?{...old,status:'cancelled'}:old);}}>取消</button></>}{needsVisual&&(visualError||visualStatus?.status==='cancelled')&&<><span className="asset-error" role="alert">{visualError||'高级分析已取消'}</span><button onClick={()=>setVisualRetry(value=>value+1)}>重试</button></>}</div>}{canShowWave?<>{needsVisual&&shownVisual&&!reversePreview?<SpectralView mode={waveMode} data={shownVisual} progress={progress}/>:<><Envelope peaks={displayEnvelope.peaks} lanes={displayEnvelope.lanes} progress={progress}/>{displayEnvelope.lanes&&<div className="spectral-lane-labels" aria-hidden="true"><span>L</span><span>R</span></div>}</>}{reversePreview&&<span className="wave-reverse-badge" role="status">反转预览 · 时间轴已镜像，拖出即为反转结果</span>}<input className="seek" type="range" aria-label="在完整波形内定位" min="0" max={shownDuration||1} step="0.01" value={waveSeek??(same?(reversePreview?Math.max(0,shownDuration-Math.min(displayPosition,shownDuration)):Math.min(displayPosition,shownDuration)):0)} disabled={busy||!shownDuration||needsVisual&&!same&&!fullJob} onPointerCancel={()=>setWaveSeek(null)} onChange={e=>setWaveSeek(Number(e.target.value))} onPointerUp={e=>{seekWave(Number(e.currentTarget.value));setWaveSeek(null);}} onKeyUp={e=>{if(['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','PageUp','PageDown','Home','End'].includes(e.key)){seekWave(Number(e.currentTarget.value));setWaveSeek(null);setFullSeek(null);}}}/>{rangeFractions&&<div className="wave-selection" aria-hidden="true" style={{left:`${rangeFractions.start*100}%`,width:`${Math.max(0,rangeFractions.end-rangeFractions.start)*100}%`}}><span className="wave-selection-handle is-start" role="slider" aria-label="调整片段起点" aria-valuemin={0} aria-valuemax={Math.round(shownDuration*100)/100} aria-valuenow={Math.round(selection?.start??0)} tabIndex={-1} onPointerDown={event=>beginEdgeSelect(event,'start')} onPointerMove={moveEdgeSelect} onPointerUp={endEdgeSelect} onPointerCancel={()=>{edgeRef.current=null;dragAnchor.current=null;setDragging(null);}}/><span className="wave-selection-handle is-end" role="slider" aria-label="调整片段终点" aria-valuemin={0} aria-valuemax={Math.round(shownDuration*100)/100} aria-valuenow={Math.round(selection?.end??0)} tabIndex={-1} onPointerDown={event=>beginEdgeSelect(event,'end')} onPointerMove={moveEdgeSelect} onPointerUp={endEdgeSelect} onPointerCancel={()=>{edgeRef.current=null;dragAnchor.current=null;setDragging(null);}}/></div>}<div className="wave-select-layer" title={reversePreview?'反转预览：单击定位（按镜像时间轴换算到原音频对应位置）':selection?'拖动选择波形片段，单击定位；Ctrl+左键在选区内拖拽可拖出临时片段 WAV':'拖动选择波形片段，单击定位'} onPointerDown={beginSelect} onPointerMove={moveSelect} onPointerUp={endSelect} onPointerCancel={()=>{dragAnchor.current=null;clipDrag.current=null;setDragging(null);}}/></>:waveMessage?<p className="wave-message">{waveMessage}{!derived&&!unavailable&&(!needsVisual||reversePreview)&&waveError&&<button onClick={()=>setRetry(v=>v+1)}>重试波形</button>}</p>:<div className="wave-empty-state"><span className="wave-empty-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M3 12h2m3-5v10m4-14v18m4-13v8m4-5v2"/></svg></span><div className="wave-empty-copy"><strong>选择素材查看真实波形</strong><span>只生成波形，不会自动播放</span></div></div>}</div>}
 {!collapsed&&!derived&&!unavailable&&!reversePreview&&selection&&rangeFractions&&<div className="wave-segment-bar" role="group" aria-label="波形片段选区" onContextMenu={openSegmentMenu}><span className="wave-segment-range">片段 {timeLabel(selection.start)} – {timeLabel(selection.end)}</span><span className="wave-segment-length">{(selection.end-selection.start).toFixed(2)} 秒</span><span role="status" className="wave-segment-hint" title={clipTitle}>{message||'Ctrl+左键在选区内拖拽：拖出选区临时片段 WAV，不弹窗；拖入 DAW 后不能回扩到选区外'}</span><button onClick={clearSelection}>清除选择</button></div>}
 <div className="transport"><div className="transport-buttons"><button className="play-button" title={derived?'播放选中素材（切回素材试听）':undefined} disabled={!selected||busy||!native||selected.status!=='ready'||failedHere||!!selected.error} aria-label={same&&snapshot.state==='playing'?'暂停':'播放选中素材'} onClick={playSelected}>{same&&snapshot.state==='playing'?'Ⅱ':'▶'}</button>{derived&&['playing','paused'].includes(snapshot.state)&&<button disabled={busy} onClick={()=>void control(snapshot.state==='playing'?'pause':'resume')}>{snapshot.state==='playing'?'暂停结果':'继续结果'}</button>}<button disabled={!snapshot.id||busy} onClick={()=>void control('stop')}>停止</button><button disabled={busy||!native} className={snapshot.looping?'enabled':''} aria-pressed={snapshot.looping} onClick={()=>void control('loop',snapshot.looping?0:1)}>循环</button><span className="time-readout">{timeLabel(displayPosition)}<small> / {snapshot.duration==null?'未知':timeLabel(snapshot.duration)}</small></span></div>{<label className={`full-seek seek-inline${snapshot.id&&snapshot.duration!=null&&snapshot.duration>0?'':' is-empty'}`} title="拖动后松开定位"><input type="range" aria-label="完整音频定位" min="0" max={snapshot.duration??1} step="0.1" value={fullSeek??snapshot.position??0} onPointerCancel={()=>setFullSeek(null)} onChange={e=>setFullSeek(Number(e.target.value))} disabled={busy||!snapshot.id||snapshot.duration==null||snapshot.duration<=0} onPointerUp={e=>{void control('seek',Number(e.currentTarget.value));setFullSeek(null);}} onKeyUp={e=>{if(['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','PageUp','PageDown','Home','End'].includes(e.key)){void control('seek',Number(e.currentTarget.value));setWaveSeek(null);setFullSeek(null);}}}/></label>}{!collapsed&&<AudioToolbar selected={selected} inlined/>}<label className="volume speed-control" title="拖动后松开：按该倍速生成并试听结果；Ctrl+左击回到 1.00×" onClick={event=>{if(event.ctrlKey||event.metaKey){event.preventDefault();resetSpeed();}}}>变速<input type="range" aria-label="变速倍速" min="0.5" max="2" step="0.05" value={speed} disabled={busy||!native||!selected||selected.status!=='ready'} onChange={e=>setSpeed(Number(e.target.value))} onPointerUp={e=>void commitSpeed(Number(e.currentTarget.value))} onKeyUp={e=>{if(['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','PageUp','PageDown','Home','End'].includes(e.key))void commitSpeed(Number(e.currentTarget.value));}}/><span>{speed.toFixed(2)}×</span></label><label className="volume" title={`试听音量（默认 ${defaultVolume}%；Ctrl+左击回到默认）`} onClick={event=>{if(event.ctrlKey||event.metaKey){event.preventDefault();resetVolume();}}}><svg className="vol-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M4 9.5h3l4-3v11l-4-3H4z"/><path d="M15 9.6a3.6 3.6 0 0 1 0 4.8"/><path d="M17.6 7a7.2 7.2 0 0 1 0 10"/></svg><input type="range" aria-label="试听音量" min="0" max="100" value={volume} disabled={busy||!native} onChange={e=>setVolumeDraft(Number(e.target.value))} onPointerCancel={()=>setVolumeDraft(null)} onPointerUp={e=>commitVolume(Number(e.currentTarget.value))} onKeyUp={e=>{if(['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','PageUp','PageDown','Home','End'].includes(e.key))commitVolume(Number(e.currentTarget.value));}}/><span>{volume}%</span></label></div>
  {!collapsed&&speedArmed&&<div className="speed-result-bar" role="group" aria-label="变速处理结果"><strong>{speedArmed.speed.toFixed(2)}× 变速结果</strong><span>已激活：按住右侧按钮拖到 DAW，或直接拖出列表中的该素材</span><ProcessedDragHandle jobId={speedArmed.jobId!} index={0} label="变速" disabled={busy} onNote={text=>setSpeedNote(text)} onError={text=>setError(text)}/><button type="button" className="speed-result-close" aria-label="取消变速结果激活" title="取消变速结果激活，拖出恢复为原文件" onClick={()=>{clearArmedIf(current=>current.op==='speed'&&current.assetId===selected?.id);setSpeedNote('已取消变速结果激活；拖出恢复为原文件。');}}>×</button></div>}
  {!collapsed&&!derived&&!unavailable&&<div className="player-footnote" role="status">{speedNote?speedNote:needsVisual&&shownVisual?(waveMode==='rms'?'全长分桶RMS，跨声道均方后开方。':`频谱概览：${shownVisual.window_count}个真实时间窗 × ${shownVisual.frequencies.length}个对数频带 · FFT ${shownVisual.fft_size} · Hann窗 · -100～0 dBFS；短窗抽样非逐帧编辑。`):selected?(fullWave?.status==='running'?<>完整波形分析中 · {fullWave.progress===null?timeLabel(fullWave.analyzed_seconds):`${Math.round(fullWave.progress*100)}%`} <button onClick={()=>{fullAbort.current?.abort();setFullWave(old=>old?{...old,status:'cancelled'}:old);}}>取消完整分析</button></>:fullError?<>{fullError} <button onClick={()=>setRetry(value=>value+1)}>重试完整波形</button></>:fullWave?.status==='cancelled'?<button onClick={()=>setRetry(value=>value+1)}>重新分析完整波形</button>:fullJob?'\u00A0':'正在准备完整波形…'):'\u00A0'}</div>}
 {(error||snapshot.error)&&<p className="player-error" role="alert">{error||snapshot.error}</p>}
 {segmentMenu&&selection&&<ContextMenu x={segmentMenu.x} y={segmentMenu.y} title={`选区 ${timeLabel(selection.start)} – ${timeLabel(selection.end)}`} onClose={()=>setSegmentMenu(null)} items={[{label:'试听当前选区',icon:'▶',disabled:busy,run:()=>void auditionSegment()},{label:'导出当前选区 WAV…',icon:'⇩',disabled:busy||!native||!selected,run:()=>void exportSegment()},{label:'清除选择',icon:'×',separator:true,run:clearSelection}]}/>}
 </section>;
}
