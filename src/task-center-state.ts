import type {ImportJob} from './catalog-client';

/** 进行中的任务状态（与后端一致）。 */
export const ACTIVE_JOB_STATUS=['running','queued','cancelling'];
/** 需要人处理的状态：只有失败与中断。
 *  completed_with_errors 表示「扫描已正常结束，但导入时有个别文件未通过」——属于历史已结束任务，
 *  不进入状态栏胶囊，不弹错误通知，只在任务抽屉里作为已结束行保留，可点「继续扫描」重试。 */
export const ATTENTION_JOB_STATUS=['failed','interrupted'];
/** 「清空已结束」写入 localStorage 的键：跨重启记住哪些已结束任务被收起。 */
export const TASK_HIDDEN_STORAGE_KEY='sound-workbench-task-hidden-v1';
const HIDDEN_LIMIT=500;

export function isActiveJob(status:string){return ACTIVE_JOB_STATUS.includes(status);}
export function isAttentionJob(status:string){return ATTENTION_JOB_STATUS.includes(status);}

/** 任务行状态说明：completed_with_errors 明确写成「已结束 · 有文件未导入」，不再与失败混在一起。 */
export function jobKindLabel(status:string){
 switch(status){
  case 'running':return '扫描中';
  case 'queued':return '等待中';
  case 'cancelling':return '正在取消';
  case 'completed':return '完成';
  case 'completed_with_errors':return '已结束 · 有文件未导入';
  case 'cancelled':return '已取消';
  case 'interrupted':return '重启中断';
  case 'failed':return '失败';
  default:return status;
 }
}

export type JobSummary={active:ImportJob[];attention:ImportJob[];finishedWithErrors:ImportJob[]};

/** 过滤掉被收起的任务后，把可见任务分成：进行中 / 待处理（失败或中断）/ 历史完成但有未导入文件。 */
export function summarizeJobs(jobs:ImportJob[],hidden:Set<string>|Iterable<string>):JobSummary{
 const hide=hidden instanceof Set?hidden:new Set(hidden);
 const visible=jobs.filter(job=>!hide.has(job.id));
 return {
  active:visible.filter(job=>isActiveJob(job.status)),
  attention:visible.filter(job=>isAttentionJob(job.status)),
  finishedWithErrors:visible.filter(job=>job.status==='completed_with_errors'),
 };
}

export type ChipState={active:number;attention:number;percent:number;label:string;tone:''|' is-warn'|' is-failed'};

/** 状态栏任务胶囊：只统计进行中与失败/中断；
 *  历史 completed_with_errors 不再让胶囊永久显示「N 失败」，没有进行中/待处理时直接隐藏（返回 null）。 */
export function chipState(jobs:ImportJob[],hidden:Set<string>|Iterable<string>):ChipState|null{
 const {active,attention}=summarizeJobs(jobs,hidden);
 if(!active.length&&!attention.length)return null;
 const total=active.reduce((sum,job)=>sum+job.discovered,0);
 const done=active.reduce((sum,job)=>sum+job.processed,0);
 const percent=total?Math.min(100,Math.round(done/total*100)):0;
 const label=active.length
  ?(attention.length?`任务 ${active.length} · ${percent}% · ${attention.length} 项待处理`:`任务 ${active.length} · ${percent}%`)
  :`任务 ${attention.length} · 失败或中断`;
 const tone=active.length?(attention.length?' is-warn':''):' is-failed';
 return {active:active.length,attention:attention.length,percent,label,tone};
}

/** 解析持久化的隐藏任务 ID 列表；损坏或旧格式一律当空列表，不阻断界面。 */
export function parseHiddenJobs(raw:string|null|undefined):string[]{
 if(!raw)return [];
 try{
  const value=JSON.parse(raw);
  if(!Array.isArray(value))return [];
  const ids=[...new Set(value.filter((item):item is string=>typeof item==='string'&&item.length>0&&item.length<=128))];
  return ids.slice(0,HIDDEN_LIMIT);
 }catch{return [];}
}

type StorageLike={getItem(key:string):string|null;setItem(key:string,value:string):void};

export function loadHiddenJobs(storage:Pick<StorageLike,'getItem'>|null|undefined):string[]{
 try{return parseHiddenJobs(storage?.getItem(TASK_HIDDEN_STORAGE_KEY));}catch{return [];}
}

/** 写回 localStorage；存储不可用（隐私模式、配额满）时静默失败，本次会话内仍生效。 */
export function saveHiddenJobs(storage:Pick<StorageLike,'setItem'>|null|undefined,ids:string[]){
 try{storage?.setItem(TASK_HIDDEN_STORAGE_KEY,JSON.stringify(ids.slice(0,HIDDEN_LIMIT)));}catch{/* 忽略存储错误 */}
}

/** 「清空已结束」：把当前所有已结束任务（含历史「有文件未导入」）并入隐藏列表，保持去重与上限。 */
export function hideFinishedJobs(hidden:string[],jobs:ImportJob[]):string[]{
 const finished=jobs.filter(job=>!isActiveJob(job.status)).map(job=>job.id);
 if(!finished.length)return hidden;
 const set=new Set(finished);
 const rest=hidden.filter(id=>!set.has(id));
 return [...finished,...rest].slice(0,HIDDEN_LIMIT);
}

/** 任务重新活跃（「继续扫描」复用同一 ID）时必须重新显示：从隐藏列表里剔除所有进行中的 ID。
 *  列表里暂时不存在的旧 ID 保留（catalog_jobs 只返回最近 50 条，旧记录被挤出后不丢隐藏状态）。 */
export function pruneHiddenJobs(hidden:string[],jobs:ImportJob[]):string[]{
 if(!hidden.length)return hidden;
 const active=new Set(jobs.filter(job=>isActiveJob(job.status)).map(job=>job.id));
 const next=hidden.filter(id=>!active.has(id));
 return next.length===hidden.length?hidden:next;
}
