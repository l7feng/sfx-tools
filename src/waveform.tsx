import React,{useEffect,useMemo,useRef,useState} from 'react';
import {invoke,isTauri} from '@tauri-apps/api/core';
import type {CatalogAsset} from './catalog-client';
import {envelopePath,fractionAt,getWaveform,waveformKey,waveformPosition} from './waveform-data';
import type {WaveformData} from './waveform-data';

/** `lanes` 传入两条声道包络时按上下轨渲染（立体声）；否则用 `peaks` 单轨渲染。 */
export function Envelope({peaks,lanes,progress=0,cursor=null,className=''}:{peaks:number[];lanes?:number[][]|null;progress?:number;cursor?:number|null;className?:string}){
 const stereo=lanes&&lanes.length===2&&lanes[0].length>0&&lanes[1].length>0?lanes:null;
 const paths=useMemo(()=>stereo?stereo.map((row,index)=>envelopePath(row,2,index)):[envelopePath(peaks)],[stereo,peaks]);
 const bound=(value:number)=>Math.max(0,Math.min(1,Number.isFinite(value)?value:0))*1000;
 return <svg className={`wave-envelope ${className}${stereo?' is-stereo':''}`} viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
  {stereo&&<line className="wave-envelope-divider" x1="0" x2="1000" y1="50" y2="50" stroke="currentColor" vectorEffect="non-scaling-stroke"/>}
  {paths.map((path,index)=><path key={index} className="wave-envelope-shape" d={path} fill="currentColor"/>)}
  {progress>0&&<line className="wave-envelope-progress" x1={bound(progress)} x2={bound(progress)} y1="0" y2="100" stroke="currentColor" vectorEffect="non-scaling-stroke"/>}
  {cursor!==null&&<line className="wave-envelope-cursor" x1={bound(cursor)} x2={bound(cursor)} y1="0" y2="100" stroke="currentColor" vectorEffect="non-scaling-stroke"/>}
 </svg>;
}

/** 两条真峰值包络才算立体声；多声道（5.1 等）与旧缓存一律按单声道路径渲染。 */
export function channelLanes(data:{channel_peaks?:number[][]}|null|undefined){const lanes=data?.channel_peaks;return lanes&&lanes.length===2?lanes:null;}

const label=(seconds:number)=>`${Math.floor(seconds/60)}:${(seconds%60).toFixed(1).padStart(4,'0')}`;
/** 源文件本身不在了：重试没有意义，必须明确告诉人"文件缺失"而不是"波形暂不可用"。 */
export function isMissingSourceError(error:unknown){
 const message=String(error instanceof Error?error.message:error??'');
 return /已失联|素材不可访问|文件不可访问|暂时不可访问|找不到指定|路径不存在|os error (2|3)\b|not found|文件缺失/i.test(message);
}
/** `simple`：整条音频压成 512 峰的单条单色包络（不分声道、峰值更少），列表渲染更快；内容仍是全长。 */
export function MiniWaveform({asset,onChoose,simple=false}:{asset:CatalogAsset;onChoose?:(asset:CatalogAsset)=>void;simple?:boolean}){
 const root=useRef<HTMLDivElement>(null),live=useRef(true),previewBusy=useRef(false),revision=useRef(0);
 const key=waveformKey(asset);
 const [visible,setVisible]=useState(false),[waveState,setWaveState]=useState<{key:string;data:WaveformData}|null>(null),[cursor,setCursor]=useState<number|null>(null),[keyboard,setKeyboard]=useState(0),[error,setError]=useState(''),[busy,setBusy]=useState(false),[retry,setRetry]=useState(0);
 const wave=waveState?.key===key?waveState.data:null;
 useEffect(()=>{live.current=true;return()=>{live.current=false;};},[]);
 useEffect(()=>{revision.current++;setCursor(null);setKeyboard(0);setError('');},[key]);
 useEffect(()=>{
  const element=root.current;if(!element||typeof IntersectionObserver==='undefined')return;
  const observer=new IntersectionObserver(entries=>setVisible(entries.some(e=>e.isIntersecting)),{threshold:0.01});
  observer.observe(element);return()=>observer.disconnect();
 },[]);
 useEffect(()=>{
  if(!visible||!isTauri()||asset.status!=='ready')return;
  const controller=new AbortController();let done=false;
  setError('');
  void getWaveform(asset,0,controller.signal,{simple}).then(data=>{if(!done)setWaveState({key,data});},e=>{if(!done)setError(String(e));});
  return()=>{done=true;controller.abort();};
 },[key,visible,retry,asset.status,simple]);
 const duration=wave?.analyzed_duration??0;
 async function preview(fraction:number){
  if(!wave||!duration||previewBusy.current||!isTauri())return;
  previewBusy.current=true;setBusy(true);setError('');const version=revision.current;
  try{onChoose?.(asset);await invoke('player_preview_toggle_at',{id:asset.id,position:waveformPosition(fraction,duration)});}
  catch(e){if(live.current&&version===revision.current)setError(String(e));}
  finally{previewBusy.current=false;if(live.current)setBusy(false);}
 }
 const position=waveformPosition(cursor??keyboard,duration);
 return <div ref={root} className={`mini-waveform${busy?' is-busy':''}${simple?' is-simple':''}`} role="button" tabIndex={0} aria-label={`${asset.name} 波形试听，方向键定位，Enter 试听或停止`} aria-disabled={!wave||busy} title={error||`鼠标点击试听，再次点击停止 · ${wave?.truncated?'仅前段 · ':''}${label(position)}`}
  onDragStart={e=>{e.preventDefault();e.stopPropagation();}} draggable={false}
  onPointerDown={e=>{e.preventDefault();e.stopPropagation();e.currentTarget.focus({preventScroll:true});}} onPointerUp={e=>e.stopPropagation()} onDoubleClick={e=>e.stopPropagation()}
  onPointerMove={e=>{e.stopPropagation();const rect=e.currentTarget.getBoundingClientRect();setCursor(fractionAt(e.clientX,rect.left,rect.width));}}
  onPointerLeave={()=>setCursor(null)}
  onClick={e=>{e.stopPropagation();if(error&&!wave){if(!isMissingSourceError(error)){setRetry(value=>value+1);setVisible(true);}return;}const rect=e.currentTarget.getBoundingClientRect();const fraction=e.detail===0?keyboard:fractionAt(e.clientX,rect.left,rect.width);setKeyboard(fraction);void preview(fraction);}}
  onFocus={()=>setVisible(true)}
  onKeyDown={e=>{e.stopPropagation();if(['ArrowLeft','ArrowRight','Home','End','Enter',' '].includes(e.key))e.preventDefault();if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key))setCursor(null);if(e.key==='ArrowLeft')setKeyboard(v=>Math.max(0,v-.02));else if(e.key==='ArrowRight')setKeyboard(v=>Math.min(1,v+.02));else if(e.key==='Home')setKeyboard(0);else if(e.key==='End')setKeyboard(1);else if(e.key==='Enter'&&!e.repeat){if(error&&!wave){if(!isMissingSourceError(error))setRetry(v=>v+1);}else void preview(keyboard);}}}>
  {wave?<><Envelope peaks={wave.peaks} lanes={simple?null:channelLanes(wave)} cursor={cursor??keyboard}/><span className="mini-waveform-time">{label(position)}{wave.truncated?' · 前段':''}</span></>:<span className={`mini-waveform-message${error&&isMissingSourceError(error)?' is-missing':''}`}>{error?(isMissingSourceError(error)?'文件缺失':'波形暂不可用 · 点击重试'):asset.status!=='ready'?'素材不可用':visible?'读取峰值…':'波形'}</span>}
 </div>;
}
