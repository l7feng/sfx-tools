import React,{useState} from 'react';
import {invoke,isTauri} from '@tauri-apps/api/core';
import {beginDragOut,endDragOut} from './drag-out';
let dragLock=false;
/** 统一「处理结果」拖出通道（2026-12-15）：按住按钮即调用 catalog_drag_processed，
 *  由后端核验任务输出（存在、在 clips 缓存根内、身份与源文件一致）后交给 OLE 拖到 DAW。
 *  不弹导出窗口，不改写原素材；松开/取消后恢复界面。 */
export function ProcessedDragHandle({jobId,index,label,disabled,className='',onNote,onError}:{jobId:string;index:number;label:string;disabled?:boolean;className?:string;onNote?:(message:string)=>void;onError?:(message:string)=>void}){
 const [dragging,setDragging]=useState(false);
 const begin=(event:React.PointerEvent<HTMLButtonElement>)=>{
  if(event.button!==0||disabled||dragLock||!isTauri())return;
  event.preventDefault();event.stopPropagation();
  dragLock=true;setDragging(true);onError?.('');
  beginDragOut();document.body.classList.add('is-drag-out');
  void invoke<string>('catalog_drag_processed',{jobId,index}).then(message=>{onNote?.(`${label}结果已拖出 · ${message}`);}).catch(error=>{onError?.(`${label}结果无法拖出：${String(error)}`);}).finally(()=>{document.body.classList.remove('is-drag-out');endDragOut();dragLock=false;setDragging(false);});
 };
 return <button type="button" className={`audio-drag-handle${dragging?' is-dragging':''}${className?' '+className:''}`} disabled={disabled} draggable={false} aria-label={`拖出${label}结果到 DAW`} onDragStart={event=>event.preventDefault()} onPointerDown={begin} title={`按住并拖到 DAW：直接拖出${label}结果 WAV，不弹导出窗口；原素材不改写`}><svg viewBox="0 0 10 16" width="9" height="14" fill="currentColor" aria-hidden="true"><circle cx="3" cy="3" r="1.3"/><circle cx="7" cy="3" r="1.3"/><circle cx="3" cy="8" r="1.3"/><circle cx="7" cy="8" r="1.3"/><circle cx="3" cy="13" r="1.3"/><circle cx="7" cy="13" r="1.3"/></svg><span>拖到 DAW</span></button>;
}
