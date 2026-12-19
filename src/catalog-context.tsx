import React,{useEffect,useRef,useState} from 'react';
import {invoke} from '@tauri-apps/api/core';
import {ContextMenu,type MenuItem} from './context-menu';
import {displayPath,formatBytes,parentFolder,type CatalogAsset} from './catalog-client';
import {pruneLayer,refreshLayerAssets,getLayerAssetIds} from './layer-tools';
import {PIN_COLORS,pinColorLabel,type Pin} from './pin-colors';
export type ContextTarget={x:number;y:number;folder?:string;assets?:CatalogAsset[]};
export type LibraryOverview={tags:{name:string;count:number}[];playlists:{id:string;name:string;count:number}[];pins:Pin[];history_count:number;favorite_count:number;favorite_ungrouped:number;favorite_groups:{name:string;count:number}[]};
type Edit={kind:string;target:ContextTarget};
type SourcePreview={token:string;action:string;path:string;destination:string|null;files:number;bytes:number;catalog_items:number;unindexed_files:number;warning:string};
type RemovePreview={token:string;directories:number;assets:number;bytes:number;favorites:number;tags:number;notes:number;playlists:number;history:number;paths:string[]};
const leaf=(path:string)=>displayPath(path).split(/[\\/]/).filter(Boolean).at(-1)??path;
export function CatalogContext({target,library,overview,onClose,onChanged,notify,onLayer,onFavoriteGroup}:{target:ContextTarget|null;library:'sound'|'music';overview:LibraryOverview;onClose:()=>void;onChanged:(clearSelection?:boolean)=>void;notify:(message:string)=>void;onLayer:(assets:CatalogAsset[],scatter:boolean)=>void;onFavoriteGroup:(assets:CatalogAsset[],x:number,y:number)=>void}){
 const [edit,setEdit]=useState<Edit|null>(null),[value,setValue]=useState(''),[playlist,setPlaylist]=useState(''),[preview,setPreview]=useState<SourcePreview|null>(null),[removal,setRemoval]=useState<RemovePreview|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const dialog=useRef<HTMLDialogElement>(null),lock=useRef(false),revision=useRef(0);
 const ids=(t:ContextTarget)=>(t.assets??[]).map(a=>a.id);
 const libraryName=library==='music'?'音乐库':'音效库';
 const sourceArgs=(t:ContextTarget)=>t.folder?{folder:t.folder}:{id:t.assets?.[0]?.id};
 async function run(work:()=>Promise<void>){if(lock.current)return;lock.current=true;setBusy(true);setError('');try{await work();}catch(e){setError(String(e));}finally{lock.current=false;setBusy(false);}}
 useEffect(()=>{const element=dialog.current;if(edit&&!element?.open)element?.showModal();else if(!edit&&element?.open)element.close();},[edit]);
 const close=()=>{if(lock.current)return;revision.current++;setEdit(null);};
 const begin=(kind:string,t:ContextTarget)=>{revision.current++;setError('');setPreview(null);setRemoval(null);setPlaylist('');setValue(kind==='rename'?leaf(t.folder??t.assets?.[0]?.path??''):kind==='tags'&&t.assets?.length===1?t.assets[0].tags.join('，'):'');setEdit({kind,target:t});};
 const exec=(work:()=>Promise<void>)=>{void run(work);};
 /** 2026-12-15：检查某个目录下的素材是否仍可访问；只标记缺失/不可访问/已变化，不删除记录。 */
 const checkFolder=(folder:string)=>exec(async()=>{
  const report=await invoke<{checked:number;available:number;missing:number;unavailable:number;changed:number}>('catalog_check_availability',{folder});
  onChanged();
  const issues=report.missing+report.unavailable+report.changed;
  notify(issues?`检查 ${displayPath(folder)}：共 ${report.checked} 条，${issues} 条需复核（缺失 ${report.missing} · 不可访问 ${report.unavailable} · 变化 ${report.changed}）`:`检查完成：${displayPath(folder)} 共 ${report.checked} 条，全部可用`);
 });
 const prepare=()=>exec(async()=>{if(!edit)return;const version=revision.current;
  if(edit.kind==='remove'){const result=await invoke<RemovePreview>('catalog_remove_preview',edit.target.folder?{folder:edit.target.folder,library}:{ids:ids(edit.target),library});if(version===revision.current)setRemoval(result);}
  else {const result=await invoke<SourcePreview>('source_preview',{action:edit.kind==='delete'?'trash':edit.kind,...sourceArgs(edit.target),value:value.trim()||null,library});if(version===revision.current)setPreview(result);}
 });
 const finish=(clearSelection=false)=>{setEdit(null);onChanged(clearSelection);};
 const confirm=()=>exec(async()=>{
  if(removal){await invoke('player_control',{action:'stop',value:null});const count=await invoke<number>('catalog_remove_commit',{token:removal.token});pruneLayer(edit?.target.folder?{folder:edit.target.folder}:{ids:edit?ids(edit.target):[]});notify(`已从${libraryName}移除 ${count} 条素材记录；磁盘文件保留`);finish(true);return;}
  if(preview){await invoke('player_control',{action:'stop',value:null});const result=await invoke<{message:string;path:string|null}>('source_commit',{token:preview.token});let message=result.message;if(preview.action==='trash'){if(edit?.target.folder)pruneLayer({folder:preview.path});else pruneLayer({ids:edit?ids(edit.target):[]});}else {const layerIds=getLayerAssetIds();if(layerIds.length)try{for(let offset=0;offset<layerIds.length;offset+=100)refreshLayerAssets(await invoke<CatalogAsset[]>('catalog_get_items',{ids:layerIds.slice(offset,offset+100)}));}catch{message+='；叠层路径刷新失败，请重新打开工具页核对。';}}notify(message);finish(true);}
 });
 const items:MenuItem[]=[];
 if(target?.folder){const t=target,path=t.folder!,pinnedEntry=overview.pins.find(item=>item.path===path),pinned=!!pinnedEntry;items.push(
  {label:pinned?'取消常用置顶':'设为常用并置顶',icon:'⌖',run:()=>exec(async()=>{await invoke('library_pin',{library,path,pinned:!pinned});onChanged();notify(pinned?'已移除常用路径':'已添加常用路径');})},
  ...(pinned?[{label:'颜色标记',swatches:[...PIN_COLORS.map(item=>({value:item.value,label:item.label,active:pinnedEntry?.color===item.value,run:()=>exec(async()=>{await invoke('library_pin_color',{library,path,color:item.value});onChanged();notify(`已标记为${item.label}色`);})})),{value:'',label:`清除颜色（当前${pinColorLabel(pinnedEntry?.color)}）`,active:!pinnedEntry?.color,run:()=>exec(async()=>{await invoke('library_pin_color',{library,path,color:null});onChanged();notify('已清除颜色标记');})}]} as MenuItem]:[]),
  {label:'重新扫描此文件夹',icon:'↻',run:()=>exec(async()=>{await invoke('catalog_start',{root:path,library});onChanged();notify('正在重新扫描此文件夹');})},
  {label:'检查此文件夹可用性',icon:'✓',detail:'只读检查磁盘上的文件是否还在，标记缺失/不可访问/已变化，不删除记录',run:()=>checkFolder(path)},
  {label:'新建子文件夹…',separator:true,run:()=>begin('mkdir',t)},
  {label:'重命名此文件夹…',icon:'✎',run:()=>begin('rename',t)},
  {label:'移动文件夹…',run:()=>begin('move',t)},
  {label:'在资源管理器中显示',icon:'▱',separator:true,run:()=>exec(async()=>{await invoke('source_reveal',{folder:path});})},
  {label:'复制文件路径',icon:'⧉',run:()=>exec(async()=>{await invoke('source_copy',{folder:path});notify('已复制文件夹路径');})},
  {label:'从库中移除此文件夹',icon:'⌫',danger:true,separator:true,detail:'只清除这些素材在本库的归属与本库播放列表关联；另一库仍引用时共用标注保留。磁盘文件保留。',run:()=>begin('remove',t)},
  {label:'删除整个磁盘文件夹',icon:'⌫',danger:true,detail:'包含未入库文件。移入系统回收站；不支持时停止，不自动永久删除。',run:()=>begin('trash',t)}
 );}
 else if(target?.assets?.length){const t=target,a=t.assets![0],many=t.assets!.length>1;items.push(
  {label:!many&&a.favorite?'取消收藏':'收藏/取消收藏',icon:'♡',separator:true,run:()=>exec(async()=>{const favorite=!t.assets!.every(a=>a.favorite);for(const asset of t.assets!)await invoke('catalog_set_favorite',{id:asset.id,favorite});onChanged();notify(favorite?'已收藏所选素材':'已取消收藏');})},
  {label:'收藏分组…',icon:'▦',detail:'设分组会同时加入收藏',run:()=>onFavoriteGroup(t.assets!,t.x,t.y)},
  {label:'添加到播放列表',icon:'＋',run:()=>begin('playlist',t)},
  {label:'编辑标签',icon:'◇',run:()=>begin('tags',t)},
  {label:'添加到叠层',icon:'▱',separator:true,run:()=>onLayer(t.assets!,false)},
  {label:'铺设到叠层（散布）',icon:'⁙',run:()=>onLayer(t.assets!,true)},
  {label:'播放',icon:'▶',disabled:many||a.status!=='ready',run:()=>exec(async()=>{await invoke('player_load',{id:a.id});notify(`正在播放：${a.name}`);})},
  {label:'复制文件名',icon:'⧉',separator:true,run:()=>exec(async()=>{await invoke('source_copy',{ids:ids(t),namesOnly:true});notify('已复制文件名');})},
  {label:'复制文件路径',icon:'⧉',run:()=>exec(async()=>{await invoke('source_copy',{ids:ids(t)});notify('已复制文件路径');})},
  {label:'在资源管理器中显示',icon:'▱',separator:true,disabled:many,run:()=>exec(async()=>{await invoke('source_reveal',{id:a.id});})},
  {label:'重命名…',icon:'✎',disabled:many,run:()=>begin('rename',t)},
  {label:'重新找到这个素材…',icon:'⌕',disabled:many,run:()=>begin('relocate',t)},
  {label:'检查所在目录可用性',icon:'✓',disabled:many,detail:'只读检查磁盘上的文件是否还在，标记缺失/不可访问/已变化，不删除记录',run:()=>exec(async()=>{const folder=parentFolder(a.path);if(!folder)throw new Error('无法确定素材所在目录。');const report=await invoke<{checked:number;available:number;missing:number;unavailable:number;changed:number}>('catalog_check_availability',{folder});onChanged();const issues=report.missing+report.unavailable+report.changed;notify(issues?`检查 ${displayPath(folder)}：共 ${report.checked} 条，${issues} 条需复核`:`检查完成：${displayPath(folder)} 共 ${report.checked} 条，全部可用`);})},
  {label:'移动到文件夹…',disabled:many,run:()=>begin('move',t)},
  {label:'从库中删除…',icon:'⌫',danger:true,separator:true,run:()=>begin('remove',t)},
  {label:'删除文件（移入回收站）…',icon:'⌫',danger:true,disabled:many,detail:'只删除这一个音频文件：先核对路径和大小，再移入系统回收站；同时清除两库中的收藏、标签、备注、历史和播放列表关联。回收站不可用时停止，不永久删除。',run:()=>begin('delete',t)}
 );}
 const titles:Record<string,string>={mkdir:'新建子文件夹',rename:'重命名',move:'移动到文件夹',trash:'删除整个磁盘文件夹',delete:'删除文件（移入回收站）',remove:'从库中移除',tags:'编辑标签',playlist:'添加到播放列表',relocate:'重新找到这个素材'};
 const t=edit?.target,source=t?.folder??t?.assets?.[0]?.path??'';
 return <>
 {target&&<ContextMenu x={target.x} y={target.y} title={target.folder?displayPath(target.folder):target.assets?.length===1?target.assets[0].name:`已选 ${target.assets?.length??0} 条素材`} items={items} onClose={onClose}/>}
 {!edit&&error&&<div className="context-operation-error" role="alert">{error}<button onClick={()=>setError('')}>关闭</button></div>}
 <dialog ref={dialog} className="operation-dialog" onCancel={event=>{event.preventDefault();close();}} onClose={()=>{if(!lock.current)setEdit(null);}} aria-labelledby="operation-title"><div className="dialog-heading"><h2 id="operation-title">{titles[edit?.kind??'']}</h2><button disabled={busy} onClick={close} aria-label="关闭操作">×</button></div>
 <p className="operation-path">{displayPath(source)}{(t?.assets?.length??0)>1?` 等 ${t!.assets!.length} 条`:''}</p>
 {edit&&['mkdir','rename','move','relocate','tags','playlist'].includes(edit.kind)&&<>
 {edit.kind==='playlist'&&<label>已有播放列表<select value={playlist} disabled={busy} onChange={e=>setPlaylist(e.target.value)}><option value="">新建播放列表…</option>{overview.playlists.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
 {(!playlist||edit.kind!=='playlist')&&<label>{({mkdir:'子文件夹名称',rename:'新名称（文件需保留扩展名）',move:'目标父文件夹完整路径',relocate:'素材现在的完整文件路径',tags:'标签（逗号分隔，将替换所选素材标签）',playlist:'新播放列表名称'} as Record<string,string>)[edit.kind]}<input value={value} autoComplete="off" disabled={busy} onChange={e=>{setValue(e.target.value);setPreview(null);}}/></label>}
 {edit.kind==='move'&&<button disabled={busy} onClick={()=>exec(async()=>{const path=await invoke<string|null>('catalog_pick_folder',{initial:value||source||null});if(path){setValue(displayPath(path));setPreview(null);}})}>选择目标文件夹…</button>}
 {edit.kind==='relocate'&&<><p>关联新的路径前会核验已保存的内容指纹，不会按文件名认领其他音频。</p><button disabled={busy} onClick={()=>exec(async()=>{await invoke('catalog_prepare_fingerprint',{id:t?.assets?.[0]?.id});notify('已登记原文件指纹');})}>原文件还在：登记指纹</button></>}
 </>}
 {edit?.kind==='remove'&&!removal&&<p className="danger-copy">出库只移除{libraryName}中这些素材的归属与本库播放列表关联；另一库仍引用时，素材、收藏、标签、备注与试听历史保留。磁盘文件保留。</p>}
 {edit?.kind==='trash'&&!preview&&<p className="danger-copy">将删除整个磁盘文件夹，包含未入库文件。先核对完整清单；只使用系统回收站，回收站不可用时停止。</p>}
 {edit?.kind==='delete'&&!preview&&<p className="danger-copy">只删除这一个音频文件本身：先核对路径和大小，再把文件移入系统回收站，并清除两库中的收藏、标签、备注、历史和播放列表关联。回收站不可用时停止，不会永久删除。</p>}
 {removal&&<div className="operation-preview"><strong>确认从{libraryName}出库 {removal.assets} 条 · 引用文件 {formatBytes(removal.bytes)} · 目录登记 {removal.directories}</strong><p>本库播放列表关联 {removal.playlists}；随记录一并删除的收藏 {removal.favorites}、有标签素材 {removal.tags}、历史 {removal.history}。另一库仍引用的素材与共用标注保留。</p><p>上述软件关联将清除且不可恢复。磁盘文件保留，重新添加会作为重新入库。</p><details><summary>所选素材路径（最多显示前100条，影响统计覆盖全部）</summary>{removal.paths.map(path=><p key={path}>{displayPath(path)}</p>)}</details></div>}
 {preview&&<div className="operation-preview"><strong>{displayPath(preview.path)}</strong>{preview.destination&&<p>→ {displayPath(preview.destination)}</p>}<p>{preview.files} 个文件 · {formatBytes(preview.bytes)} · 已登记 {preview.catalog_items} 条 · 未入库 {preview.unindexed_files} 个</p><p>{preview.warning}</p></div>}
 {error&&<p className="asset-error" role="alert">{error}</p>}
 <div className="dialog-actions"><button disabled={busy} onClick={close}>取消</button>{(preview||removal)&&<button disabled={busy} onClick={prepare}>重新检查</button>}{edit&&['tags','playlist','relocate'].includes(edit.kind)?<button className="primary" disabled={busy||(!value.trim()&&edit.kind!=='tags'&&!playlist)} onClick={()=>exec(async()=>{
  if(edit.kind==='tags'){const tags=[...new Set(value.split(/[,，;；\n]/).map(t=>t.trim()).filter(Boolean))];for(const id of ids(edit.target))await invoke('catalog_set_tags',{id,tags});notify('已保存标签');}
  else if(edit.kind==='playlist'){const id=playlist||await invoke<string>('library_playlist_create',{library,name:value.trim()});await invoke('library_playlist_add',{playlistId:id,ids:ids(edit.target)});notify('已加入播放列表');}
  else {await invoke('catalog_relocate',{id:edit.target.assets?.[0]?.id,newPath:value.trim()});notify('内容核验通过，素材已重新关联');}
  finish();
 })}>{busy?'处理中…':'保存'}</button>:preview||removal?<button className={edit?.kind==='trash'||edit?.kind==='delete'||edit?.kind==='remove'?'danger-button':'primary'} disabled={busy} onClick={confirm}>{busy?'处理中…':'确认执行'}</button>:<button className="primary" disabled={busy||!!edit&&['rename','move','mkdir'].includes(edit.kind)&&!value.trim()} onClick={prepare}>{busy?'检查中…':'预览影响'}</button>}</div>
 </dialog></>;
}
