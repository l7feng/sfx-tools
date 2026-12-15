import {useEffect,useState} from 'react';
import {defaultMusicFilterTemplates,safeMusicFilterTemplates,type MusicFilterTemplates} from './music-filter-defaults.ts';
export type WorkspacePage='sound'|'music';
export type Preferences={
 startPage:WorkspacePage;
 volume:number;
 /** 2026-12-14 一次性迁移标记：旧存档首次加载时把音量抬到 80；之后用户手动调整保持。 */
 volumeMigratedTo80:boolean;
 waveColor:'blue'|'white';
 rememberLayout:boolean;
 /** 搜索一种语言时同时命中中/英/日词表；公式与分类筛选不受影响。 */
 multilingualSearch:boolean;
 /** 搜索一并匹配 WAV/BWF 内嵌的 bext / iXML 字段；搜索栏「含元数据」按钮与设置页联动，改动写回偏好。关闭时仍搜文件名与库内自定义标签，只排除内嵌元数据。 */
 metadataSearch:boolean;
 /** 列表小波形把整条音频压成一条单色包络（不分声道、峰值密度更低），并复用缓存减少重复解码。 */
 simpleWaveform:boolean;
 auditionOnSelect:boolean;
 replaySameFromStart:boolean;
 stopOnDragToDaw:boolean;
 /** 可插拔模块开关：默认全关，由 Cargo feature 与设置页双层控制。 */
 pluginAafImport:boolean;
 pluginPtOverlay:boolean;
 pluginPtBouncer:boolean;
 /** 'default' 或输出设备名；设备拔掉后后端自动回落系统默认。 */
 outputDevice:string;
 /** 目录树行高：紧凑 24px（默认，信息密度优先）/ 标准 28px（高分屏更松快）。只影响左侧目录树，不动列表行高。 */
 treeDensity:'compact'|'standard';
 /** 音乐库筛选各维度的预置值；设置页可编辑，空数组表示该维度不显示预置。 */
 filterTemplates:MusicFilterTemplates;
};
export const defaultPreferences:Preferences={
 // 2026-12-14：试听音量缺省 80%。旧存档通过 volumeMigratedTo80 一次性迁移到 80；之后保留用户手动值。
 startPage:'sound',volume:80,volumeMigratedTo80:false,waveColor:'blue',rememberLayout:true,
 multilingualSearch:false,metadataSearch:false,simpleWaveform:true,
 auditionOnSelect:false,replaySameFromStart:true,stopOnDragToDaw:true,outputDevice:'default',
 treeDensity:'compact',
 pluginAafImport:false,pluginPtOverlay:false,pluginPtBouncer:false,
 filterTemplates:defaultMusicFilterTemplates()
};
/** 旧存档缺字段时逐项兜底，避免升级后开关被静默重置成 false。 */
export function safePreferences(raw:unknown):Preferences{
 const value=(typeof raw==='object'&&raw?raw:{}) as Partial<Preferences>;
 const on=(key:keyof Preferences)=>value[key]!==false;
 const only=(key:keyof Preferences)=>value[key]===true;
 const off=(key:keyof Preferences)=>value[key]===true;
 return {
  // 0.1.30 起「音频工具」不再是顶级页面：旧存档里的 'tools' 一律回落到音效库。
  startPage:value.startPage==='music'?'music':'sound',
  volume:typeof value.volume==='number'&&Number.isFinite(value.volume)?Math.max(0,Math.min(100,value.volume)):80,
  volumeMigratedTo80:value.volumeMigratedTo80===true,
  waveColor:value.waveColor==='white'?'white':'blue',
  rememberLayout:on('rememberLayout'),
  multilingualSearch:only('multilingualSearch'),
  metadataSearch:only('metadataSearch'),
  simpleWaveform:on('simpleWaveform'),
  auditionOnSelect:off('auditionOnSelect'),
  replaySameFromStart:on('replaySameFromStart'),
  stopOnDragToDaw:on('stopOnDragToDaw'),
  pluginAafImport:off('pluginAafImport'),
  pluginPtOverlay:off('pluginPtOverlay'),
  pluginPtBouncer:off('pluginPtBouncer'),
  outputDevice:typeof value.outputDevice==='string'&&value.outputDevice.trim()?value.outputDevice:'default',
  treeDensity:value.treeDensity==='standard'?'standard':'compact',
  filterTemplates:safeMusicFilterTemplates(value.filterTemplates)
 };
}
const PREFERENCES_KEY='sound-workbench-preferences-v1';
type PreferenceStorage={getItem:(key:string)=>string|null;setItem:(key:string,value:string)=>void};
/** 2026-12-14：旧存档音量一次性迁移到 80。标记随偏好一起保存；已有标记后完全尊重用户手动值。 */
export function migrateVolumeOnce(saved:Preferences):{preferences:Preferences;changed:boolean}{
 if(saved.volumeMigratedTo80)return {preferences:saved,changed:false};
 return {preferences:{...saved,volume:80,volumeMigratedTo80:true},changed:true};
}
/** 2026-12-10：搜索默认值改为「跨语言」「含元数据」都关闭。旧存档里这两个键被写成了 true，
 *  首次读到新开关标记时复位一次并写回；之后用户手动开启不会被覆盖。 */
const SEARCH_DEFAULTS_KEY='sound-workbench-search-defaults-v2';
/** 读偏好并执行一次性迁移；抽成纯函数以便用假存储测试“标记是否真的写回”。 */
export function loadPreferences(storage:PreferenceStorage):Preferences{
 try{
  const raw:unknown=JSON.parse(storage.getItem(PREFERENCES_KEY)??'{}');
  const saved=safePreferences(raw);
  const searchReady=storage.getItem(SEARCH_DEFAULTS_KEY)==='1';
  const base=searchReady?saved:{...saved,multilingualSearch:false,metadataSearch:false};
  const {preferences:next,changed}=migrateVolumeOnce(base);
  if(!searchReady||changed){
   storage.setItem(PREFERENCES_KEY,JSON.stringify(next));
   if(!searchReady)storage.setItem(SEARCH_DEFAULTS_KEY,'1');
  }
  return next;
 }catch{return migrateVolumeOnce(safePreferences(null)).preferences;}
}
export function usePreferences(){
 const [preferences,setPreferences]=useState<Preferences>(()=>loadPreferences(localStorage));
 useEffect(()=>{try{localStorage.setItem(PREFERENCES_KEY,JSON.stringify(preferences));}catch{/* 配置存储不可用不阻断当前操作 */}},[preferences]);
 return {preferences,setPreferences};
}
