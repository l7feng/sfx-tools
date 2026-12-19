import React,{useEffect,useState} from 'react';
import {invoke} from '@tauri-apps/api/core';
import {formatBytes,displayPath,keyLabel,parentFolder,type CatalogAsset} from './catalog-client';
import {pruneLayer} from './layer-tools';
import {BwfMetadataPanel,useBwfMeta} from './bwf-metadata';
import {timeLabel} from './demo-data';
import './asset-detail.css';

type Group='favorite'|'file'|'music'|'tags'|'meta'|'path';
const GROUPS:Record<Group,boolean>={'favorite':true,'file':true,'music':true,'tags':true,'meta':false,'path':false};
const STATUS_LABELS:Record<string,string>={ready:'可用',missing:'已失联',unavailable:'不可访问',changed:'已变化',error:'读取失败'};
/** 从库中删除预览（与后端 library_tools::RemovalPreview 对齐）。 */
type RemovalPreview={token:string;assets:number;directories:number;bytes:number;favorites:number;tags:number;notes:number;playlists:number;history:number;paths:string[]};
/** 音乐信息全部落在本机标签里（维度:值），不改写原音频；曲风兼容早期「曲风:」前缀。 */
const MUSIC_FIELDS:{key:string;label:string;aliases?:string[]}[]=[
 {key:'艺术家',label:'艺术家'},{key:'专辑',label:'专辑'},{key:'BPM',label:'BPM'},
 {key:'调性',label:'调性'},{key:'年份',label:'年份'},{key:'流派',label:'曲风',aliases:['曲风']}
];
function musicFieldValue(tags:string[],field:{key:string;aliases?:string[]}){
 for(const key of [field.key,...(field.aliases??[])]){
  const found=tags.find(tag=>tag.startsWith(key+':'));
  if(found)return found.slice(key.length+1).trim();
 }
 return '';
}

/** 一行的标签 + 右侧对齐值；值过长时省略，悬停看全文。 */
function Row({label,value,mono}:{label:string;value:React.ReactNode;mono?:boolean}){
 return <div className={`detail-row${mono?' is-mono':''}`}><dt>{label}</dt><dd title={typeof value==='string'?value:undefined}>{value}</dd></div>;
}

function Group({id,title,open,onToggle,action,children}:{id:Group;title:string;open:boolean;onToggle:(id:Group)=>void;action?:React.ReactNode;children?:React.ReactNode}){
 return <section className={`detail-group detail-group-${id}`}>
  <div className="detail-group-head">
   <button className="detail-group-toggle" aria-expanded={open} aria-controls={`detail-${id}`} onClick={()=>onToggle(id)}>
    <span>{title}</span><span className="detail-chevron" aria-hidden="true">{open?'▾':'▸'}</span>
   </button>
   {action&&<div className="detail-group-action">{action}</div>}
  </div>
  {open&&<div className="detail-group-body" id={`detail-${id}`}>{children}</div>}
 </section>;
}

/**
 * 素材详情栏：顶部摘要卡 + 收藏与分组 / 我的标签 / 文件信息 / 音乐信息 / 内嵌元数据 / 原始文件位置。
 * 摘要只放识别素材要用的信息；技术细节与编辑入口按需展开，避免整栏从上到下全是键值行。
 */
export function AssetDetail({asset,library='sound',groups=[],onChanged,onCollapse,onRemoved}:{asset:CatalogAsset;library?:'sound'|'music';groups?:string[];onChanged:(patch:Partial<CatalogAsset>)=>void;onCollapse:()=>void;onRemoved?:()=>void}){
 const [open,setOpen]=useState<Record<Group,boolean>>(GROUPS);
 const [editing,setEditing]=useState(false);
 const [draft,setDraft]=useState(asset.tags.join('，'));
 const [newTag,setNewTag]=useState('');
 const [editingMusic,setEditingMusic]=useState(false),[musicDraft,setMusicDraft]=useState<Record<string,string>>({});
 const [editingGroup,setEditingGroup]=useState(false),[groupSelect,setGroupSelect]=useState(asset.favorite_group??''),[newGroup,setNewGroup]=useState('');
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 // 2026-12-15：失联/不可访问素材的补救操作——重新扫描所在目录，或确认后从库中删除（磁盘文件保留）。
 const [removal,setRemoval]=useState<RemovalPreview|null>(null);
 const {meta,metaError,reload}=useBwfMeta(asset.id);

 useEffect(()=>{setDraft(asset.tags.join('，'));setEditing(false);setEditingMusic(false);setEditingGroup(false);setNewTag('');setError('');setNotice('');setRemoval(null);},[asset.id]);
 useEffect(()=>{if(!asset.id)return;setOpen(GROUPS);setGroupSelect(asset.favorite_group??'');setNewGroup('');},[asset.id]);

 const toggle=(id:Group)=>setOpen(old=>({...old,[id]:!old[id]}));
 async function copy(work:()=>Promise<unknown>,message:string){
  setError('');setNotice('');
  try{await work();setNotice(message);}catch(e){setError(String(e));}
 }
 async function saveTags(){
  setBusy(true);setError('');setNotice('');
  try{
   const tags=[...new Set(draft.split(/[,，;；\n]/).map(tag=>tag.trim()).filter(Boolean))];
   await invoke('catalog_set_tags',{id:asset.id,tags});
   setDraft(tags.join('，'));onChanged({tags});setEditing(false);setNotice('标签已保存到本机素材库');
  }catch(e){setError(String(e));}finally{setBusy(false);}
 }
 /** 5 库内自定义标签：所有增删都写进 SQLite 现有 tags 体系（catalog_set_tags），不写文件元数据。 */
 async function persistTags(tags:string[],message:string){
  await invoke('catalog_set_tags',{id:asset.id,tags});
  setDraft(tags.join('，'));onChanged({tags});setNotice(message);
 }
 async function addTag(){
  if(busy)return;
  const additions=[...new Set(newTag.split(/[,，;；\n]/).map(tag=>tag.trim()).filter(Boolean))];
  if(!additions.length)return;
  setError('');setNotice('');
  const fresh=additions.filter(tag=>!asset.tags.includes(tag));
  if(!fresh.length){setError('这些标签已经存在。');return;}
  if(fresh.some(tag=>[...tag].length>40)){setError('单个标签不能超过40个字符。');return;}
  const tags=[...asset.tags,...fresh];
  if(tags.length>20){setError('每条素材最多20个标签。');return;}
  setBusy(true);
  try{await persistTags(tags,fresh.length===1?`已添加标签「${fresh[0]}」`:`已添加 ${fresh.length} 个标签`);setNewTag('');}
  catch(e){setError(String(e));}finally{setBusy(false);}
 }
 async function removeTag(tag:string){
  if(busy)return;
  setError('');setNotice('');
  setBusy(true);
  try{await persistTags(asset.tags.filter(item=>item!==tag),`已删除标签「${tag}」`);}
  catch(e){setError(String(e));}finally{setBusy(false);}
 }
 function toggleTagEditor(){if(!editing)setDraft(asset.tags.join('，'));setEditing(value=>!value);setError('');setNotice('');}
 function beginMusic(){setMusicDraft(Object.fromEntries(MUSIC_FIELDS.map(field=>[field.key,musicFieldValue(asset.tags,field)])));setEditingMusic(true);}
 async function saveMusic(){
  setBusy(true);setError('');
  try{
   const keys=MUSIC_FIELDS.flatMap(field=>[field.key,...(field.aliases??[])]);
   const kept=asset.tags.filter(tag=>!keys.some(key=>tag.startsWith(key+':')));
   const added=MUSIC_FIELDS.filter(field=>musicDraft[field.key]?.trim()).map(field=>`${field.key}:${musicDraft[field.key].trim()}`);
   const tags=[...new Set([...kept,...added])];
   await invoke('catalog_set_tags',{id:asset.id,tags});onChanged({tags});setEditingMusic(false);
  }catch(e){setError(String(e));}finally{setBusy(false);}
 }
 async function toggleFavorite(){
  setBusy(true);setError('');
  try{const favorite=!asset.favorite;await invoke('catalog_set_favorite',{id:asset.id,favorite});onChanged({favorite,favorite_group:null});}
  catch(e){setError(String(e));}finally{setBusy(false);}
 }
 function beginGroup(){setGroupSelect(asset.favorite_group??'');setNewGroup('');setEditingGroup(true);}
 async function saveGroup(){
  const name=(newGroup.trim()||groupSelect.trim())||null;
  if(name&&[...name].length>40){setError('收藏分组须为1至40个可见字符。');return;}
  setBusy(true);setError('');
  try{
   await invoke<number>('catalog_set_favorite_group',{ids:[asset.id],group:name});
   onChanged({favorite_group:name,favorite:name?true:asset.favorite});
   setEditingGroup(false);setNotice(name?`已放入收藏分组「${name}」`:'已清除收藏分组，收藏状态保留');
  }catch(e){setError(String(e));}finally{setBusy(false);}
 }

 async function rescanFolder(){
  const folder=parentFolder(asset.path);
  if(!folder){setError('无法确定素材所在目录，请在左侧目录树中右键文件夹选择「重新扫描此文件夹」。');return;}
  setBusy(true);setError('');setNotice('');
  try{await invoke<string>('catalog_start',{root:folder,library});setRemoval(null);setNotice(`已开始重新扫描：${displayPath(folder)}`);onChanged({});}
  catch(e){setError(String(e));}finally{setBusy(false);}
 }
 async function previewRemoval(){
  setBusy(true);setError('');setNotice('');
  try{const preview=await invoke<RemovalPreview>('catalog_remove_preview',{ids:[asset.id],library});setRemoval(preview);}
  catch(e){setError(String(e));}finally{setBusy(false);}
 }
 async function confirmRemoval(){
  if(!removal)return;
  setBusy(true);setError('');setNotice('');
  try{
   await invoke('player_control',{action:'stop',value:null}).catch(()=>{});
   const count=await invoke<number>('catalog_remove_commit',{token:removal.token});
   pruneLayer({ids:[asset.id]});
   setRemoval(null);
   if(onRemoved)onRemoved();
   else setNotice(`已从${library==='music'?'音乐库':'音效库'}移除 ${count} 条素材记录；磁盘文件保留`);
  }catch(e){setError(String(e));}finally{setBusy(false);}
 }

 const channels=asset.channels==null?'未知':asset.channels===1?'Mono':asset.channels===2?'Stereo':`${asset.channels} 声道`;
 const embedded=metaError?'读取失败':meta?(meta.has_bext||meta.has_ixml?[meta.has_bext?'bext':null,meta.has_ixml?'iXML':null].filter(Boolean).join(' · '):'暂无嵌入元数据'):'读取中…';
 const groupOptions=[...new Set([...(asset.favorite_group?[asset.favorite_group]:[]),...groups])].sort((a,b)=>a.localeCompare(b,'zh-Hans'));
 const status=asset.status&&asset.status!=='ready'?STATUS_LABELS[asset.status]??asset.status:'';
 const missingFolder=parentFolder(asset.path);

 return <div className="asset-detail">
  <div className="detail-title">
   <span>素材详情</span>
   <div className="detail-title-actions">
    <button className={`detail-star${asset.favorite?' is-on':''}`} disabled={busy} aria-pressed={asset.favorite} title={asset.favorite?'取消收藏':'加入收藏'} onClick={()=>void toggleFavorite()}>{asset.favorite?'★':'☆'}</button>
    <button onClick={onCollapse} aria-label="折叠右侧详情栏">›</button>
   </div>
  </div>

  <div className="detail-summary">
   <strong title={asset.name}>{asset.name}</strong>
   <div className="detail-badges">
    <span className="detail-badge">{asset.format}</span>
    <span className="detail-badge">{asset.duration==null?'时长未知':timeLabel(asset.duration)}</span>
    <span className="detail-badge">{channels}</span>
    {asset.rate&&<span className="detail-badge">{asset.rate} Hz</span>}
    {asset.favorite&&<span className="detail-badge is-favorite" title={asset.favorite_group?`收藏分组：${asset.favorite_group}`:'已收藏'}>{asset.favorite_group?'★ 收藏 · '+asset.favorite_group:'★ 已收藏'}</span>}
    {status&&<span className="detail-badge is-warning">{status}</span>}
   </div>
   <p className="detail-summary-path" title={displayPath(asset.path)}>{displayPath(asset.path)}</p>
  </div>

  {status&&<div className="detail-remedy" role="status">
   <strong>{asset.status==='missing'?'文件已失联':`素材${status}`}</strong>
   <p>{asset.error||'文件当前不可访问；可重新扫描所在目录，文件回来后会自动恢复可用。'}</p>
   <div className="detail-remedy-actions">
    <button disabled={busy||!missingFolder} title={missingFolder?`重新扫描 ${displayPath(missingFolder)}：文件回来了会恢复可用，确认消失的记录会在扫描收尾时清理`:'无法确定所在目录'} onClick={()=>void rescanFolder()}>重新扫描此目录</button>
    <button disabled={busy} title="只从当前库删除这条记录；另一库仍引用时记录与共用标注保留；磁盘文件保留" onClick={()=>void previewRemoval()}>从库中删除…</button>
   </div>
   {removal&&<div className="detail-removal" role="alertdialog" aria-label="确认从库中删除">
    <p>将从{library==='music'?'音乐库':'音效库'}移除这条素材记录及其在本库的播放列表 {removal.playlists} 条关联；另一库仍引用时，素材、收藏、标签与历史保留。不可恢复。磁盘文件保留。</p>
    <div className="detail-remedy-actions"><button className="danger-button" disabled={busy} onClick={()=>void confirmRemoval()}>{busy?'处理中…':'确认从库中删除'}</button><button disabled={busy} onClick={()=>setRemoval(null)}>取消</button></div>
   </div>}
  </div>}

  <Group id="favorite" title="收藏与分组" open={open.favorite} onToggle={toggle} action={!editingGroup&&<button className="detail-edit" onClick={beginGroup}>{asset.favorite_group?'改分组':'设分组'}</button>}>
   {editingGroup?<div className="detail-group-editor">
     <label><span>已有分组</span><select aria-label="收藏分组" value={groupSelect} disabled={busy} onChange={event=>{setGroupSelect(event.target.value);setNewGroup('');}}><option value="">未分组</option>{groupOptions.map(name=><option key={name} value={name}>{name}</option>)}</select></label>
     <label><span>或新建</span><input aria-label="新建收藏分组名称" value={newGroup} maxLength={40} disabled={busy} placeholder="例如：对白、环境底噪" onChange={event=>setNewGroup(event.target.value)}/></label>
     <div className="detail-group-actions"><button disabled={busy} onClick={()=>void saveGroup()}>{busy?'保存中…':'保存分组'}</button><button disabled={busy} onClick={()=>setEditingGroup(false)}>取消</button><small>设分组会同时加入收藏；清除分组保留收藏。</small></div>
    </div>:<dl className="detail-rows">
     <Row label="收藏" value={asset.favorite?'已收藏':'未收藏'}/>
     <Row label="分组" value={asset.favorite_group||'未分组'}/>
    </dl>}
  </Group>

  <Group id="tags" title="我的标签" open={open.tags} onToggle={toggle} action={<button className="detail-edit" onClick={toggleTagEditor}>{editing?'取消':'批量编辑'}</button>}>
   {editing?<div className="detail-tag-editor">
     <textarea aria-label="素材标签，逗号分隔" rows={2} value={draft} disabled={busy} placeholder="雨，森林，远雷" onChange={event=>setDraft(event.target.value)}/>
     <div className="detail-tag-actions">
      <button disabled={busy} onClick={()=>void saveTags()}>{busy?'保存中…':'保存标签'}</button>
      <small>最多20个，每个40字；只写入本机素材库（SQLite），不修改音频文件。</small>
     </div>
    </div>:<>
     <div className="detail-tags">{asset.tags.length?asset.tags.map(tag=><span key={tag} className="detail-tag">{tag}<button type="button" className="detail-tag-remove" disabled={busy} aria-label={`删除标签 ${tag}`} title={`删除标签「${tag}」`} onClick={()=>void removeTag(tag)}>×</button></span>):<p className="detail-empty">还没有标签</p>}</div>
     <div className="detail-tag-add">
      <input aria-label="添加标签" placeholder="输入标签，回车添加" value={newTag} maxLength={40} disabled={busy} onChange={event=>{setNewTag(event.target.value);if(error)setError('');}} onKeyDown={event=>{if(event.key==='Enter'){event.preventDefault();void addTag();}else if(event.key==='Escape'){setNewTag('');}}}/>
      <button disabled={busy||!newTag.trim()} onClick={()=>void addTag()}>{busy?'保存中…':'添加标签'}</button>
     </div>
     <p className="detail-tag-help">标签只保存在本机素材库（SQLite），不写入文件元数据；在搜索框输入标签词即可检索，也可在「列设置」开启标签列。</p>
    </>}
  </Group>

  <Group id="file" title="文件信息" open={open.file} onToggle={toggle}>
   <dl className="detail-rows">
    <Row label="格式" value={asset.format}/>
    <Row label="时长" value={asset.duration==null?'未知':timeLabel(asset.duration)}/>
    <Row label="采样率" value={asset.rate?`${asset.rate} Hz`:'未知'}/>
    <Row label="声道" value={channels}/>
    <Row label="UCS 分类" value={meta?.ucs?.trim()||'—'}/>
   </dl>
  </Group>

  {library==='music'&&<Group id="music" title="音乐信息" open={open.music} onToggle={toggle} action={<button className="detail-edit" onClick={()=>editingMusic?setEditingMusic(false):beginMusic()}>{editingMusic?'取消':'编辑'}</button>}>
   {editingMusic?<div className="detail-music-editor">
     {MUSIC_FIELDS.map(field=><label key={field.key}><span>{field.label}</span><input value={musicDraft[field.key]??''} maxLength={40} placeholder="未标注" disabled={busy} onChange={event=>setMusicDraft(old=>({...old,[field.key]:event.target.value}))}/></label>)}
     <div className="detail-tag-actions"><button disabled={busy} onClick={()=>void saveMusic()}>{busy?'保存中…':'保存音乐信息'}</button><small>写为本机标签，原音频不改写。</small></div>
    </div>:<dl className="detail-rows">{MUSIC_FIELDS.map(field=><Row key={field.key} label={field.label} value={musicFieldValue(asset.tags,field)||'—'}/>)}
     {!musicFieldValue(asset.tags,MUSIC_FIELDS[2])&&asset.bpm!=null&&<Row label="BPM（算法）" value={`${asset.bpm.toFixed(1)} · 置信 ${(asset.bpmConfidence??0).toFixed(2)}`}/>}
     {!musicFieldValue(asset.tags,MUSIC_FIELDS[3])&&asset.musicalKey&&<Row label="调性（算法）" value={`${keyLabel(asset.musicalKey)} · 置信 ${(asset.keyConfidence??0).toFixed(3)}${asset.keyAlt?` · 次优 ${keyLabel(asset.keyAlt)}`:''}`}/>}
    </dl>}
  </Group>}

  <Group id="meta" title="内嵌元数据" open={open.meta} onToggle={toggle} action={open.meta?<span className="detail-meta-state">{embedded}</span>:<button className="detail-edit" onClick={()=>toggle('meta')}>查看</button>}>
   <BwfMetadataPanel key={`bwf-${asset.id}`} assetId={asset.id} disabled={busy} injected={meta} injectedError={metaError} useInjected onSaved={()=>{reload();onChanged({});}}/>
  </Group>

  <Group id="path" title="原始文件位置" open={open.path} onToggle={toggle}>
   <dl className="detail-rows">
    <Row label="路径" value={displayPath(asset.path)} mono/>
    <Row label="文件大小" value={formatBytes(asset.size)}/>
    <Row label="修改时间" value={asset.modified}/>
    <Row label="素材 ID" value={asset.id} mono/>
   </dl>
   <div className="detail-path-actions">
    <button disabled={busy} onClick={()=>void copy(()=>invoke('source_copy',{ids:[asset.id]}),'已复制完整路径')}>复制路径</button>
    <button disabled={busy} onClick={()=>void copy(()=>invoke('source_copy',{ids:[asset.id],namesOnly:true}),'已复制文件名')}>复制文件名</button>
    <button disabled={busy} onClick={()=>void copy(()=>invoke('source_reveal',{id:asset.id}),'已在资源管理器中定位')}>在资源管理器中显示</button>
   </div>
   <p className="detail-hint">音效库只保存路径引用，不会复制、移动或改写音频。</p>
  </Group>

  {notice&&<p className="detail-notice" role="status">{notice}</p>}
  {error&&<p role="alert" className="asset-error">{error}</p>}
  {asset.error&&asset.status==='ready'&&<p className="asset-error">{asset.error}</p>}
 </div>;
}
