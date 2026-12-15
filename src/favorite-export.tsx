import React,{useEffect,useRef,useState} from 'react';
import {invoke} from '@tauri-apps/api/core';
import type {NoticeKind} from './notices';
import {
  favoriteExportDetail,favoriteExportHeadline,favoriteExportSummary,favoriteExportTone,favoriteScopeLabel,folderLabel,
  type FavoriteExportResult,type FavoriteExportStatus,
} from './favorite-export-client';

/** 收藏页顶部的「导出到文件夹 / 更新导出」条。
 *  导出范围是当前收藏范围（全部收藏 / 未分组 / 某分组）下的全部素材，与分页、临时搜索、格式筛选无关；
 *  后端按范围记住目标文件夹与导出清单，这里只负责触发目录选择、调用命令并回显结果。 */
export function FavoriteExportBar({native,library,group,ungrouped,busy,run,onStatus,onNotice}:{
  native:boolean;
  library:'sound'|'music';
  group:string|null;
  ungrouped:boolean;
  busy:boolean;
  run:(work:()=>Promise<void>)=>Promise<void>;
  onStatus:(text:string)=>void;
  onNotice:(kind:NoticeKind,title:string,detail?:string)=>void;
}){
  const [status,setStatus]=useState<FavoriteExportStatus|null>(null);
  const [statusError,setStatusError]=useState('');
  const [last,setLast]=useState<FavoriteExportResult|null>(null);
  const alive=useRef(true);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
  useEffect(()=>{
    setLast(null);setStatusError('');setStatus(null);
    if(!native)return;
    let cancelled=false;
    void invoke<FavoriteExportStatus>('favorite_export_status',{library,favoriteGroup:group,favoriteUngrouped:ungrouped}).then(value=>{
      if(!cancelled&&alive.current)setStatus(value);
    }).catch(error=>{
      if(!cancelled&&alive.current)setStatusError(String(error));
    });
    return()=>{cancelled=true;};
  },[native,library,group,ungrouped]);
  if(!native)return null;
  const scopeLabel=favoriteScopeLabel(group,ungrouped);
  const total=status?.scope_total??0;
  const memory=status?.target_dir??null;
  const pending=!status&&!statusError;
  const hint=`导出范围：${scopeLabel}的全部素材（不分页、不受临时搜索/格式/时长筛选影响）。只增不删：不会删除目标文件夹里已有的文件；增量更新只写入新增或变化的素材；同名位置已有其他文件或副本被改动时不覆盖，自动另存为「名称 (2)」。`;
  const runExport=async(folder:string|null)=>{
    const result=await invoke<FavoriteExportResult>('favorite_export_run',{library,favoriteGroup:group,favoriteUngrouped:ungrouped,folder});
    if(!alive.current)return;
    setStatus({scope_key:result.scope_key,target_dir:result.target_dir,scope_total:result.total,exported_count:result.exported_count});
    setLast(result);setStatusError('');
    onStatus(`收藏导出：${favoriteExportSummary(result)} · ${folderLabel(result.target_dir)}`);
    onNotice(favoriteExportTone(result),favoriteExportHeadline(result),favoriteExportDetail(result));
  };
  const pickAndExport=()=>run(async()=>{
    const folder=await invoke<string|null>('catalog_pick_folder',{initial:memory});
    if(!folder)return;
    await runExport(folder);
  });
  const updateExport=()=>run(async()=>{await runExport(null);});
  const note=statusError?`读取导出记录失败：${statusError}`:pending?'正在读取导出记录…':last?`本次：${favoriteExportSummary(last)}`:memory?`已记录 ${status?.exported_count??0} 项导出`:'首次使用：先选择目标文件夹，之后可一键增量更新';
  return <div className="favorite-export-bar" role="group" aria-label="收藏导出到文件夹" title={hint}>
    <button type="button" className="favorite-export-primary" disabled={!native||busy||pending||!!statusError||total===0} onClick={()=>memory?updateExport():pickAndExport()} title={memory?'按导出清单做增量更新：只写入新增/变化的素材，不删除任何文件':'选择目标文件夹并把当前收藏范围导出过去'}>{memory?'更新导出':'导出到文件夹…'}</button>
    {memory&&<button type="button" disabled={!native||busy||total===0} onClick={pickAndExport} title="选择新的目标文件夹并按当前收藏范围导出；旧文件夹里的文件保留不动">更换文件夹…</button>}
    <span className="favorite-export-target" title={memory??undefined}>{memory?`目标：${folderLabel(memory)}（${total} 项）`:`范围：${scopeLabel}（${total} 项）`}</span>
    <span className={`favorite-export-note${statusError?' is-error':''}`} role="status">{note}</span>
  </div>;
}
