import React,{useCallback,useEffect,useState} from 'react';
import {settingsApi,formatSize,formatStamp,totalOf,settingsSnapshot,type StorageInfo,type StorageRoot,type MigrationNotice,type Pregenerate,type BackupItem,type OutputDevice} from './settings-client';

const errorMessage=(error:unknown)=>String(error instanceof Error?error.message:error??'');

function useAction(){
 const [busy,setBusy]=useState(false),[message,setMessage]=useState('');
 const run=useCallback(async(work:()=>Promise<void>)=>{
  setBusy(true);setMessage('');
  try{await work();}catch(error){setMessage(errorMessage(error));}finally{setBusy(false);}
 },[]);
 return {busy,message,setMessage,run};
}

function catalogStatusText(notice:MigrationNotice){
 if(notice.catalog_status==='copied')return `旧素材库已复制到 library，约 ${formatSize(notice.catalog_bytes)}（完整性校验通过）`;
 if(notice.catalog_status==='kept_existing')return 'library 中已有素材库，原样沿用、未覆盖';
 return '旧位置没有素材库，未复制';
}

function RootCard({root,info,busy,onOpen,onPick,onReset}:{
 root:StorageRoot;info:StorageInfo;busy:boolean;
 onOpen:(root:StorageRoot)=>void;onPick:(root:StorageRoot)=>void;onReset:(root:StorageRoot)=>void;
}){
 const resetDisabled=busy||!root.editable||(!root.custom&&!root.fallback_note);
 return <section className={`settings-card storage-root${root.editable?'':' is-readonly'}`}>
  <div className="storage-root-head">
   <h4>{root.label}</h4>
   <div className="storage-badges">
    {root.editable?<span className={`storage-badge${root.custom?' is-custom':''}`}>{root.custom?'自定义':'默认'}</span>:<span className="storage-badge">随安装位置</span>}
    {root.restart_required&&<span className="storage-badge is-pending">下次启动生效</span>}
   </div>
  </div>
  <p className="storage-desc">{root.description}</p>
  <input className="settings-path" aria-label={`${root.label}路径`} readOnly value={root.path}/>
  <div className="settings-row">
   {root.editable&&<button disabled={busy} onClick={()=>onPick(root)}>选择路径</button>}
   {root.editable&&<button disabled={resetDisabled} onClick={()=>onReset(root)}>重置为默认</button>}
   <button disabled={busy} onClick={()=>onOpen(root)}>打开当前目录</button>
   <span className="storage-usage">{root.editable?`${root.files} 个文件 · ${formatSize(root.bytes)}`:''}{root.kind==='library'?` · 数据库 ${formatSize(info.database_bytes)}`:''}</span>
  </div>
  {root.editable&&<p className="storage-note">默认：<code>{root.default_path}</code></p>}
  {root.restart_required&&<p className="storage-note is-pending">新路径将在下次启动后生效；本次运行仍使用：<code>{root.active_path}</code></p>}
  {root.fallback_note&&<p className="storage-note is-warning">{root.fallback_note}</p>}
 </section>;
}

/** 设置 →「存储与缓存」：五子目录位置（可随时更改，下次启动生效）+ 迁移记录 + 波形缓存治理 + 临时文件清理 + 预生成。 */
export function StorageSettings({active,library,folder}:{active:boolean;library:string;folder:string|null}){
 const [info,setInfo]=useState<StorageInfo|null>(null),[job,setJob]=useState<Pregenerate|null>(null),[polling,setPolling]=useState(false);
 const {busy,message,setMessage,run}=useAction();
 const refresh=useCallback(async()=>setInfo(await settingsApi.storageInfo()),[]);
 useEffect(()=>{if(active)void refresh().catch(error=>setMessage(errorMessage(error)));},[active,refresh,setMessage]);
 useEffect(()=>{
  if(!active||!polling)return;
  let stopped=false,timer:number;
  const poll=async()=>{
   try{const next=await settingsApi.progress();if(!stopped&&next){setJob(next);if(!next.cancelable)setPolling(false);}}
   catch(error){if(!stopped){setMessage(errorMessage(error));setPolling(false);}}
   finally{if(!stopped)timer=window.setTimeout(poll,400);}
  };
  void poll();return()=>{stopped=true;clearTimeout(timer);};
 },[active,polling,setMessage]);
 const waves=info?totalOf(info.wave_groups):{files:0,bytes:0};
 const temps=info?totalOf(info.temp_groups):{files:0,bytes:0};
 const roots=info?.roots??[];

 const setPath=async(root:StorageRoot,chosen:string|null)=>{
  const next=await settingsApi.setStoragePath(root.kind,chosen);
  setInfo(next);
  const updated=next.roots.find(item=>item.kind===root.kind);
  if(chosen===null)setMessage(updated?.restart_required?`已恢复默认路径，下次启动生效；本次仍使用 ${updated.active_path}。`:'已恢复默认路径。');
  else setMessage(updated?.restart_required?`已保存新路径，下次启动生效；本次仍使用 ${updated.active_path}。`:'路径已更新。');
 };
 const pick=async(root:StorageRoot)=>{
  const chosen=await settingsApi.pickFolder(root.path||root.default_path,`选择${root.label}目录`);
  if(chosen)await setPath(root,chosen);
 };
 const startPregenerate=(scope:'folder'|'all')=>run(async()=>{
  await settingsApi.pregenerate(scope,library,scope==='folder'?folder:null);
  setJob(null);setPolling(true);
 });

 return <>
  <h3>存储与缓存</h3>
  <div className="settings-lead">
   <p>按 <code>D:\Apps\sfxtools</code> 的五个子目录存放；除程序目录外都可在下方随时更改（保存后下次启动生效，旧目录里的数据不会被自动搬走）。</p>
   {info?.base_fallback&&<p className="storage-note is-warning">默认目录 D:\Apps\sfxtools 当前不可写，本次临时使用 {info.base} 作为根目录（降级模式）；修复 D 盘挂载或权限后重启即可回到 D:\Apps\sfxtools。</p>}
  </div>
  {info?.migration&&(info.migration.catalog_status!=='no_legacy'||info.migration.copied_files>0||info.migration.warnings.length>0)&&
   <section className="settings-card settings-notice">
    <h4>已从旧版位置迁移 · {formatStamp(info.migration.time)}</h4>
    <p className="storage-note">旧位置：<code>{info.migration.legacy}</code>（旧数据原样保留，可回滚）。{catalogStatusText(info.migration)}；其余文件共复制 {info.migration.copied_files} 个 / {formatSize(info.migration.copied_bytes)}。</p>
    {info.migration.warnings.length>0&&<ul className="storage-warnings">{info.migration.warnings.map((item,index)=><li key={index}>{item}</li>)}</ul>}
   </section>}
  {info?roots.map(root=><RootCard key={root.kind} root={root} info={info} busy={busy}
   onOpen={item=>void run(async()=>settingsApi.openFolder(item.active_path))}
   onPick={item=>void run(async()=>pick(item))}
   onReset={item=>void run(async()=>setPath(item,null))}/>):<p className="settings-group">读取存储信息中…</p>}

  <hr className="settings-divider"/>
  <h3>波形缓存</h3>
  <section className="settings-card">
   <label className="checkbox-setting"><input type="checkbox" checked={info?.enabled??true} disabled={!info||busy} onChange={event=>{const enabled=event.target.checked;void run(async()=>{setInfo(await settingsApi.setCacheEnabled(enabled));setMessage(enabled?'已开启缓存波形图。':'已关闭缓存波形图，之后不再写入新缓存。');});}}/>缓存波形图</label>
   <p>缓存音频文件的波形图数据到上方 waveforms 目录，减少重复生成。关闭后每次都重新解码，不写新缓存；已有缓存仍保留。</p>
   <p className="settings-stats">缓存数量：<strong>{waves.files}</strong>　缓存大小：<strong>{formatSize(waves.bytes)}</strong>　数据库：<strong>{formatSize(info?.database_bytes??0)}</strong></p>
   <div className="storage-groups">{info?.wave_groups.map(group=><p className="settings-group" key={group.id}><span>{group.label}</span><span>{group.files} 个 / {formatSize(group.bytes)}</span></p>)}</div>
   <div className="settings-row">
    <button disabled={busy} onClick={()=>void run(refresh)}>刷新缓存统计</button>
    <button className="danger" disabled={!info||busy} onClick={()=>void run(async()=>{const result=await settingsApi.clearCache((info?.wave_groups??[]).map(group=>group.id));await refresh();setMessage(`已清空波形缓存：${result.files} 个文件，释放 ${formatSize(result.bytes)}。`);})}>清空波形图缓存</button>
   </div>
  </section>

  <section className="settings-card">
   <h4>预生成波形缓存</h4>
   <p>仅处理缺失缓存的音频，已有缓存会自动跳过；任务可随时取消。生成的是列表简化小波形（单条包络）。</p>
   <div className="settings-row"><button disabled={busy||!folder} title={folder?'只处理当前文件夹':'先在素材库选择一个文件夹'} onClick={()=>void startPregenerate('folder')}>当前文件夹</button><button disabled={busy} onClick={()=>void startPregenerate('all')}>全部素材库</button>{polling&&<button disabled={busy} onClick={()=>void settingsApi.cancel()}>取消任务</button>}</div>
   {job&&<p className="settings-job" role="status">{job.status==='running'?'处理中':job.status==='completed'?'已完成':job.status==='cancelled'?'已取消':job.status==='failed'?'失败':job.status} · {job.done+job.skipped+job.failed}/{job.total}　新增 {job.done} · 跳过 {job.skipped} · 失败 {job.failed}{job.current?` · ${job.current}`:''}</p>}
   {job?.error&&<p className="asset-error">{job.error}</p>}
  </section>

  <section className="settings-card">
   <h4>临时文件（处理结果 / 拖拽片段 / 库维护）</h4>
   <p>只清理可再生的临时产物（clips 与 data 下的白名单子目录）；不会触碰你的音频文件、导出成品、素材库索引与账号设置。</p>
   <p className="settings-stats">当前 {temps.files} 个文件 / {formatSize(temps.bytes)}</p>
   <div className="storage-groups">{info?.temp_groups.map(group=><p className="settings-group" key={group.id}><span>{group.label}</span><span>{group.files} 个 / {formatSize(group.bytes)}</span></p>)}</div>
   <button className="settings-wide" disabled={busy} onClick={()=>void run(async()=>{const result=await settingsApi.clearTemp();await refresh();setMessage(result.files?`已清理 ${result.files} 个临时文件，释放 ${formatSize(result.bytes)}。`:'没有需要清理的临时文件。');})}>清理临时文件</button>
  </section>

  {info&&<p className="storage-foot">存储配置：<code>{info.config_path}</code><br/>数据备份目录：<code>{info.backup_root}</code></p>}
  {message&&<p className="settings-message" role="status">{message}</p>}
 </>;
}

/** 数据备份，每次生成独立目录，永不覆盖旧备份。 */
export function BackupSettings({active}:{active:boolean}){
 const [items,setItems]=useState<BackupItem[]>([]),[root,setRoot]=useState('');
 const {busy,message,setMessage,run}=useAction();
 const refresh=useCallback(async()=>{const [list,info]=await Promise.all([settingsApi.backupList(),settingsApi.storageInfo()]);setItems(list);setRoot(info.backup_root);},[]);
 useEffect(()=>{if(active)void refresh().catch(error=>setMessage(errorMessage(error)));},[active,refresh,setMessage]);
 return <>
  <h3>数据备份</h3>
  <p>把 收藏 · 评分 · 笔记 · 分类 · 设置 · 主题 一键打包。升级换版本本就不丢数据，此备份用于换机 / 重装时恢复。每点一次生成新的一份，不会覆盖旧备份。</p>
  <p className="settings-path-line">保存位置：<span>{root||'—'}</span></p>
  <div className="settings-row"><button className="primary" disabled={busy} onClick={()=>void run(async()=>{const result=await settingsApi.backupCreate(settingsSnapshot());await refresh();setMessage(`备份完成：${result.name} · ${formatSize(result.bytes)} · 完整性 ${result.integrity}`);})}>备份我的数据</button><button disabled={busy||!root} onClick={()=>void run(async()=>settingsApi.openFolder(root))}>打开备份文件夹</button></div>
  <h4 className="settings-subhead">已有备份（{items.length}）</h4>
  {items.length?<ul className="settings-backup-list">{items.slice(0,12).map(item=><li key={item.name}><span title={item.path}>{item.name}</span><small>{item.created} · {formatSize(item.bytes)}</small></li>)}</ul>:<p className="settings-group">尚无备份。</p>}
  <p>备份含 catalog.sqlite（VACUUM INTO 一致性快照，含 SHA256 与 integrity_check）与 settings.json（界面设置快照）。恢复前请先退出程序并自行保留现有数据。</p>
  {message&&<p className="settings-message" role="status">{message}</p>}
 </>;
}

/** 输出设备下拉；列表在打开设置时读取一次，设备拔掉后由后端自动回落。 */
export function OutputDeviceSelect({value,onChange}:{value:string;onChange:(value:string)=>void}){
 const [devices,setDevices]=useState<OutputDevice[]>([{id:'default',name:'系统默认'}]);
 useEffect(()=>{let alive=true;void settingsApi.outputDevices().then(list=>{if(alive&&list.length)setDevices(list);}).catch(()=>{});return()=>{alive=false;};},[]);
 return <label>输出设备<select aria-label="试听输出设备" value={devices.some(item=>item.id===value)?value:'default'} onChange={event=>onChange(event.target.value)}>{devices.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>;
}
