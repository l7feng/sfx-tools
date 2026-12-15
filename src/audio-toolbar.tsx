import React,{useEffect,useRef,useState,useSyncExternalStore} from 'react';
import {invoke,isTauri} from '@tauri-apps/api/core';
import type {CatalogAsset} from './catalog-client';
import {displayPath,formatBytes} from './catalog-client';
import './audio-toolbar.css';
import {LayerTools} from './layer-tools';
import {ProcessedDragHandle} from './processed-drag';
import {armedLabels,clampOutputIndex,clearArmedIf,getArmed,setArmed,subscribeArmed} from './audio-armed';
type Operation='reverse'|'mono_merge'|'mono_split'|'distance'|'effect'|'speed';
type Options={speed:number;distance:number;effect:string;amount:number;cutoff:number;delayMs:number;wet:number};
type Output={name:string;path:string;channels:number;rate:number;duration:number;bytes:number};
type ToolJob={job_id:string|null;status:string;progress:number;operation:string;asset_id:string|null;outputs:Output[];peak:number;clipped_samples:number;error:string|null};
export type PanelOperation='distance'|'effect'|'speed';
type QuickOperation='reverse'|'mono_split';
type SidePanel=PanelOperation|'layer';
export const DEFAULT_TOOL_OPTIONS:Options={speed:1,distance:10,effect:'gain',amount:1,cutoff:4000,delayMs:200,wet:.25};
const labels:Record<Operation,string>={reverse:'反转',mono_merge:'单声道合并',mono_split:'单声道分离',distance:'距离',effect:'效果器',speed:'变速'};
const states:Record<string,string>={idle:'尚未处理',preparing:'正在准备',queued:'等待中',running:'正在处理',cancelling:'正在取消',cancelled:'已取消',completed:'处理完成',failed:'处理失败'};
const active=(job:ToolJob|null)=>!!job&&['preparing','queued','running','cancelling'].includes(job.status);
const percentOf=(job:ToolJob)=>Number.isFinite(job.progress)?Math.round(Math.max(0,Math.min(1,job.progress))*100):0;
/** 参数条图标：细线风格，配合「图标+文字」的按钮，替代原来的纯文字按钮。 */
function OpGlyph({op}:{op:Operation|'layer'}){
 const paths:Record<string,React.ReactNode>={
  reverse:<><path d="M4 9h14l-3.2-3.2"/><path d="M20 15H6l3.2 3.2"/></>,
  mono_merge:<><circle cx="8.5" cy="12" r="2.4"/><path d="M12.5 8.6a5 5 0 0 1 0 6.8"/></>,
  mono_split:<><circle cx="8.5" cy="12" r="2.4"/><path d="M12.5 8.6a5 5 0 0 1 0 6.8"/></>,
  distance:<><path d="M5 12h.01"/><path d="M9.2 8.8a5 5 0 0 1 0 6.4"/><path d="M13.2 6a9 9 0 0 1 0 12"/></>,
  effect:<><path d="M4 8h16"/><path d="M4 16h16"/><circle cx="9.5" cy="8" r="2"/><circle cx="15" cy="16" r="2"/></>,
  speed:<><path d="M4.5 17a8.5 8.5 0 1 1 15 0"/><path d="M12 12.5l4.2-3"/></>,
  layer:<><rect x="4" y="8" width="11" height="11" rx="2"/><path d="M8 4.5h8.5A3.5 3.5 0 0 1 20 8v8.5"/></>,
 };
 return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[op]}</svg>;
}
export function AudioToolbar({selected,inlined}:{selected:CatalogAsset|null;inlined?:boolean}){
 const native=isTauri(),[panel,setPanel]=useState<SidePanel|null>(null),[quick,setQuick]=useState<{op:QuickOperation;id:string;assetId?:string|null}|null>(null),[operation,setOperation]=useState<PanelOperation>('effect'),[options,setOptions]=useState<Options>({...DEFAULT_TOOL_OPTIONS}),[job,setJob]=useState<ToolJob|null>(null),[known,setKnown]=useState(false),[busy,setBusy]=useState(false),[audition,setAudition]=useState('idle'),[error,setError]=useState(''),[message,setMessage]=useState(''),[index,setIndex]=useState(0),[submitted,setSubmitted]=useState<{id:string;key:string}|null>(null);
 const lock=useRef(false),revision=useRef(0),alive=useRef(true);
 const armed=useSyncExternalStore(subscribeArmed,getArmed,getArmed),armedOp=armed&&armed.assetId===selected?.id?armed.op:null;
 const canSelect=!!selected&&selected.status==='ready',resultId=job?.job_id??'',quickId=quick?.id??'';
 const key=JSON.stringify([selected?.id,operation,options]),ready=!!job&&job.status==='completed'&&!!submitted&&submitted.id===job.job_id&&submitted.key===key&&job.asset_id===selected?.id;
 const running=active(job),locked=running||busy||!known,quickJob=quick&&job?.job_id===quick.id?job:null;
 const quickOutputCount=quickJob?.outputs.length??0,quickIndex=clampOutputIndex(index,quickOutputCount),panelIndex=clampOutputIndex(index,job?.outputs.length??0);
 useEffect(()=>{alive.current=true;return()=>{alive.current=false;revision.current++;};},[]);
 useEffect(()=>{if(!native||(!panel&&!quick))return;let stopped=false,timer:number;const poll=async()=>{const version=revision.current;try{if(!lock.current){const [next,audio]=await Promise.all([invoke<ToolJob>('audio_tools_status'),invoke<{id:string|null;state:string}>('player_status')]);if(!stopped&&version===revision.current){setJob(next);setKnown(true);setAudition(next.job_id&&audio.id?.startsWith(`tool:${next.job_id}:`)?audio.state:'idle');if(quick){if(next.job_id&&next.job_id!==quick.id)setQuick(null);else if(next.job_id===quick.id&&['failed','cancelled'].includes(next.status))clearArmedIf(current=>current.jobId===quick.id);}}}}catch(e){if(!stopped)setError(String(e));}finally{if(!stopped)timer=window.setTimeout(poll,600);}};void poll();return()=>{stopped=true;clearTimeout(timer);};},[native,panel,quick]);
 /** 距离/效果器处理完成且参数未变时自动激活为「处理结果」；参数改动或切走标签时清掉旧的激活结果。 */
 useEffect(()=>{
  if(!selected)return;
  if(ready&&resultId&&job?.operation===operation&&(operation==='distance'||operation==='effect')){setArmed({op:operation,jobId:resultId,assetId:selected.id,outputIndex:panelIndex,speed:1});return;}
  clearArmedIf(current=>current.assetId===selected.id&&(current.op==='distance'||current.op==='effect')&&!(ready&&resultId&&current.jobId===resultId));
 },[selected?.id,ready,resultId,operation,panelIndex,job?.operation]);
 async function run(work:()=>Promise<void>){if(lock.current)return;lock.current=true;revision.current++;setBusy(true);setError('');setMessage('');try{await work();}catch(e){if(alive.current)setError(String(e));}finally{revision.current++;lock.current=false;if(alive.current)setBusy(false);}}
 const chooseIndex=(next:number)=>{setIndex(next);const current=getArmed();if(!selected||!current||current.assetId!==selected.id||!current.jobId)return;if(current.jobId===quickId||current.jobId===resultId)setArmed({...current,outputIndex:next});};
 const quickStart=(next:QuickOperation)=>{if(!native||!canSelect||busy||running)return;
  setPanel(null);void run(async()=>{if(!selected)return;const id=await invoke<string>('audio_tools_start',{id:selected.id,operation:next,options:{...DEFAULT_TOOL_OPTIONS}});if(alive.current)setQuick({op:next,id,assetId:selected.id});if(alive.current)setArmed({op:next,jobId:id,assetId:selected.id,outputIndex:0,speed:1});const value=await invoke<ToolJob>('audio_tools_status');if(alive.current){setJob(value);setKnown(true);setIndex(0);setSubmitted(null);}});};
 /** 点按钮只做「激活 / 取消激活」：激活即按默认参数生成一份处理文件，结果可直接拖到 DAW，也可拖出列表行。 */
 const arm=(next:'reverse'|'mono_split')=>{
  if(!native||!canSelect||busy||running)return;
  const current=getArmed();
  if(current&&current.op===next&&current.assetId===selected?.id){setArmed(null);setQuick(null);setMessage(`已取消${armedLabels[next]}激活；拖出恢复为原文件。`);return;}
  quickStart(next);
 };
 const togglePanel=(next:SidePanel)=>{
  if(next!=='layer'&&(!native||!canSelect))return;
  if(next!=='layer'&&next!==operation)clearArmedIf(current=>current.assetId===selected?.id&&(current.op==='distance'||current.op==='effect')&&current.op!==next);
  setPanel(old=>old===next?null:next);if(next!=='layer')setOperation(next);setError('');setMessage('');
 };
 const change=(patch:Partial<Options>)=>{setOptions(old=>({...old,...patch}));setMessage('');};
 const start=()=>void run(async()=>{if(!selected)return;const requestKey=key;clearArmedIf(current=>current.assetId===selected.id&&(current.op==='distance'||current.op==='effect'));const id=await invoke<string>('audio_tools_start',{id:selected.id,operation,options});const next=await invoke<ToolJob>('audio_tools_status');if(alive.current){setSubmitted({id,key:requestKey});setJob(next);setKnown(true);setIndex(0);setMessage('已生成独立处理任务；不会改写源文件，完成后可直接拖到 DAW。');}});
 const previewJob=(id:string,at:number)=>void run(async()=>{const audio=await invoke<{state:string}>('audio_tools_preview',{jobId:id,index:at});if(alive.current){setAudition(audio.state);setMessage('正在试听处理结果，底部播放器可暂停、停止或定位。');}});
 const closeQuick=()=>{const current=getArmed();if(current&&quick&&current.jobId===quick.id)setArmed(null);setQuick(null);};
 const quickText=!quick?'':!quickJob?'正在提交…':active(quickJob)?`${states[quickJob.status]??quickJob.status} ${percentOf(quickJob)}%`:quickJob.status==='completed'?'结果就绪，可直接拖到 DAW':quickJob.status==='failed'?(quickJob.error||states.failed):states[quickJob.status]??quickJob.status;
 return <div className={`audio-toolbar-shell${inlined?' is-inlined':''}`}><nav className={`audio-toolbar${inlined?' is-inlined':''}`} aria-label="底部音频工具"><button disabled={!native||!canSelect||running||busy} className={armedOp==='reverse'?'is-armed':''} aria-pressed={armedOp==='reverse'} title="点一下激活：按默认参数生成反转文件，波形立即按反转时间轴显示；结果就绪后可直接拖到 DAW（或拖出列表行），不弹导出窗口。再点一次取消。" onClick={()=>arm('reverse')}><OpGlyph op="reverse"/><span>反转</span></button><button disabled={!native||!canSelect||running||busy} className={armedOp==='mono_split'?'is-armed':''} aria-pressed={armedOp==='mono_split'} title="点一下激活：按默认参数生成单声道分离文件；结果就绪后可在结果条切换左/右声道并直接拖到 DAW（或拖出列表行），不弹导出窗口。再点一次取消。" onClick={()=>arm('mono_split')}><OpGlyph op="mono_split"/><span>单声道分离</span></button><button disabled={!native||!canSelect||busy} aria-expanded={panel==='distance'} onClick={()=>togglePanel('distance')}><OpGlyph op="distance"/><span>距离</span></button><button disabled={!native||!canSelect||busy} aria-expanded={panel==='effect'} onClick={()=>togglePanel('effect')}><OpGlyph op="effect"/><span>效果器</span></button><button aria-expanded={panel==='layer'} onClick={()=>togglePanel('layer')}><OpGlyph op="layer"/><span>叠层</span></button></nav>
 {quick&&<div className="audio-quick-result" aria-label={`${labels[quick.op]}处理结果`}><strong>{labels[quick.op]}</strong>{quickJob&&active(quickJob)&&<progress max="1" value={Math.max(0,Math.min(1,quickJob.progress))} aria-label={`${labels[quick.op]}进度`}/>}<span role="status">{quickText}</span>{quickJob?.status==='completed'&&quickOutputCount>1&&<label className="audio-quick-channel">声道<select value={quickIndex} disabled={busy} onChange={event=>chooseIndex(Number(event.target.value))}>{quickJob.outputs.map((item,i)=><option key={item.path} value={i}>{item.name}</option>)}</select></label>}{quickJob?.status==='completed'&&<button disabled={busy} onClick={()=>previewJob(quickId,quickIndex)}>试听{quickOutputCount>1?` ${quickJob.outputs[quickIndex]?.name??''}`:''}</button>}{quickJob?.status==='completed'&&<ProcessedDragHandle jobId={quickId} index={quickIndex} label={labels[quick.op]} disabled={busy} onNote={text=>setMessage(text)} onError={text=>setError(text)}/>}{message&&<span className="audio-quick-note" title={message}>{message}</span>}{error&&!panel&&<span className="asset-error">{error}</span>}<button aria-label="关闭处理结果" onClick={closeQuick}>×</button></div>}
 {panel&&<aside className="audio-tool-dialog audio-side-panel" aria-label="音频处理侧栏"><header><div className="audio-side-tabs" role="tablist" aria-label="音频处理侧栏标签"><button role="tab" aria-selected={panel==='distance'} disabled={!native||!canSelect} onClick={()=>togglePanel('distance')}>距离</button><button role="tab" aria-selected={panel==='effect'} disabled={!native||!canSelect} onClick={()=>togglePanel('effect')}>效果器</button><button role="tab" aria-selected={panel==='layer'} onClick={()=>togglePanel('layer')}>叠层</button></div><button aria-label="收起音频处理侧栏" onClick={()=>setPanel(null)}>×</button></header>
 <div className="audio-side-body">{panel==='layer'?<LayerTools/>:<><p className="audio-side-target" title={selected?.path}>{selected?selected.name:'先选择一个可用素材'}</p><div className="audio-tool-options">
 {panel==='distance'&&<><label>距离感 <strong>{options.distance} m</strong><input type="range" min="0" max="50" step="1" value={options.distance} disabled={locked} onChange={event=>change({distance:Number(event.target.value)})}/></label><p>通过电平衰减和低通模拟远近感，不代表精确声场测量。</p></>}
 {panel==='effect'&&<><label>内置效果<select value={options.effect} disabled={locked} onChange={event=>change({effect:event.target.value})}><option value="gain">增益</option><option value="lowpass">低通</option><option value="highpass">高通</option><option value="echo">回声</option></select></label>{options.effect==='gain'?<label>增益 <strong>{Math.round(options.amount*100)}%</strong><input type="range" min="0" max="2" step="0.05" disabled={locked} value={options.amount} onChange={event=>change({amount:Number(event.target.value)})}/></label>:options.effect==='echo'?<><label>延迟（毫秒）<input type="number" min="10" max="1000" step="10" disabled={locked} value={options.delayMs} onChange={event=>change({delayMs:Number(event.target.value)})}/></label><label>回声比例 <strong>{Math.round(options.wet*100)}%</strong><input type="range" min="0" max="1" step="0.05" disabled={locked} value={options.wet} onChange={event=>change({wet:Number(event.target.value)})}/></label></>:<label>截止频率（Hz）<input type="number" min="20" max="20000" disabled={locked} value={options.cutoff} onChange={event=>change({cutoff:Number(event.target.value)})}/></label>}<p>当前为内置效果，不加载外部插件。回声会保留一次延迟尾音。</p></>}
 </div><section className="audio-tool-result"><div className="audio-tool-actions"><button className="primary" disabled={!native||locked||!canSelect} onClick={start}>{running&&['distance','effect'].includes(job?.operation??'')?'处理进行中…':'生成处理结果'}</button><button disabled={!running||busy} onClick={()=>void run(async()=>{await invoke('audio_tools_cancel');setJob(await invoke<ToolJob>('audio_tools_status'));})}>取消任务</button></div>
 {job&&job.status!=='idle'&&['distance','effect'].includes(job.operation)&&<><progress max="1" value={Number.isFinite(job.progress)?Math.min(1,Math.max(0,job.progress)):0}/><p role="status">{states[job.status]??job.status}{running?` · ${percentOf(job)}%`:''}{job.asset_id&&job.asset_id!==selected?.id?' · 先前素材的任务':''}</p>{job.status==='completed'&&!ready&&<p>当前参数与已有结果不同，或结果不是本次设置，请重新生成。</p>}{ready&&<><p>峰值 {Number.isFinite(job.peak)?job.peak.toFixed(3):'未知'} · 截幅采样 {job.clipped_samples.toLocaleString()}{job.clipped_samples>0?'，请降低源电平或效果增益。':''}</p><label>结果声道<select value={panelIndex} disabled={busy} onChange={event=>chooseIndex(Number(event.target.value))}>{job.outputs.map((item,i)=><option key={item.path} value={i}>{item.name} · {item.channels}声道 · {item.rate} Hz · {item.duration.toFixed(2)}秒</option>)}</select></label><p className="tool-output-path">{displayPath(job.outputs[panelIndex]?.path??'')} · {formatBytes(job.outputs.reduce((sum,item)=>sum+item.bytes,0))}</p></>}{job.error&&<p className="asset-error" role="alert">{job.error}</p>}</>}
 {ready&&resultId&&<div className="audio-tool-actions"><button disabled={busy} onClick={()=>previewJob(resultId,panelIndex)}>试听结果</button><button disabled={!['playing','paused'].includes(audition)||busy} onClick={()=>void run(async()=>{const audio=await invoke<{state:string}>('player_control',{action:audition==='playing'?'pause':'resume',value:null});setAudition(audio.state);})}>{audition==='paused'?'继续试听':'暂停试听'}</button><button disabled={!['playing','paused'].includes(audition)||busy} onClick={()=>void run(async()=>{await invoke('player_control',{action:'stop',value:null});setAudition('stopped');})}>停止试听</button><ProcessedDragHandle jobId={resultId} index={panelIndex} label={labels[operation]} disabled={busy} onNote={text=>setMessage(text)} onError={text=>setError(text)}/></div>}
 {error&&<p className="asset-error" role="alert">{error}</p>}{message&&<p role="status">{message}</p>}</section><p className="audio-side-hint">只处理所选素材，原素材限单/双声道、十分钟；慢速可能延长结果时长，输出为独立 PCM16 WAV。生成后可试听，或按住「拖到 DAW」/拖出列表行直接拖出处理结果，不弹导出窗口，不会自动播放。</p></>}</div></aside>}
 </div>;
}
