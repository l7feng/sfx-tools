import React from 'react';
import type {ImportJob} from './catalog-client';
import {displayPath,resumable} from './catalog-client';
import {chipState,isActiveJob,isAttentionJob,jobKindLabel} from './task-center-state';
import './task-center.css';

type Library='sound'|'music';
const pageName=(library?:Library)=>library==='music'?'音乐库':'音效库';
const folderName=(root:string)=>displayPath(root).split(/[\\/]/).filter(Boolean).at(-1)??'—';

/** 状态栏任务胶囊：只统计进行中与失败/中断（2026-12-15）。
 *  历史 completed_with_errors（已结束但有文件未导入）不再永久显示成「N 失败」；没有进行中/待处理时整个胶囊隐藏。 */
export function TaskChip({jobs,hide,open,onToggle}:{jobs:ImportJob[];hide:Set<string>;open:boolean;onToggle:()=>void}){
 const chip=chipState(jobs,hide);
 if(!chip)return null;
 const {active,attention,percent,label,tone}=chip;
 const title=active>0
  ?(attention>0?`${active} 项任务进行中，另有 ${attention} 项失败或中断待处理，点开查看进度`:'任务进行中，点开查看进度')
  :`${attention} 项任务失败或中断待处理；历史「已结束 · 有文件未导入」不算待处理，可在抽屉里继续扫描`;
 return <button className={`task-chip${tone}`} aria-expanded={open} aria-label="展开任务抽屉" title={title} onClick={onToggle}>
  {active>0&&<span className="task-chip-bar" aria-hidden="true"><i style={{width:`${percent}%`}}/></span>}
  <span>{label}</span>
  <em aria-hidden="true">{open?'⌄':'⌃'}</em>
 </button>;
}

/** 任务抽屉：一行一任务，横向进度 + 计数 + 路径，可取消 / 继续 / 打开目录。
 *  「已结束 · 有文件未导入」保留为已结束行（可继续扫描），不再标成失败色或计入待处理。 */
export function TaskDrawer({jobs,hide,open,busy,onClose,onCancel,onResume,onReveal,onClearDone}:{
 jobs:ImportJob[];hide:Set<string>;open:boolean;busy:boolean;
 onClose:()=>void;onCancel:(id:string)=>void;onResume:(job:ImportJob)=>void;onReveal:(path:string)=>void;onClearDone:()=>void;
}){
 if(!open)return null;
 const rows=jobs.filter(job=>!hide.has(job.id));
 const live=rows.filter(job=>isActiveJob(job.status));
 const attention=rows.filter(job=>isAttentionJob(job.status));
 const done=rows.filter(job=>!isActiveJob(job.status));
 return <section className="task-drawer" aria-label="任务抽屉">
  <div className="task-drawer-head">
   <strong>任务</strong>
   {live.length>0&&<span className="task-pill">{live.length} 进行中</span>}
   {attention.length>0&&<span className="task-pill is-warn">{attention.length} 项待处理</span>}
   {done.length>0&&<span className="task-pill is-dim">{done.length} 已结束</span>}
   <span className="task-sp"/>
   {live.length>1&&<button className="task-act" disabled={busy} onClick={()=>live.forEach(job=>onCancel(job.id))}>全部取消</button>}
   {done.length>0&&<button className="task-act" title="收起所有已结束任务（跨重启记住）；继续扫描时会重新出现" disabled={busy} onClick={onClearDone}>清空已结束</button>}
   <button className="task-act" aria-label="收起任务抽屉" onClick={onClose}>收起 ⌄</button>
  </div>
  <div className="task-drawer-rows">
   {!rows.length&&<p className="task-empty">暂无任务。</p>}
   {rows.map(job=>{
    const running=isActiveJob(job.status);
    const percent=job.discovered?Math.min(100,Math.round(job.processed/job.discovered*100)):0;
    const bad=isAttentionJob(job.status);
    const partial=job.status==='completed_with_errors';
    const bar=job.status==='completed'?' is-done':partial?' is-warn':bad?' is-bad':'';
    const failedText=job.failed?`${partial?' · 未导入 ':' · 失败 '}${job.failed}`:'';
    return <div className="task-row" key={job.id}>
     <div className="task-name">
      <b>导入 · {pageName(job.library)}</b>
      <i>{folderName(job.root)}</i>
     </div>
     <div className="task-path" title={displayPath(job.root)}>{displayPath(job.root)}</div>
     <div className={`task-bar${bar}`} aria-hidden="true"><i style={{width:`${percent}%`}}/></div>
     <div className="task-stat" title={`${jobKindLabel(job.status)} · ${job.processed}/${job.discovered} · 新增 ${job.added}${job.removed?` · 清理 ${job.removed}`:''}${failedText}`}>{jobKindLabel(job.status)} · {job.processed}/{job.discovered} · 新增 {job.added}{job.removed?` · 清理 ${job.removed}`:''}{failedText}</div>
     <div className="task-acts">
      {running&&<button disabled={busy} onClick={()=>onCancel(job.id)}>取消</button>}
      {!running&&resumable(job)&&<button disabled={busy} onClick={()=>onResume(job)}>{partial?'重试未导入':'继续扫描'}</button>}
      <button disabled={busy} onClick={()=>onReveal(job.root)}>打开目录</button>
     </div>
    </div>;
   })}
  </div>
  {rows.some(job=>job.error)&&<p className="task-error" role="alert">{rows.find(job=>job.error)?.error}</p>}
 </section>;
}
