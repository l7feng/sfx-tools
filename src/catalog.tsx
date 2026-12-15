import React,{useCallback,useEffect,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {invoke,isTauri} from '@tauri-apps/api/core';
import {getCurrentWebview} from '@tauri-apps/api/webview';
import {getCurrentWindow} from '@tauri-apps/api/window';
import {formatBytes,jobLabels,resumable,displayPath,parentFolder} from './catalog-client';
import type {CatalogAsset,CatalogPage,ImportJob,FolderNode} from './catalog-client';
import {keyLabel} from './catalog-client';
import {FolderTree} from './folder-tree';
import {NativePlayer} from './native-player';
import {AssetDetail} from './asset-detail';
import {timeLabel} from './demo-data';
import {useWorkbenchLayout,ResizeHandle} from './layout';
import {safeLayout,selectIds,defaultLayout,visibleColumns,safeSort,nextSort,reorderColumn,type SortField,type ColumnId,type Layout} from './workbench-state';
import {ColumnSettings} from './column-settings';
import {PlaylistPicker} from './playlist-picker';
import {FavoriteGroupPicker} from './favorite-group-picker';
import {useAppVersion} from './app-version';
import {CatalogTools} from './catalog-tools';
import {MiniWaveform} from './waveform';
import {BrandMark} from './brand-mark';
import {Settings} from './settings';
import {AccountMenu} from './account-menu';
import {SidebarQuickPanel,type SidebarPanel,type SidebarPanelKind} from './sidebar-quick';
import {SidebarDockFrame,SidebarIconRail,NavGlyph,useSidebarDock,type RailItem} from './sidebar-dock';
import {CatalogContext,type ContextTarget,type LibraryOverview} from './catalog-context';
import {effectiveFolder as searchFolder,effectiveQuery} from './search-scope';
import {addToLayer,pruneLayer} from './layer-tools';
import {ToolsWindow} from './tools-window';
import {ExtSetup,extSetupDone} from './ext-setup';
import {AccountWindow} from './account-window';
import {ErrorBoundary,installCrashHandlers} from './error-boundary';
import {FavoriteChips,TagsIndex} from './saved-views';
import {FavoriteExportBar} from './favorite-export';
import {armedForDrag,armedLabels,getArmed} from './audio-armed';
import {PluginWorkspace} from './plugins/workspace';
import {notify,NoticeStack} from './notices';
import {TaskChip,TaskDrawer} from './task-center';
import {hideFinishedJobs,loadHiddenJobs,pruneHiddenJobs,saveHiddenJobs} from './task-center-state';
import {closestFromTarget} from './dom-target';
import type {ToolPage} from './tool-navigation';
import {MusicFilters,type DurationRange} from './music-filters';
import {usePreferences,type WorkspacePage} from './preferences';
import {beginDragOut,endDragOut,isDragOutBack} from './drag-out';
import './app.css';

const PAGE_SIZE=100;
const pageNames={sound:'音效库',music:'音乐库'};
type Library='sound'|'music';
type View={offset:number;folder:string|null;query:string;format:string;sort:string;favorites:boolean;favoriteGroup:string|null;favoriteUngrouped:boolean;searching:boolean;tag:string|null;historyOnly:boolean;playlistId:string|null;duration:DurationRange;extraTags:string[]};
const emptyView=():View=>({offset:0,folder:null,query:'',format:'全部格式',sort:'name',favorites:false,favoriteGroup:null,favoriteUngrouped:false,searching:false,tag:null,historyOnly:false,playlistId:null,duration:{min:null,max:null},extraTags:[]});
const statusText:Record<string,string>={ready:'可用',missing:'已失联',unavailable:'不可访问',changed:'已变化',error:'读取失败'};
/** 从库中删除预览（与后端 library_tools::RemovalPreview 对齐）。 */
type RemovalPreview={token:string;directories:number;assets:number;bytes:number;favorites:number;tags:number;notes:number;playlists:number;history:number;paths:string[]};
/** 失败提示旁的补救目标：去重定位到哪条素材、所在目录，用于「重新扫描此目录」「从库中删除…」。 */
type Remedy={assetId:string;name:string;folder:string|null};
/** 分类列取「维度:值」形式的标签，没有维度标签时退回到第一个普通标签。 */
function categoryOf(asset:CatalogAsset){
 const values=asset.tags.filter(tag=>/^(流派|曲风|情绪|用途|乐器|人声|分类)[:：]/.test(tag)).map(tag=>tag.replace(/^[^:：]+[:：]/,'').trim()).filter(Boolean);
 return values.length?values:asset.tags.length?[asset.tags[0]]:[];
}
function tagValue(tags:string[],key:string){
 const found=tags.find(tag=>tag.startsWith(key+':')||tag.startsWith(key+'：'));
 return found?found.slice(key.length+1).trim()||'—':'—';
}
function channelLabel(channels:number|null){return channels==null?'—':channels===1?'单声道':channels===2?'立体声':channels===6?'5.1':`${channels} 声道`;}
/** 列表名去掉音频扩展名；格式另有列与详情面板可查，原名保留在悬停提示里。 */
function shortName(name:string){return name.replace(/\.(wav|aif|aiff|flac|mp3|ogg|m4a|aac|wma)$/i,'');}
function Catalog(){
 const appVersion=useAppVersion();
 const [pinsOpen,setPinsOpen]=useState(()=>{try{return localStorage.getItem('sound-workbench-pins-open-v1')==='1';}catch{return false;}});
 useEffect(()=>{try{localStorage.setItem('sound-workbench-pins-open-v1',pinsOpen?'1':'0');}catch{/* 存储不可用不影响展开 */}},[pinsOpen]);
 const native=isTauri(),{preferences,setPreferences}=usePreferences();
 const {layout,setLayout,style}=useWorkbenchLayout(preferences.rememberLayout);
 const {dock,setDock}=useSidebarDock();
 const [workspacePage,setWorkspacePage]=useState<WorkspacePage>(preferences.startPage),[library,setLibrary]=useState<Library>(preferences.startPage==='music'?'music':'sound');
 // 窗口标题与顶栏品牌保持同一写法：SFX TOOLS · 当前页面。
 useEffect(()=>{document.title=`SFX TOOLS · ${pageNames[library]}`;},[library]);
 const shownColumns=visibleColumns(layout,library);
 const [columnMenu,setColumnMenu]=useState<{x:number;y:number}|null>(null);
 const [columnDragId,setColumnDragId]=useState<ColumnId|null>(null);
 /** undefined=未拖拽；null=追加到最右；ColumnId=插到该列之前。 */
 const [columnDropBefore,setColumnDropBefore]=useState<ColumnId|null|undefined>(undefined);
 const columnDrag=useRef<{id:ColumnId;pointer:number;startX:number;active:boolean;dropBefore:ColumnId|null}|null>(null);
 const skipColumnSortUntil=useRef(0);
 const columnDropLast=columnDragId?shownColumns.filter(item=>item.id!==columnDragId).at(-1)?.id??null:null;
 const [playlistMenu,setPlaylistMenu]=useState<{x:number;y:number;ids:string[]}|null>(null);
 const [groupMenu,setGroupMenu]=useState<{x:number;y:number;ids:string[]}|null>(null);
 const [sidebarPanel,setSidebarPanel]=useState<SidebarPanel|null>(null);
 const [context,setContext]=useState<ContextTarget|null>(null),[overview,setOverview]=useState<LibraryOverview>({tags:[],pins:[],playlists:[],history_count:0,favorite_count:0,favorite_ungrouped:0,favorite_groups:[]});
 const [searching,setSearching]=useState(false),[tag,setTag]=useState<string|null>(null),[historyOnly,setHistoryOnly]=useState(false),[playlistId,setPlaylistId]=useState<string|null>(null);
 /** 路径目录的文件夹名筛选：即时过滤，清空恢复完整目录（只影响目录树显示，不影响列表查询）。 */
 const [treeFilter,setTreeFilter]=useState('');
 /** 标签索引页（0.1.34）：true 时主区铺标签网格，点标签才切回列表视图。 */
 const [tagIndex,setTagIndex]=useState(false);
 const [settingsOpen,setSettingsOpen]=useState(false),[managerOpen,setManagerOpen]=useState(()=>new URLSearchParams(location.search).has('manager')),[extSetupOpen,setExtSetupOpen]=useState(()=>new URLSearchParams(location.search).has('extsetup')),[accountOpen,setAccountOpen]=useState(()=>new URLSearchParams(location.search).has('account')),[activeTool,setActiveTool]=useState<ToolPage|null>(null);
 // 首次启动（含新机器）把本机外部程序一次配好；配过就不再打扰，跳过的下次还能补。
 useEffect(()=>{if(!native||extSetupDone())return;setExtSetupOpen(true);},[native]);
 /** 插件工作区窗口（0.1.35）：入口在顶栏「音乐库」右侧，激活可插拔模块后在这里真正干活。 */
 const [pluginOpen,setPluginOpen]=useState(()=>new URLSearchParams(location.search).has('plugin'));
 const [page,setPage]=useState<CatalogPage>({items:[],total:0}),[offset,setOffset]=useState(0),[loadedOffset,setLoadedOffset]=useState(0),[jobs,setJobs]=useState<ImportJob[]>([]);
 const [query,setQuery]=useState(''),[format,setFormat]=useState('全部格式'),[selected,setSelected]=useState<CatalogAsset|null>(null),[selection,setSelection]=useState<string[]>([]);
 const [debouncedQuery,setDebouncedQuery]=useState(''),[sort,setSort]=useState('name'),[favoritesOnly,setFavoritesOnly]=useState(false),[favoriteGroup,setFavoriteGroup]=useState<string|null>(null),[favoriteUngrouped,setFavoriteUngrouped]=useState(false),[loadedKey,setLoadedKey]=useState('');
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[remedy,setRemedy]=useState<Remedy|null>(null),[removal,setRemoval]=useState<{preview:RemovalPreview;assetId:string}|null>(null),[status,setStatus]=useState(native?'本地素材 · 原路径引用':'真实素材需要桌面版');
 const [duration,setDuration]=useState<DurationRange>({min:null,max:null});
 const [extraTags,setExtraTags]=useState<string[]>([]);
 // 「隐藏不可用素材」是列表级过滤：与搜索关键词、格式、收藏等条件同时进入后端查询，避免只在前端遮住当前页。
 const [hideUnavailable,setHideUnavailable]=useState(()=>{try{return localStorage.getItem('sound-workbench-hide-unavailable-v1')==='1';}catch{return false;}});
 useEffect(()=>{try{localStorage.setItem('sound-workbench-hide-unavailable-v1',hideUnavailable?'1':'0');}catch{/* 本地存储不可用时不阻断界面 */}},[hideUnavailable]);
 const [root,setRoot]=useState(''),[confirmedRoot,setConfirmedRoot]=useState(''),[open,setOpen]=useState(false),[trackedId,setTrackedId]=useState(''),[importLibrary,setImportLibrary]=useState<Library>(library);
 // 任务抽屉：默认收起；开合状态与「清空已结束」的隐藏列表都持久化到 localStorage，跨重启保留。
 const [jobsOpen,setJobsOpen]=useState(()=>{try{return localStorage.getItem('sound-workbench-task-drawer-v1')==='1';}catch{return false;}});
 const [hiddenJobs,setHiddenJobs]=useState<string[]>(()=>loadHiddenJobs(typeof localStorage==='undefined'?null:localStorage));
 useEffect(()=>{try{localStorage.setItem('sound-workbench-task-drawer-v1',jobsOpen?'1':'0');}catch{/* 存储不可用不影响任务展示 */}},[jobsOpen]);
 useEffect(()=>{saveHiddenJobs(typeof localStorage==='undefined'?null:localStorage,hiddenJobs);},[hiddenJobs]);
 const removalDialog=useRef<HTMLDialogElement>(null);
 useEffect(()=>{const element=removalDialog.current;if(removal&&!element?.open)element?.showModal();else if(!removal&&element?.open)element.close();},[removal]);
 const [folders,setFolders]=useState<FolderNode[]>([]),[folder,setFolder]=useState<string|null>(null),[dragging,setDragging]=useState(false);
 const views=useRef<Record<Library,View>>({sound:emptyView(),music:emptyView()}),anchor=useRef<string|null>(null),list=useRef<HTMLDivElement>(null);
 const treeStamp=useRef(''),dropHandler=useRef<(paths:string[])=>void>(()=>{}),jobStates=useRef<Record<string,string>>({});
 const lock=useRef(false),dialog=useRef<HTMLDialogElement>(null),search=useRef<HTMLInputElement>(null),generation=useRef(0),alive=useRef(true);
 /** 搜索态世代号：点目录/切页/清空会把未触发的防抖作废，避免刚显示文件夹又被旧输入拉回搜索。 */
 const searchEpoch=useRef(0);
 const activeQuery=effectiveQuery(debouncedQuery,searching);
 const effectiveFolder=searchFolder(folder,debouncedQuery,searching);
 const scopeKey=JSON.stringify([library,effectiveFolder,offset,activeQuery,format,sort,favoritesOnly,favoriteGroup,favoriteUngrouped,tag,historyOnly,playlistId,duration,extraTags,preferences.multilingualSearch,preferences.metadataSearch,hideUnavailable]);
 const scopeRef=useRef(scopeKey);scopeRef.current=scopeKey;
 const pageLoading=scopeKey!==loadedKey,rows=pageLoading?[]:page.items,selectedIds=selection;
 // 列表后台预热（2026-12-15）：当前页可见素材的简化小波形提前排队生成并写入 D:\Apps\sfxtools\waveforms\，
 // 滚动时直接命中持久缓存；后端去重且只在没有前台请求时跑，不会抢正在看的行。
 const pagePreheatKey=rows.filter(item=>item.status==='ready').map(item=>item.id).join(',');
 useEffect(()=>{
  if(!native||!preferences.simpleWaveform||!pagePreheatKey)return;
  const timer=window.setTimeout(()=>{void invoke('waveform_preheat',{ids:pagePreheatKey.split(','),simple:true}).catch(()=>{});},650);
  return()=>clearTimeout(timer);
 },[native,preferences.simpleWaveform,pagePreheatKey]);
 const running=jobs.some(job=>['running','queued','cancelling'].includes(job.status));
 const currentJob=jobs.find(job=>['running','queued','cancelling'].includes(job.status))??jobs.find(job=>job.id===trackedId);
 const liveStatus=currentJob&&['running','queued','cancelling'].includes(currentJob.status)?`${jobLabels[currentJob.status]} · 已处理 ${currentJob.processed} · 新增 ${currentJob.added} · 失败 ${currentJob.failed}`:status;
 const totalAssets=folders.filter(node=>!node.parent).reduce((sum,node)=>sum+node.count,0);
 // 常用路径的颜色同时标到上方路径目录（右击目录树设为常用后选的颜色）。
 const pinsByPath:Record<string,string>={};for(const pin of overview.pins){if(pin.color)pinsByPath[pin.path]=pin.color;}
 const folderInfo=folders.find(node=>node.path===folder);
 const resize=(key:'sidebar'|'inspector'|'wave',value:number)=>setLayout(old=>safeLayout({...old,[key]:value}));
 const toggle=(key:'topCollapsed'|'leftCollapsed'|'bottomCollapsed'|'details')=>setLayout(old=>({...old,[key]:!old[key]}));
 /** 列头拖拽排序：按下时只记录，水平移动超过 6px 才进入拖拽，避免吞掉普通点击排序。 */
 const beginColumnDrag=(event:React.PointerEvent<HTMLTableCellElement>,id:ColumnId)=>{
  if(event.button!==0||closestFromTarget(event.target,'.resize-handle'))return;
  event.currentTarget.setPointerCapture(event.pointerId);
  columnDrag.current={id,pointer:event.pointerId,startX:event.clientX,active:false,dropBefore:id};
  setColumnMenu(null);
 };
 const moveColumnDrag=(event:React.PointerEvent<HTMLTableCellElement>)=>{
  const drag=columnDrag.current;if(!drag||drag.pointer!==event.pointerId)return;
  if(!drag.active&&Math.abs(event.clientX-drag.startX)<6)return;
  if(!drag.active){drag.active=true;setColumnDragId(drag.id);}
  const headers=Array.from(event.currentTarget.parentElement?.querySelectorAll<HTMLTableCellElement>('th[data-column-id]')??[]);
  let before:ColumnId|null=null;
  for(const header of headers){
   const id=header.dataset.columnId as ColumnId|undefined;
   if(!id||id===drag.id)continue;
   const rect=header.getBoundingClientRect();
   if(event.clientX<rect.left+rect.width/2){before=id;break;}
  }
  drag.dropBefore=before;setColumnDropBefore(before);
 };
 const endColumnDrag=(event:React.PointerEvent<HTMLTableCellElement>)=>{
  const drag=columnDrag.current;if(!drag||drag.pointer!==event.pointerId)return;
  columnDrag.current=null;
  if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId);
  setColumnDragId(null);setColumnDropBefore(undefined);
  if(!drag.active)return;
  skipColumnSortUntil.current=Date.now()+250;
  setLayout(old=>reorderColumn(old,drag.id,drag.dropBefore));
 };
 const cancelColumnDrag=()=>{columnDrag.current=null;setColumnDragId(null);setColumnDropBefore(undefined);};
 // 输入即进入搜索态（250ms 防抖）；点目录会先把 searchEpoch +1，尚未触发的旧防抖直接作废。
 useEffect(()=>{const epoch=searchEpoch.current;const timer=setTimeout(()=>{if(epoch!==searchEpoch.current)return;setDebouncedQuery(query);setSearching(query.trim()!=='');setOffset(0);},250);return()=>clearTimeout(timer);},[query]);
 useEffect(()=>{setSelection([]);anchor.current=null;},[scopeKey]);
 const switchPage=(next:WorkspacePage)=>{
  if(next===workspacePage)return;setSidebarPanel(null);setColumnMenu(null);
  views.current[library]={offset,folder,query,format,sort,favorites:favoritesOnly,favoriteGroup,favoriteUngrouped,searching,tag,historyOnly,playlistId,duration,extraTags};setWorkspacePage(next);
  const view=views.current[next];searchEpoch.current++;setLibrary(next);setFolder(view.folder);setQuery(view.query);setDebouncedQuery(view.query);setFormat(view.format);setSort(view.sort);setFavoritesOnly(view.favorites);setFavoriteGroup(view.favoriteGroup);setFavoriteUngrouped(view.favoriteUngrouped);setSearching(view.searching);setTag(view.tag);setHistoryOnly(view.historyOnly);setPlaylistId(view.playlistId);setDuration(view.duration);setExtraTags(view.extraTags);setOffset(view.offset);if(next!==library){setSelected(null);setSelection([]);}treeStamp.current='';
 };
 /** 打开管理窗口；tool 为空表示停在总览。 */
 const openTool=(tool:ToolPage|null)=>{setActiveTool(tool);setManagerOpen(true);};
 /** 播放/拖出/检查失败后就地回读这几条的目录状态：后端已把找不到的文件降级为 missing，这里让列表行立即变灰并保留「已失联」标记。 */
 const syncAssets=async(ids:string[])=>{
  const wanted=[...new Set(ids)].filter(Boolean).slice(0,100);
  if(!native||!wanted.length)return;
  try{
   const items=await invoke<CatalogAsset[]>('catalog_get_items',{ids:wanted});
   if(!alive.current||!items.length)return;
   const byId=new Map(items.map(item=>[item.id,item]));
   setPage(old=>({...old,items:old.items.map(item=>byId.get(item.id)??item)}));
   setSelected(old=>old&&byId.has(old.id)?byId.get(old.id)!:old);
  }catch{/* 回读失败不覆盖原始错误提示；1 秒轮询仍会刷新状态 */}
 };
 /** 播放/拖出失败：错误条上直接给补救入口（重新扫描此目录 / 从库中删除…），并把该行切到失联样式。 */
 const reportFailure=(asset:CatalogAsset,message:string)=>{
  if(!alive.current)return;
  setError(message);
  setRemedy({assetId:asset.id,name:asset.name,folder:parentFolder(asset.path)});
  void syncAssets([asset.id]);
 };
 const audition=(asset:CatalogAsset)=>{void invoke('player_load',{id:asset.id}).catch(e=>reportFailure(asset,String(e)));};
 const choose=(asset:CatalogAsset,event?:{ctrlKey:boolean;metaKey:boolean;shiftKey:boolean})=>{
  const additive=!!event&&(event.ctrlKey||event.metaKey);
  setSelection(old=>selectIds(rows.map(item=>item.id),old,asset.id,anchor.current,additive,!!event?.shiftKey));
  if(!event?.shiftKey)anchor.current=asset.id;
  const same=selected?.id===asset.id;setSelected(asset);
  // 图片#2：选中即试听 / 重新选中同一文件时从头播放；多选与范围选择不触发。
  if(native&&preferences.auditionOnSelect&&asset.status==='ready'&&!additive&&!event?.shiftKey&&(!same||preferences.replaySameFromStart))audition(asset);
 };
 const chooseExternal=(item:CatalogAsset)=>{setSelected(item);setSelection([item.id]);};
 const toggleRowFavorite=(asset:CatalogAsset)=>{void (async()=>{try{const favorite=!asset.favorite;await invoke('catalog_set_favorite',{id:asset.id,favorite});setSelected(old=>old?.id===asset.id?{...old,favorite}:old);await refresh();}catch(e){setError(String(e));}})();};
 const refresh=useCallback(async()=>{
  if(scopeRef.current!==scopeKey)return;const token=++generation.current;
  const [next,nextJobs,nextOverview]=await Promise.all([invoke<CatalogPage>('catalog_list',{offset,limit:PAGE_SIZE,folder:effectiveFolder,query:activeQuery,format:format==='全部格式'?null:format,sort,favoritesOnly,favoriteGroup,favoriteUngrouped,library,tag,historyOnly,playlistId,tags:extraTags.length?extraTags:null,minDuration:duration.min,maxDuration:duration.max,multilingual:preferences.multilingualSearch,metadata:preferences.metadataSearch,readyOnly:hideUnavailable}),invoke<ImportJob[]>('catalog_jobs'),invoke<LibraryOverview>('library_overview',{library})]);
  if(!alive.current||token!==generation.current||scopeRef.current!==scopeKey)return;
  if(offset>0&&next.total<=offset){setOffset(Math.max(0,Math.floor(Math.max(0,next.total-1)/PAGE_SIZE)*PAGE_SIZE));return;}
  setPage(next);setLoadedOffset(offset);setLoadedKey(scopeKey);setJobs(nextJobs);setOverview(nextOverview);
  // 「继续扫描」会复用同一个任务 ID 并重新变为进行中：从隐藏列表剔除，让它重新出现在胶囊/抽屉里。
  setHiddenJobs(old=>pruneHiddenJobs(old,nextJobs));
  const stamp=JSON.stringify([library,nextJobs.map(job=>[job.id,job.status,job.processed,job.updated,job.added])]);
  if(treeStamp.current!==stamp){
   const tree=await invoke<FolderNode[]>('catalog_folders',{library});
   if(!alive.current||token!==generation.current||scopeRef.current!==scopeKey)return;
   setFolders(tree);treeStamp.current=stamp;
  }
  // 任务状态迁移才提示：首次读到的历史任务不弹 toast，避免重启后一次刷出旧结果。
  const seen=jobStates.current;
  for(const job of nextJobs){
   const before=seen[job.id];seen[job.id]=job.status;
   if(!before||before===job.status)continue;
   const place=displayPath(job.root);
   if(job.status==='completed')notify('success','导入完成',`新增 ${job.added} · 更新 ${job.updated}${job.removed?` · 清理 ${job.removed}`:''}${job.library==='music'?' · BPM/调性分析中':''} · ${place}`);
   else if(job.status==='completed_with_errors')notify('warning','导入结束：有文件未导入',`${job.failed} 项未导入 · 可在任务抽屉里继续扫描重试 · ${place}`);
   else if(job.status==='failed'||job.status==='interrupted')notify('error','导入未完成',`${job.failed} 项失败 · ${place}`);
   else if(job.status==='cancelled')notify('warning','导入已取消',place);
  }
  setSelected(old=>old?next.items.find(item=>item.id===old.id)??old:null);
 },[offset,effectiveFolder,activeQuery,format,sort,favoritesOnly,favoriteGroup,favoriteUngrouped,library,tag,historyOnly,playlistId,duration,extraTags,scopeKey,preferences.multilingualSearch,preferences.metadataSearch,hideUnavailable]);
 useEffect(()=>{alive.current=true;return()=>{alive.current=false;generation.current++;};},[]);
 // 2026-12-10：列表 / 播放器整块禁止原生文本选择。之前拖拽多选或从名称起拖时，
 // 浏览器会把单元格文字当成选区，出现蓝色文字框；这里从事件源头拦掉，输入框不受影响。
 // 2026-12-15：selectstart 的 target 可能是文本节点（没有 closest），统一走 closestFromTarget 判空，避免整页崩溃。
 useEffect(()=>{const block=(event:Event)=>{if(closestFromTarget(event.target,'.asset-scroll,.real-player,.statusbar'))event.preventDefault();};document.addEventListener('selectstart',block);return()=>document.removeEventListener('selectstart',block);},[]);
 // 启动时把本机保存的输出设备名送回播放器；设备不存在时后端自动回落系统默认。
 useEffect(()=>{if(!native)return;void invoke('settings_player_set_device',{name:preferences.outputDevice||'default'}).catch(()=>{});},[native,preferences.outputDevice]);
 useEffect(()=>{
  if(!native)return;let stopped=false,timer:number;
  const poll=async()=>{try{await refresh();}catch(e){if(!stopped)setError(String(e));}finally{if(!stopped)timer=window.setTimeout(poll,1000);}};
  void poll();return()=>{stopped=true;generation.current++;clearTimeout(timer);};
 },[native,refresh]);
 useEffect(()=>{
  if(!native)return;let disposed=false,stop:(()=>void)|undefined;
  void getCurrentWebview().onDragDropEvent(event=>{
   if(disposed)return;
   // 拖出素材/选区片段后又拖回本窗口时，系统同样会派发拖入事件；这是「取消拖出」，不是导入文件夹。
   const dragBack=isDragOutBack();
   if(event.payload.type==='enter'||event.payload.type==='over'){if(!dragBack)setDragging(true);}
   else{
    setDragging(false);
    if(event.payload.type==='drop'){
     if(dragBack){setStatus('素材已拖回窗口：按取消拖出处理，未重复导入。');return;}
     dropHandler.current(event.payload.paths);
    }
   }
  }).then(unlisten=>{if(disposed)unlisten();else stop=unlisten;}).catch(e=>{if(!disposed)setError(`文件夹拖入不可用：${String(e)}`);});
  return()=>{disposed=true;stop?.();};
 },[native]);
 useEffect(()=>{const element=dialog.current;if(open&&!element?.open)element?.showModal();else if(!open&&element?.open)element.close();},[open]);
 useEffect(()=>{const handler=(event:KeyboardEvent)=>{if(!open&&!settingsOpen&&!managerOpen&&!accountOpen&&(event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='k'){event.preventDefault();setSidebarPanel(null);setColumnMenu(null);setLayout(old=>({...old,topCollapsed:false}));requestAnimationFrame(()=>search.current?.focus());}};window.addEventListener('keydown',handler);return()=>window.removeEventListener('keydown',handler);},[open,settingsOpen,managerOpen,accountOpen,setLayout]);
 async function action(work:()=>Promise<void>){if(lock.current)return;lock.current=true;setBusy(true);setError('');setRemedy(null);try{await work();}catch(e){if(alive.current)setError(String(e));}finally{lock.current=false;if(alive.current)setBusy(false);}}
 async function validatePath(path:string){setRoot(displayPath(path));setConfirmedRoot('');const checked=await invoke<string>('catalog_preview',{root:path.trim().replace(/^"|"$/g,'')});setConfirmedRoot(checked);}
 const openImport=()=>{setImportLibrary(library);setRoot('');setConfirmedRoot('');setError('');setRemedy(null);setOpen(true);};
 dropHandler.current=paths=>{if(!open&&document.querySelector('dialog[open]')){setStatus('请先完成或关闭当前对话框，再拖入文件夹');return;}if(lock.current){setStatus('当前操作未结束，请稍后再次拖入');return;}if(paths.length!==1){setError('请一次拖入一个素材文件夹。');return;}setImportLibrary(library);setOpen(true);void action(()=>validatePath(paths[0]));};
 const clearViews=()=>{setFavoritesOnly(false);setFavoriteGroup(null);setFavoriteUngrouped(false);setTag(null);setHistoryOnly(false);setPlaylistId(null);setTagIndex(false);setDuration({min:null,max:null});setExtraTags([]);setOffset(0);setSelected(null);};
 /** 退出搜索态但保留输入框文字：点目录树后走这里；重新点 ⌕ 或回车即可回到全局结果。 */
 const stopSearch=()=>{searchEpoch.current++;setSearching(false);};
 /** 彻底清空搜索（清除按钮、切换收藏/历史/标签等视图时用）。 */
 const clearSearch=()=>{searchEpoch.current++;setQuery('');setDebouncedQuery('');setSearching(false);setOffset(0);};
 /** 点 ⌕ 或按回车：用当前输入词立刻进入全局搜索；空词只聚焦输入框。 */
 const runSearch=()=>{searchEpoch.current++;if(!query.trim()){search.current?.focus();return;}setDebouncedQuery(query);setSearching(true);setOffset(0);};
 const selectFolder=(path:string|null)=>{stopSearch();setFolder(path);clearViews();};
 const showCollection=(kind:'favorites'|'tag'|'history'|'playlist',value:string|null=null)=>{clearViews();setFolder(null);clearSearch();if(kind==='favorites')setFavoritesOnly(true);else if(kind==='tag')setTag(value);else if(kind==='history')setHistoryOnly(true);else setPlaylistId(value);};
 const contextChanged=(clearSelection=false)=>{treeStamp.current='';generation.current++;if(clearSelection){setSelected(null);setSelection([]);setFolder(null);}void refresh().catch(e=>setError(String(e)));};
 const contextAssets=(asset:CatalogAsset,event:React.MouseEvent)=>{setColumnMenu(null);event.preventDefault();event.stopPropagation();dragOrigin.current=null;const assets=selection.includes(asset.id)?rows.filter(item=>selection.includes(item.id)):[asset];if(!selection.includes(asset.id))choose(asset);setContext({x:event.clientX,y:event.clientY,assets});};
 const start=()=>action(async()=>{const id=await invoke<string>('catalog_start',{root:confirmedRoot,library:importLibrary});setTrackedId(id);setOpen(false);setStatus(`正在添加至${pageNames[importLibrary]}`);notify('info','已开始添加素材',`${pageNames[importLibrary]} · ${displayPath(confirmedRoot)}`);await refresh();});
 // 2026-12-15：检查入口不再只看「当前目录树选中的文件夹」——优先当前文件夹，其次选中素材所在目录。
 // 只读 stat 并标记缺失/不可访问/已变化，不删除任何记录。
 const checkAvailability=(scopeFolder:string|null)=>action(async()=>{
  const report=await invoke<{checked:number;available:number;missing:number;unavailable:number;changed:number}>('catalog_check_availability',{folder:scopeFolder});
  const issues=report.missing+report.unavailable+report.changed,empty=issues===0;
  const where=scopeFolder?displayPath(scopeFolder):'全部已登记素材';
  setStatus(`检查 ${where}：共 ${report.checked} 条，可用 ${report.available}，缺失 ${report.missing}，不可访问 ${report.unavailable}，变化 ${report.changed}`);
  notify(empty?'success':'warning',empty?'检查完成：全部可用':`检查完成：${issues} 条需复核`,`${where} · 共 ${report.checked} 条 · 可用 ${report.available} · 缺失 ${report.missing} · 不可访问 ${report.unavailable} · 变化 ${report.changed}`);
  if(selected)void syncAssets([selected.id]);
  treeStamp.current='';await refresh();
 });
 /** 失联/不可访问素材的补救入口 1：重新扫描所在目录（文件回来了会恢复可用，确认消失的记录由扫描收尾清理）。 */
 const rescanFolder=(target:string|null)=>action(async()=>{
  if(!target)throw new Error('无法确定素材所在目录，请在左侧目录树中右键文件夹选择「重新扫描此文件夹」。');
  const id=await invoke<string>('catalog_start',{root:target,library});
  setTrackedId(id);setStatus(`正在重新扫描：${displayPath(target)}`);notify('info','已开始重新扫描',displayPath(target));treeStamp.current='';await refresh();
 });
 /** 补救入口 2：先从库中删除（预览关联数量后确认；磁盘文件保留）。 */
 const beginRemoveAsset=(id:string)=>action(async()=>{
  const preview=await invoke<RemovalPreview>('catalog_remove_preview',{ids:[id]});
  if(alive.current)setRemoval({preview,assetId:id});
 });
 const confirmRemove=()=>action(async()=>{
  if(!removal)return;
  const removedId=removal.assetId;
  await invoke('player_control',{action:'stop',value:null}).catch(()=>{});
  const count=await invoke<number>('catalog_remove_commit',{token:removal.preview.token});
  pruneLayer({ids:[removedId]});
  if(!alive.current)return;
  setRemoval(null);setRemedy(null);setError('');
  setSelected(old=>old?.id===removedId?null:old);
  setSelection(old=>old.filter(id=>id!==removedId));
  notify('info','已从库中移除',`${count} 条素材及关联已移除；磁盘文件保留`);
  treeStamp.current='';await refresh();
 });
 const assignOther=()=>action(async()=>{const target:Library=library==='sound'?'music':'sound';const count=await invoke<number>('catalog_assign_library',{ids:selectedIds,library:target});setStatus(`已添加 ${count} 条引用至${pageNames[target]}，源文件保持原位`);notify('success',`已加入${pageNames[target]}`,`${count} 条引用 · 源文件未移动`);treeStamp.current='';await refresh();});
 const keyNavigate=(event:React.KeyboardEvent<HTMLDivElement>)=>{
  if(closestFromTarget(event.target,'input,textarea,select,[role=separator],.mini-waveform'))return;
  if((event.key==='ContextMenu'||event.shiftKey&&event.key==='F10')&&selected){event.preventDefault();const rect=document.getElementById(`asset-${selected.id}`)?.getBoundingClientRect();setContext({x:rect?.left??100,y:rect?.top??150,assets:selection.includes(selected.id)?rows.filter(item=>selection.includes(item.id)):[selected]});return;}
  if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='a'){event.preventDefault();setSelection(rows.map(item=>item.id));return;}
  if(event.key==='Escape'){setSelection([]);return;}
  if((event.ctrlKey||event.metaKey)&&event.shiftKey&&event.key.toLowerCase()==='c'){event.preventDefault();void action(async()=>{const count=await invoke<number>('catalog_copy_paths',{ids:selectedIds});setStatus(`已复制 ${count} 条完整路径`);});return;}
  if(event.altKey&&event.key==='Enter'&&selected){event.preventDefault();void action(async()=>{await invoke('catalog_reveal',{id:selected.id});});return;}
  if(['ArrowUp','ArrowDown','Home','End'].includes(event.key)&&rows.length){event.preventDefault();const current=rows.findIndex(item=>item.id===selected?.id);const next=event.key==='Home'?0:event.key==='End'?rows.length-1:Math.max(0,Math.min(rows.length-1,current+(event.key==='ArrowDown'?1:-1)));choose(rows[next],event);list.current?.focus();requestAnimationFrame(()=>document.getElementById(`asset-${rows[next].id}`)?.scrollIntoView({block:'nearest'}));}
 };
 const dragOutLock=useRef(false),dragOrigin=useRef<{id:string;x:number;y:number;pointer:number;ids:string[]}|null>(null);
 /** 拖出结束后系统还会补一次 click；不吞掉它，多选会在拖完立刻塌成单选，第二次拖出就只剩一条。 */
 const skipClickUntil=useRef(0);
 const dragMove=(event:React.PointerEvent<HTMLTableRowElement>,asset:CatalogAsset)=>{
  const origin=dragOrigin.current;if(!(event.buttons&1)){dragOrigin.current=null;return;}
  if(!origin||origin.id!==asset.id||origin.pointer!==event.pointerId||Math.hypot(event.clientX-origin.x,event.clientY-origin.y)<6)return;
  dragOrigin.current=null;event.preventDefault();if(!native||dragOutLock.current)return;
  // 多选拖出（2026-12-10）：取按下鼠标那一刻的快照整组拖出，只带状态可用的素材。
  // 以前只要组里有一条不可用，整次拖出就被后端判错，看上去就是「两条一起拖不动」。
  const picked=origin.ids.filter(id=>rows.some(item=>item.id===id&&item.status==='ready'));
  const skipped=origin.ids.length-picked.length;
  if(!picked.length){setStatus('所选素材当前都不可用，未拖出。');setError('所选素材都不可用：请先重新扫描或定位后再拖出。');return;}
  dragOutLock.current=true;beginDragOut();document.body.classList.add('is-drag-out');setSelected(asset);setError('');
  const ids=picked;
  const note=(message:string)=>skipped?`${message} · 另有 ${skipped} 条不可用未拖出`:message;
  // 2026-12-15：拖出失败（或后端跳过缺失/不可访问的文件）后回读这几条状态，让列表行立即变灰并给出补救入口。
  const dragFailed=(e:unknown)=>{if(!alive.current)return;setError(String(e));setRemedy({assetId:asset.id,name:asset.name,folder:parentFolder(asset.path)});};
  const settle=(syncIds:string[])=>{if(!alive.current)return;void syncAssets(syncIds);};
  // 图片#2：拖到 DAW 前停止本软件试听，避免与宿主同时占用输出设备。
  if(preferences.stopOnDragToDaw)void invoke('player_control',{action:'stop',value:null}).catch(()=>{});
  // 统一「处理结果」通道（2026-12-15）：反转/单声道分离/距离/效果器/变速的激活结果都带 jobId + 声道索引；
  // 只有单选命中同一素材时才拖处理后的 WAV，未就绪或换了素材就退回原文件，绝不错拖。
  const armedHit=armedForDrag(getArmed(),asset.id,ids);
  if(armedHit&&armedHit.jobId){
   void invoke<string>('catalog_drag_processed',{jobId:armedHit.jobId,index:armedHit.outputIndex}).then(message=>{if(alive.current)setStatus(note(`${armedLabels[armedHit.op]}结果 · ${message}`));}).catch(()=>{
    if(alive.current)setStatus(`${armedLabels[armedHit.op]}结果未就绪，本次拖出为原文件`);
    void invoke<string>('catalog_drag_many',{ids}).then(message=>{if(alive.current)setStatus(note(message));}).catch(dragFailed).finally(()=>{settle(ids);});
   }).finally(()=>{document.body.classList.remove('is-drag-out');dragOutLock.current=false;endDragOut();skipClickUntil.current=Date.now()+250;});
   return;
  }
  void invoke<string>('catalog_drag_many',{ids}).then(message=>{if(alive.current)setStatus(note(message));}).catch(dragFailed).finally(()=>{document.body.classList.remove('is-drag-out');dragOutLock.current=false;endDragOut();skipClickUntil.current=Date.now()+250;settle(ids);});
 };
 const sortState=safeSort(sort);
 /** 单元格内容：所有列都走同一入口，列设置里勾选/隐藏/排序后立即生效。 */
 const renderCell=(id:ColumnId,asset:CatalogAsset,rowIndex:number):React.ReactNode=>{
  switch(id){
   case 'index':return <span className="row-index">{offset+rowIndex+1}</span>;
   case 'name':{
    const bad=asset.status&&asset.status!=='ready',label=statusText[asset.status]??asset.status;
    return <button className="asset-name" tabIndex={-1} title={`${asset.name}\n${displayPath(asset.path)}\n${bad?`${label}${asset.error?' · '+asset.error:''}\n`:''}按住名称拖到目标文件夹以复制`}>
     {bad&&<span className="asset-status-dot" title={`${label}${asset.error?' · '+asset.error:''}`} aria-label={label}>!</span>}
     <strong>{shortName(asset.name)}</strong>
     {bad&&<span className="asset-status-badge" title={`${label}${asset.error?' · '+asset.error:''}`}>{label}</span>}
    </button>;
   }
   case 'wave':return <MiniWaveform asset={asset} onChoose={chooseExternal} simple={preferences.simpleWaveform}/>;
   case 'category':{
    const values=categoryOf(asset);
    if(!values.length)return <span className="cell-empty">—</span>;
    return <span className="cell-tags">{values.slice(0,2).map(value=><span key={value} className="cell-tag" title={value}>{value}</span>)}{values.length>2&&<span className="cell-tag-more" title={values.slice(2).join('、')}>+{values.length-2}</span>}</span>;
   }
   // 5 库内自定义标签列：显示这条素材的标签（SQLite user_metadata.tags），最多显示 2 个，其余折叠为 +N；默认隐藏，可在列设置里开启。
   case 'tags':{
    const values=asset.tags;
    if(!values.length)return <span className="cell-empty">—</span>;
    return <span className="cell-tags" title={values.join('、')}>{values.slice(0,2).map(value=><span key={value} className="cell-tag">{value}</span>)}{values.length>2&&<span className="cell-tag-more" title={values.slice(2).join('、')}>+{values.length-2}</span>}</span>;
   }
   case 'duration':return asset.duration==null?'未知':timeLabel(asset.duration);
   case 'bpm':{
    const manual=tagValue(asset.tags,'BPM');
    if(manual!=='—')return manual;
    if(asset.bpm==null)return <span className="cell-empty">—</span>;
    const low=(asset.bpmConfidence??1)<0.45;
    return <span title={`算法估算 ${asset.bpm.toFixed(1)} BPM · 置信度 ${(asset.bpmConfidence??0).toFixed(2)}${low?' · 低置信，建议人工复核':''}`}>{low?'≈':''}{asset.bpm.toFixed(1)}</span>;
   }
   case 'key':{
    const manual=tagValue(asset.tags,'调性');
    if(manual!=='—')return manual;
    if(!asset.musicalKey)return <span className="cell-empty">—</span>;
    const low=(asset.keyConfidence??1)<0.05;
    return <span title={`算法估算 ${keyLabel(asset.musicalKey)}${asset.keyAlt?` · 次优 ${keyLabel(asset.keyAlt)}`:''} · 置信度 ${(asset.keyConfidence??0).toFixed(3)}${low?' · 低置信，建议人工复核':''}`}>{keyLabel(asset.musicalKey)}{low&&<i className="cell-approx">?</i>}</span>;
   }
   case 'channels':return channelLabel(asset.channels);
   case 'rate':return asset.rate?`${asset.rate/1000} kHz`:'—';
   case 'format':return <span className="format-badge">{asset.format}</span>;
   case 'favorite':return <button className={`row-icon-button row-favorite${asset.favorite?' is-on':''}`} aria-pressed={asset.favorite} aria-label={asset.favorite?'取消收藏':'加入收藏'} title={asset.favorite?'取消收藏':'加入收藏'} onPointerDown={event=>event.stopPropagation()} onClick={event=>{event.stopPropagation();toggleRowFavorite(asset);}}>{asset.favorite?'♥':'♡'}</button>;
   case 'playlist':return <button className="row-icon-button" aria-label={`把 ${shortName(asset.name)} 加入播放列表`} title="加入播放列表" onPointerDown={event=>event.stopPropagation()} onClick={event=>{const rect=event.currentTarget.getBoundingClientRect();event.stopPropagation();setPlaylistMenu({x:rect.right,y:rect.bottom,ids:selection.includes(asset.id)&&selection.length?selection:[asset.id]});}}>≡</button>;
   default:return null;
  }
 };
 /** 展开态 2×3 网格、浮动展开态图标网格、折叠态纯图标条共用同一套导航行为。 */
 const showAll=()=>{setSidebarPanel(null);selectFolder(null);clearSearch();setFormat('全部格式');};
 const showFavorites=()=>{setSidebarPanel(null);showCollection('favorites');};
 /** 标签页（0.1.34）：先给索引，点某个标签才筛到列表；和历史页同一层次，不再是小弹窗。 */
 const showTagsIndex=()=>{setSidebarPanel(null);clearViews();setFolder(null);clearSearch();setTagIndex(true);};
 const showHistory=()=>{setSidebarPanel(null);showCollection('history');};
 const selectFavoriteGroup=(group:string|null,ungrouped:boolean)=>{setSidebarPanel(null);setFavoritesOnly(true);setFavoriteGroup(group);setFavoriteUngrouped(ungrouped);setOffset(0);};
 const toggleJobs=()=>{setSidebarPanel(null);setJobsOpen(value=>!value);};
 const openKind=(kind:SidebarPanelKind,event:React.MouseEvent<HTMLButtonElement>)=>{const rect=event.currentTarget.getBoundingClientRect();setSidebarPanel(old=>old?.kind===kind?null:{kind,x:rect.right+6,y:rect.top});};
 const railItems:RailItem[]=[
  {id:'favorites',label:'收藏',glyph:'favorites',active:favoritesOnly,onClick:event=>openKind('favorites',event)},
  {id:'tags',label:'标签',glyph:'tags',active:!!tag,onClick:event=>openKind('tags',event)},
  {id:'history',label:'试听历史',glyph:'history',active:historyOnly,onClick:showHistory},
  {id:'playlists',label:'播放列表',glyph:'playlists',active:!!playlistId,onClick:event=>openKind('playlists',event)}
 ];
 const railExtra:RailItem[]=[
  {id:'all',label:'全部素材',glyph:'all',active:!folder&&!favoritesOnly&&!tag&&!historyOnly&&!playlistId,onClick:showAll},
  {id:'jobs',label:`任务 · ${jobs.length}项`,glyph:'jobs',active:jobsOpen,onClick:toggleJobs}
 ];
 // 播放器只常驻底部：底部 / 左侧栏 / 独立浮窗 三个落位按钮与功能已在 0.1.51 删除。
 const playerPanel=<NativePlayer selected={selected} collapsed={layout.bottomCollapsed} onToggle={()=>toggle('bottomCollapsed')} defaultVolume={preferences.volume} stopOnDragToDaw={preferences.stopOnDragToDaw} onUnavailable={id=>void syncAssets([id])}/>;
 // 收藏导出条随收藏范围与收藏计数变化而重建，确保目标文件夹记忆和范围条数始终对应当前收藏页。
 const favoriteExportKey=`${library}|${favoriteGroup??''}|${favoriteUngrouped?'u':'g'}|${overview.favorite_count}|${overview.favorite_ungrouped}|${overview.favorite_groups.map(item=>`${item.name}=${item.count}`).join(',')}`;
 // 「检查此目录可用性」的作用域：左侧目录树选中的文件夹优先，否则用当前选中素材所在的目录。
 const checkFolder=folder??(selected?parentFolder(selected.path):null);
 // 导入任务改为状态栏胶囊 + 抽屉（task-center.tsx），不再有常驻浮窗。
 // 目录树行高由偏好决定（紧凑 24 / 标准 28），用 CSS 变量注入根节点，避免改 CSS 默认值影响旧存档。
 return <div className={`app-shell catalog-shell workspace-v2 wave-${preferences.waveColor}`} style={{...style,'--tree-row':preferences.treeDensity==='standard'?'28px':'24px'} as React.CSSProperties} onPointerDownCapture={()=>{if(native&&!document.hasFocus())void getCurrentWindow().setFocus();}}>
  {dragging&&<div className="folder-drop-overlay"><strong>松开以检查素材文件夹</strong><span>添加至{pageNames[library]} · 确认后才导入</span></div>}
  <header className={`workspace-header ${layout.topCollapsed?'is-collapsed':''}`}>
   <div className="workspace-navigation"><div className="compact-brand"><BrandMark/></div><nav aria-label="工作台页面">{(['sound','music'] as WorkspacePage[]).map(item=><button key={item} aria-current={workspacePage===item?'page':undefined} onClick={()=>switchPage(item)}>{pageNames[item]}</button>)}<button className="workspace-plugin-entry" aria-haspopup="dialog" aria-expanded={pluginOpen} title="插件工作区：AAF／OMF 导入、PT 叠层探测、批量导出预览（只读）" onClick={()=>setPluginOpen(true)}>扩展</button></nav><div className="header-actions"><AccountMenu native={native} onManage={()=>setAccountOpen(true)} notify={setStatus}/><button className="header-manage" onClick={()=>{setActiveTool(null);setManagerOpen(true);}}>管理</button><button onClick={()=>setSettingsOpen(true)} title="设置" aria-label="打开设置">⚙<span>设置</span></button><button aria-label={layout.topCollapsed?'展开顶栏':'折叠顶栏'} aria-expanded={!layout.topCollapsed} onClick={()=>toggle('topCollapsed')}>{layout.topCollapsed?'⌄':'⌃'}</button></div></div>
   {!layout.topCollapsed&&<div className="workspace-commandbar"><button className="add-source" disabled={!native||busy||running} onClick={openImport}>＋ 添加{pageNames[library]==='音乐库'?'音乐':'音效'}</button><div className={`top-search${query.trim()&&!searching?' is-idle':''}`}><button type="button" className="search-run" aria-label="在全部素材中搜索" title={query.trim()&&!searching?'已退出搜索：点此或按回车，在全部素材中重新搜索':'在全部素材中搜索（不受当前文件夹限制）'} onClick={runSearch}>⌕</button><button className="search-toggle" aria-pressed={preferences.multilingualSearch} title="跨语言搜索：输一种语言，同时搜中/英/日/韩；公式与分类搜索不受影响" onClick={()=>setPreferences(old=>({...old,multilingualSearch:!old.multilingualSearch}))}>跨语言</button><button className="search-toggle" aria-pressed={preferences.metadataSearch} title="含元数据：搜索时一并匹配 WAV 内嵌的 BWF / iXML 描述、场景、备注、关键词、分类与许可证等；关闭后仍搜索文件名与库内标签，只排除内嵌元数据。此开关与设置 > 音效库联动，改动会保存" onClick={()=>setPreferences(old=>({...old,metadataSearch:!old.metadataSearch}))}>含元数据</button><input ref={search} aria-label={preferences.metadataSearch?'搜索素材名称、路径、标签和内嵌元数据':'搜索素材名称和标签'} placeholder={preferences.metadataSearch?`搜索${pageNames[library]}名称、路径、标签、元数据…`:`搜索${pageNames[library]}名称、标签…`} value={query} maxLength={1024} onChange={event=>setQuery(event.target.value)} onKeyDown={event=>{if(event.key==='Enter'){event.preventDefault();runSearch();}}}/>{query?<button aria-label="清除搜索" onClick={clearSearch}>×</button>:<kbd>Ctrl K</kbd>}</div></div>}
  </header>
  {error&&<div className="catalog-error shell-error" role="alert"><span className="shell-error-text">{error}</span><span className="shell-error-actions">{remedy&&<><button disabled={!native||busy||!remedy.folder} title={remedy.folder?`重新扫描 ${displayPath(remedy.folder)}：文件回来了会恢复可用，确认消失的记录会在扫描收尾时清理`:'无法确定素材所在目录'} onClick={()=>void rescanFolder(remedy.folder)}>重新扫描此目录</button><button disabled={!native||busy} title="只从两库删除这条记录及其收藏/标签/备注/历史关联；磁盘文件保留" onClick={()=>void beginRemoveAsset(remedy.assetId)}>从库中删除…</button></>}<button onClick={()=>{setError('');setRemedy(null);}} aria-label="关闭错误提示">×</button></span></div>}
  <div className="workspace">
   <SidebarDockFrame dock={dock} onChange={setDock} collapsed={layout.leftCollapsed}>
    {({floating,toggleDock})=>layout.leftCollapsed
     ?<SidebarIconRail items={railItems} extra={railExtra} onExpand={()=>toggle('leftCollapsed')} floating={floating} toggleDock={toggleDock}/>
     :<>
      <aside className="sidebar">
       <nav className="sidebar-shortcuts is-compact" aria-label="素材导航">
        <button className={favoritesOnly?'active':''} aria-current={favoritesOnly?'page':undefined} title={`收藏 · ${overview.favorite_count}条`} aria-label={`打开收藏页，${overview.favorite_count}条`} onClick={showFavorites}><NavGlyph id="favorites"/></button>
        <button className={historyOnly?'active':''} aria-current={historyOnly?'page':undefined} title={`试听历史 · ${overview.history_count}条`} aria-label={`打开试听历史页，${overview.history_count}条`} onClick={showHistory}><NavGlyph id="history"/></button>
        <button className={tag||tagIndex?'active':''} aria-current={tag||tagIndex?'page':undefined} title={`标签 · ${overview.tags.length}项`} aria-label={`打开标签页，${overview.tags.length}项`} onClick={showTagsIndex}><NavGlyph id="tags"/></button>
       </nav>
       <div className="sidebar-label tree-label"><span>路径目录</span><button type="button" className="tree-all" title={`全部条目 · ${totalAssets}条`} onClick={showAll}>全部 {totalAssets}</button></div>
       <label className="tree-filter" title="按文件夹名筛选路径目录，即时过滤；清空或点 × 恢复完整目录">
        <span aria-hidden="true">⌕</span>
        <input type="text" value={treeFilter} placeholder="筛选文件夹…" aria-label="按文件夹名筛选路径目录" onChange={event=>setTreeFilter(event.target.value)} onKeyDown={event=>{if(event.key==='Escape'){setTreeFilter('');event.currentTarget.blur();}}}/>
        {treeFilter&&<button type="button" aria-label="清空文件夹筛选" onClick={()=>setTreeFilter('')}>×</button>}
       </label>
       <FolderTree nodes={folders} selected={folder} pinColors={pinsByPath} filter={treeFilter} searching={searching} onContext={(path,event)=>setContext({x:event.clientX,y:event.clientY,folder:path})} onSelect={selectFolder}/>
       <div className={`sidebar-pins${pinsOpen?' is-open':''}`}><button className="pins-toggle" aria-expanded={pinsOpen} aria-controls="sidebar-pin-list" onClick={()=>setPinsOpen(value=>!value)} title={pinsOpen?'收起常用路径':'展开常用路径'}><span className="pins-toggle-label">常用路径</span><b>{overview.pins.length}</b><span className="pins-toggle-caret" aria-hidden="true">{pinsOpen?'⌄':'⌃'}</span></button>{pinsOpen&&<div className="pins-list" id="sidebar-pin-list" role="list">{overview.pins.map(item=>{const name=displayPath(item.path).split(/[\\/]/).filter(Boolean).at(-1)??item.path;return <div key={item.path} role="listitem" className={`pins-row${folder===item.path?' selected':''}`} onContextMenu={event=>{event.preventDefault();event.stopPropagation();setContext({x:event.clientX,y:event.clientY,folder:item.path});}}><span className="pin-dot" data-color={item.color??'none'} aria-hidden="true"/><button className="pins-select" title={displayPath(item.path)} aria-current={folder===item.path?'location':undefined} onClick={()=>{setSidebarPanel(null);selectFolder(item.path);}}>{name}</button></div>;})}{!overview.pins.length&&<p className="pins-empty">右击目录树中的文件夹，设为常用后可标颜色。</p>}</div>}</div>
       <p className="sidebar-footnote">拖入文件夹添加 · 原路径引用</p>
      </aside>
      {!floating&&<ResizeHandle label="侧栏宽度" value={layout.sidebar} onChange={value=>resize('sidebar',value)}/>}
     </>}
   </SidebarDockFrame>
   <main className="browser">
     <div className="library-strip"><div><h1>{tagIndex?'标签':favoritesOnly?(favoriteUngrouped?'收藏 · 未分组':favoriteGroup?`收藏 · ${favoriteGroup}`:'收藏'):historyOnly?'试听历史':tag?`标签 · ${tag}`:playlistId?overview.playlists.find(item=>item.id===playlistId)?.name??'播放列表':activeQuery.trim()?'全局搜索':folderInfo?.name??pageNames[library]}</h1><span>{tagIndex?`${overview.tags.length} 个标签`:`${page.total} 条`}</span>{hideUnavailable&&!tagIndex&&<span className="hide-unavailable-badge" title="当前列表已排除文件缺失、不可访问、已变化和读取失败的素材">仅显示可用素材</span>}{folder&&<button title={displayPath(folder)} onClick={()=>selectFolder(null)}>返回全部位置</button>}</div><div className="library-filters"><select aria-label="格式筛选" value={format} onChange={event=>{setFormat(event.target.value);setOffset(0);}}>{['全部格式','WAV','AIFF','FLAC','MP3','M4A'].map(item=><option key={item}>{item}</option>)}</select><select aria-label="排序方式" value={safeSort(sort).field} onChange={event=>{setSort(event.target.value);setOffset(0);}}><option value="name">名称排序</option><option value="duration">时长排序</option><option value="rate">采样率排序</option></select><button title="列显示、隐藏与顺序" aria-haspopup="dialog" onClick={event=>{const rect=event.currentTarget.getBoundingClientRect();setSidebarPanel(null);setPlaylistMenu(null);setContext(null);setColumnMenu({x:rect.left,y:rect.bottom});}}>列设置</button><button title={checkFolder?`检查 ${displayPath(checkFolder)} 下的素材是否仍可访问：只标记缺失、不可访问、变化，不删除记录`:'先在左侧目录树选择文件夹，或选中一条素材，再检查它所在目录'} disabled={!native||busy||!checkFolder} onClick={()=>void checkAvailability(checkFolder)}>检查此目录可用性</button><button title="刷新当前素材列表" disabled={!native||busy} onClick={()=>void action(refresh)}>刷新</button></div></div>
     {tagIndex&&<TagsIndex tags={overview.tags} active={null} busy={busy} onPick={name=>{if(!name)return;setTagIndex(false);setTag(name);setOffset(0);setSelected(null);}}/>}
     {favoritesOnly&&<FavoriteChips groups={overview.favorite_groups} active={favoriteGroup} ungrouped={favoriteUngrouped} onPick={selectFavoriteGroup}/>}
     {favoritesOnly&&<FavoriteExportBar key={favoriteExportKey} native={native} library={library} group={favoriteGroup} ungrouped={favoriteUngrouped} busy={busy} run={action} onStatus={setStatus} onNotice={notify}/>}
     {library==='music'&&<MusicFilters native={native} selected={selected} tags={overview.tags} filter={tag} filters={extraTags} duration={duration} templates={preferences.filterTemplates} onFilter={value=>{setTag(value);setTagIndex(false);setOffset(0);}} onFilters={value=>{setExtraTags(value);setOffset(0);}} onDuration={value=>{setDuration(value);setOffset(0);}} onChanged={contextChanged}/>}{!tagIndex&&<><div className="selection-tools"><button disabled={selectedIds.length!==1} onClick={()=>openTool('ucs')}>UCS建议</button><button disabled={!selectedIds.length} aria-haspopup="dialog" title="把所选素材放入收藏分组；设分组会同时加入收藏" onClick={event=>{const rect=event.currentTarget.getBoundingClientRect();setGroupMenu({x:rect.right,y:rect.bottom,ids:selectedIds});}}>收藏分组</button><button disabled={!selectedIds.length} onClick={()=>openTool('convert')}>导出 / 转换</button><button className={`hide-unavailable${hideUnavailable?' is-on':''}`} aria-pressed={hideUnavailable} title="开启后与搜索关键词、格式、收藏等条件一起生效，只列出状态为可用的素材" onClick={()=>{setHideUnavailable(value=>!value);setOffset(0);}}>{hideUnavailable?'显示不可用素材':'隐藏不可用素材'}</button><CatalogTools selected={selected} ids={selectedIds} native={native} busy={busy} action={action} refresh={refresh} notify={setStatus} onRelocated={()=>{treeStamp.current='';setSelected(null);setSelection([]);setFolder(null);setOffset(0);}}/><button disabled={!native||busy||!selectedIds.length} onClick={()=>void assignOther()}>加入{pageNames[library==='sound'?'music':'sound']}</button></div>
     <div ref={list} onKeyDown={keyNavigate} className="asset-scroll" tabIndex={0} role="region" aria-label={`${pageNames[library]}素材列表`} aria-busy={pageLoading}>
      <table style={{tableLayout:'fixed',minWidth:shownColumns.reduce((sum,column)=>sum+layout.columns[column.widthIndex],0)}}>
       <colgroup>{shownColumns.map(column=><col key={column.id} style={{width:layout.columns[column.widthIndex]}}/>)}</colgroup>
       <thead onClickCapture={event=>{if(Date.now()<skipColumnSortUntil.current){event.preventDefault();event.stopPropagation();}}} onContextMenu={event=>{event.preventDefault();event.stopPropagation();setSidebarPanel(null);setPlaylistMenu(null);setContext(null);setColumnMenu({x:event.clientX,y:event.clientY});}} onKeyDown={event=>{if(event.key==='ContextMenu'||event.shiftKey&&event.key==='F10'){event.preventDefault();event.stopPropagation();const rect=(event.target as HTMLElement).getBoundingClientRect();setSidebarPanel(null);setPlaylistMenu(null);setContext(null);setColumnMenu({x:rect.left,y:rect.bottom});}}}>
        <tr>{shownColumns.map(column=>{
         const sortable=column.sortable===true,active=sortable&&sortState.field===column.id;
         const narrow=column.id==='index'||column.id==='favorite'||column.id==='playlist';
         const dragging=columnDragId===column.id,dropBefore=columnDragId!==null&&columnDropBefore===column.id,dropAfter=columnDragId!==null&&columnDropBefore===null&&columnDropLast===column.id;
         return <th key={column.id} data-column-id={column.id} tabIndex={0} title={sortable?'拖动调整列顺序；点击切换升/降序；右键设置列显示与隐藏':'拖动调整列顺序；右键设置列显示与隐藏'} aria-haspopup="dialog" aria-grabbed={dragging} aria-sort={active?(sortState.dir==='asc'?'ascending':'descending'):undefined} className={`${sortable?'is-sortable':''}${narrow?' is-narrow':''}${active?' is-sorted':''}${dragging?' is-column-dragging':''}${dropBefore?' is-column-drop-before':''}${dropAfter?' is-column-drop-after':''}`} onPointerDown={event=>beginColumnDrag(event,column.id)} onPointerMove={moveColumnDrag} onPointerUp={endColumnDrag} onPointerCancel={cancelColumnDrag} onClick={sortable?()=>{if(Date.now()<skipColumnSortUntil.current)return;setSort(nextSort(sortState,column.id as SortField));setOffset(0);}:undefined}>
          {column.label}{active&&<span className="sort-arrow" aria-hidden="true">{sortState.dir==='asc'?'▲':'▼'}</span>}
          <ResizeHandle label={`${column.label}列宽`} value={layout.columns[column.widthIndex]} onChange={value=>setLayout(old=>safeLayout({...old,columns:old.columns.map((width,index)=>index===column.widthIndex?value:width)}))}/>
         </th>;
        })}</tr>
       </thead>
       <tbody>{rows.map((asset,rowIndex)=><tr id={`asset-${asset.id}`} key={asset.id} className={[native&&asset.status==='ready'?'is-draggable':'',asset.status&&asset.status!=='ready'?'is-unavailable':''].filter(Boolean).join(' ')||undefined} onContextMenu={event=>contextAssets(asset,event)} draggable={false} onDragStart={event=>event.preventDefault()} onPointerDown={event=>{if(native&&event.isPrimary&&event.button===0){window.getSelection()?.removeAllRanges();const ids=selection.includes(asset.id)&&selection.length>1?selection:[asset.id];dragOrigin.current={id:asset.id,x:event.clientX,y:event.clientY,pointer:event.pointerId,ids};}}} onPointerMove={event=>dragMove(event,asset)} onPointerUp={()=>{dragOrigin.current=null;document.body.classList.remove('is-drag-out');}} onPointerCancel={()=>{dragOrigin.current=null;document.body.classList.remove('is-drag-out');}} onPointerLeave={()=>{dragOrigin.current=null;}} aria-selected={selection.includes(asset.id)} onClick={event=>{if(Date.now()<skipClickUntil.current)return;choose(asset,event);}}>{shownColumns.map(column=><td key={column.id} className={column.id==='wave'?'waveform-cell':['duration','rate','bpm','channels','index'].includes(column.id)?'mono':['favorite','playlist'].includes(column.id)?'is-narrow':''}>{renderCell(column.id,asset,rowIndex)}</td>)}</tr>)}</tbody>
      </table>{!rows.length&&<div className="empty-state"><h2>{pageLoading?'正在读取素材…':searching&&query.trim()||format!=='全部格式'||favoritesOnly||tag||historyOnly||playlistId||extraTags.length||duration.min!==null||duration.max!==null?'没有匹配素材':`添加你的${library==='music'?'音乐':'音效'}素材`}</h2><p>{favoritesOnly||tag||historyOnly||playlistId||extraTags.length||duration.min!==null||duration.max!==null?'当前筛选下没有素材，可切换视图或清除筛选。':library==='music'?'可添加音乐文件夹，或从音效库把已选素材加入音乐库。':'选择文件夹后，只读扫描WAV、AIFF、FLAC、MP3、M4A。'}</p><button disabled={!native||busy||running} onClick={openImport}>添加素材文件夹</button></div>}</div>
     <div className="list-footer"><span>{rows.length} 条可见 / 共 {page.total} 条</span><div className="pager"><button aria-label="上一页" disabled={offset===0||busy||pageLoading} onClick={()=>{setOffset(Math.max(0,offset-PAGE_SIZE));setSelected(null);}}>‹</button><span>{Math.floor(loadedOffset/PAGE_SIZE)+1} / {Math.max(1,Math.ceil(page.total/PAGE_SIZE))}</span><button aria-label="下一页" disabled={offset+PAGE_SIZE>=page.total||busy||pageLoading} onClick={()=>{setOffset(offset+PAGE_SIZE);setSelected(null);}}>›</button></div></div></>}
   </main>
   {layout.details?<><ResizeHandle label="详情宽度" value={layout.inspector} reverse onChange={value=>resize('inspector',value)}/><aside className="inspector">{selected?<AssetDetail key={selected.id} asset={selected} library={library} groups={overview.favorite_groups.map(item=>item.name)} onCollapse={()=>toggle('details')} onChanged={patch=>{setSelected(old=>old?.id===selected.id?{...old,...patch}:old);void action(refresh);}} onRemoved={()=>{const removedId=selected.id;setSelected(null);setSelection(old=>old.filter(id=>id!==removedId));treeStamp.current='';void action(refresh);}}/>:<div className="inspector-empty"><div className="panel-heading"><span>素材详情</span><button onClick={()=>toggle('details')} aria-label="折叠右侧详情栏">›</button></div><div className="panel-empty-state"><span className="panel-empty-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M3 12h2m3-5v10m4-14v18m4-13v8m4-5v2"/></svg></span><strong>未选择素材</strong><p>在列表中点选一条素材，这里会显示文件信息、收藏与分组、标签。</p></div></div>}</aside></>:<aside className="panel-rail right-rail"><button onClick={()=>toggle('details')} aria-label="展开右侧详情栏">‹</button><span>详情</span></aside>}
  </div>
  <TaskDrawer jobs={jobs} hide={new Set(hiddenJobs)} open={jobsOpen} busy={busy} onClose={()=>setJobsOpen(false)}
   onCancel={id=>void action(async()=>{await invoke('catalog_cancel',{id});setStatus('已请求取消扫描');notify('warning','已请求取消扫描','正在处理的文件会跑完再停。');await refresh();})}
   onResume={job=>void action(async()=>{const recovering=resumable(job);const id=await invoke<string>(recovering?'catalog_resume':'catalog_start',recovering?{id:job.id}:{root:job.root,library:job.library??'sound'});setTrackedId(id);setStatus('扫描已启动');await refresh();})}
   onReveal={path=>void invoke('reveal_folder',{path}).catch(e=>notify('error','无法打开目录',String(e)))}
   onClearDone={()=>setHiddenJobs(old=>hideFinishedJobs(old,jobs))}/>
  {!layout.bottomCollapsed&&<ResizeHandle label="波形高度" value={layout.wave} axis="y" reverse onChange={value=>resize('wave',value)}/>}
  {playerPanel}
  <footer className="statusbar"><span role="status" aria-live="polite">{liveStatus}</span><span className="status-hint">Space 播放 / 暂停 · 波形上拖动选择片段，单击定位 · Ctrl+左键在选区内拖拽拖出临时片段</span><span className="status-version" title="当前构建版本，与 EXE 文件属性里的产品版本一致">音效管理 | v{appVersion||'—'}</span><TaskChip jobs={jobs} hide={new Set(hiddenJobs)} open={jobsOpen} onToggle={()=>setJobsOpen(value=>!value)}/></footer>
  <dialog ref={dialog} onCancel={event=>{if(busy)event.preventDefault();else setOpen(false);}} onClose={()=>setOpen(false)} aria-labelledby="catalog-dialog-title"><div className="dialog-heading"><h2 id="catalog-dialog-title">添加至{pageNames[importLibrary]}</h2><button disabled={busy} aria-label="关闭添加素材" onClick={()=>setOpen(false)}>×</button></div><p>选择文件夹、填写原路径或将文件夹拖入窗口。音频仍保存在原位置。</p><label className="import-label">素材文件夹<input value={root} onChange={event=>{setRoot(event.target.value);setConfirmedRoot('');}} disabled={busy} placeholder="D:\声音素材"/></label><button className="choose-folder" disabled={busy||!native} onClick={()=>void action(async()=>{const chosen=await invoke<string|null>('catalog_pick_folder',{initial:root||null});if(chosen)await validatePath(chosen);})}>选择文件夹…</button>{confirmedRoot&&<div className="import-preview"><strong>目录可读取</strong><p className="job-path">{displayPath(confirmedRoot)}</p><p>将登记至{pageNames[importLibrary]}，不会复制源音频。</p></div>}{error&&<p className="asset-error">{error}</p>}<div className="dialog-actions"><button disabled={!root.trim()||busy} onClick={()=>void action(()=>validatePath(root))}>{busy?'处理中…':'检查目录'}</button><button className="primary" disabled={!confirmedRoot||busy||running} onClick={()=>void start()}>开始添加</button></div></dialog>
  <dialog ref={removalDialog} className="operation-dialog" onCancel={event=>{event.preventDefault();if(!busy)setRemoval(null);}} onClose={()=>{if(!busy)setRemoval(null);}} aria-labelledby="catalog-remove-title">
   <div className="dialog-heading"><h2 id="catalog-remove-title">从库中删除</h2><button disabled={busy} onClick={()=>setRemoval(null)} aria-label="关闭删除确认">×</button></div>
   {removal&&<><p className="operation-path">{displayPath(removal.preview.paths[0]??'')}</p><p className="danger-copy">将从两库移除这条素材记录及其收藏 {removal.preview.favorites}、标签、备注 {removal.preview.notes}、播放列表 {removal.preview.playlists}、试听历史 {removal.preview.history} 关联；不可恢复。磁盘文件保留。</p></>}
   <div className="dialog-actions"><button disabled={busy} onClick={()=>setRemoval(null)}>取消</button><button className="danger-button" disabled={busy} onClick={()=>void confirmRemove()}>{busy?'处理中…':'确认从库中删除'}</button></div>
  </dialog>
  {columnMenu&&<ColumnSettings x={columnMenu.x} y={columnMenu.y} layout={layout} library={library} onChange={setLayout} onClose={()=>setColumnMenu(null)}/>}
  {playlistMenu&&<PlaylistPicker x={playlistMenu.x} y={playlistMenu.y} ids={playlistMenu.ids} library={library} playlists={overview.playlists} onClose={()=>setPlaylistMenu(null)} onDone={()=>{treeStamp.current='';void refresh();}} notify={setStatus}/>}
  {groupMenu&&<FavoriteGroupPicker x={groupMenu.x} y={groupMenu.y} ids={groupMenu.ids} groups={overview.favorite_groups} onClose={()=>setGroupMenu(null)} onDone={()=>{treeStamp.current='';void refresh();}} notify={setStatus}/>}
  {sidebarPanel&&<SidebarQuickPanel key={sidebarPanel.kind} panel={sidebarPanel} overview={overview} onClose={()=>setSidebarPanel(null)} onSelect={(kind,id)=>{setSidebarPanel(null);if(kind==='favorites'){if(id==='__all__')showFavorites();else if(id==='__ungrouped__')selectFavoriteGroup(null,true);else selectFavoriteGroup(id,false);}else showCollection(kind==='tags'?'tag':'playlist',id);}}/>}
  <CatalogContext target={context} library={library} overview={overview} onClose={()=>setContext(null)} onChanged={contextChanged} notify={setStatus} onFavoriteGroup={(assets,x,y)=>setGroupMenu({x:x+14,y:y+14,ids:assets.map(asset=>asset.id)})} onLayer={(assets,scatter)=>{try{const result=addToLayer(assets,scatter);setStatus(`已添加 ${result.added} 个叠层片段，跳过 ${result.skipped} 个（需可用且时长已知）`);openTool('layer');}catch(e){setError(String(e));}}}/>
  <Settings open={settingsOpen} onClose={()=>setSettingsOpen(false)} value={preferences} onChange={setPreferences} onResetLayout={()=>setLayout(defaultLayout)} library={library} folder={folder} native={native} onOpenTool={tool=>{setSettingsOpen(false);openTool(tool);}}/>
  <ExtSetup open={extSetupOpen} onClose={()=>setExtSetupOpen(false)} native={native}/>
 <ToolsWindow open={managerOpen} onClose={()=>setManagerOpen(false)} native={native} ids={selectedIds} selected={selected} library={library} tool={activeTool} onTool={setActiveTool}
   onPick={asset=>choose(asset)} onChanged={contextChanged} onCheck={()=>void checkAvailability(null)} onJobs={()=>{setManagerOpen(false);setJobsOpen(true);}} onAccount={()=>{setManagerOpen(false);setAccountOpen(true);}} onExtSetup={()=>{setManagerOpen(false);setExtSetupOpen(true);}} busy={busy||running}/>
  <AccountWindow native={native} open={accountOpen} onClose={()=>setAccountOpen(false)}/>
  <PluginWorkspace native={native} open={pluginOpen} onClose={()=>setPluginOpen(false)} flags={{sfx_aaf_import:preferences.pluginAafImport,sfx_pt_overlay:preferences.pluginPtOverlay,sfx_pt_bouncer:preferences.pluginPtBouncer}}/>
  <NoticeStack/>
 </div>;
}
installCrashHandlers();
createRoot(document.getElementById('root')!).render(<React.StrictMode><ErrorBoundary><Catalog/></ErrorBoundary></React.StrictMode>);
