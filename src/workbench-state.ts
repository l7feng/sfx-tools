export type ColumnId='index'|'name'|'wave'|'category'|'tags'|'duration'|'bpm'|'key'|'channels'|'rate'|'format'|'favorite'|'playlist';
export type LibraryKind='sound'|'music';
/**
 * 列数据来源，供列设置与自定义标签扩展使用：
 * - ui：行号等纯界面值；
 * - file：扫描时直接读到的文件属性（路径、时长、采样率、声道、格式）；
 * - library：素材库/用户元数据（分类标签、自定义标签、收藏、播放列表）；
 * - analysis：算法分析缓存（波形、BPM、调性）。
 * 5 库内自定义标签列（tags）作为 library 列接入：默认隐藏，可在列设置里勾选显示，不改变列宽与持久化结构。
 */
export type ColumnSource='ui'|'file'|'library'|'analysis';
/** musicOnly 的列只在音乐库出现；sortable 的表头可点击切换升/降序。 */
export const columnDefinitions:{id:ColumnId;label:string;widthIndex:number;source:ColumnSource;musicOnly?:boolean;sortable?:boolean}[]=[
 {id:'index',label:'#',widthIndex:0,source:'ui'},
 {id:'favorite',label:'收藏',widthIndex:10,source:'library'},
 {id:'wave',label:'波形',widthIndex:2,source:'analysis'},
 {id:'name',label:'文件名',widthIndex:1,source:'file',sortable:true},
 {id:'category',label:'分类',widthIndex:3,source:'library'},
 {id:'duration',label:'时长',widthIndex:4,source:'file',sortable:true},
 {id:'bpm',label:'BPM',widthIndex:7,source:'analysis',musicOnly:true},
 {id:'key',label:'调性',widthIndex:8,source:'analysis',musicOnly:true},
 {id:'channels',label:'声道',widthIndex:6,source:'file'},
 {id:'rate',label:'采样率',widthIndex:5,source:'file',sortable:true},
 {id:'format',label:'格式',widthIndex:9,source:'file'},
 {id:'playlist',label:'播放列表',widthIndex:11,source:'library'},
 {id:'tags',label:'标签',widthIndex:12,source:'library'}
];
const allColumnIds=columnDefinitions.map(column=>column.id);
// 0.1.60 及以前写进 localStorage 的默认列序（波形在收藏前）。只用于识别「从未单独调过列序」的旧存档并一次性迁移；
// 用户自己拖过/改过的列序不会命中，原样保留。
const legacyDefaultOrders:ColumnId[][]=[
 ['index','wave','name','category','duration','bpm','key','channels','rate','format','favorite','playlist','tags'],
 ['index','wave','name','category','duration','channels','rate','format','favorite','playlist','bpm','key','tags']
];
export const availableColumns=(library:LibraryKind)=>columnDefinitions.filter(column=>!column.musicOnly||library==='music');
export type Layout={sidebar:number;inspector:number;wave:number;columns:number[];columnOrder:ColumnId[];hiddenColumns:ColumnId[];details:boolean;topCollapsed:boolean;leftCollapsed:boolean;bottomCollapsed:boolean};
export const defaultLayout:Layout={sidebar:220,inspector:260,wave:110,columns:[32,200,100,96,68,68,64,52,68,64,36,44,140],columnOrder:[...allColumnIds],hiddenColumns:['format','tags'],details:true,topCollapsed:false,leftCollapsed:false,bottomCollapsed:false};
export const clamp=(value:number,min:number,max:number)=>Math.min(max,Math.max(min,value));
/** 当前列数的存档原样保留宽度（safeLayout 再逐项夹取）；上一版少一列（还没有「标签」列）按前缀保留；旧版 6 项含状态列 / 5 项未含波形列按列名回填；其余取新默认宽度。 */
function migrateColumns(raw:unknown):number[]{
 const widths=[...defaultLayout.columns];
 if(!Array.isArray(raw))return widths;
 const copy=(index:number,fallback:number)=>index<raw.length&&typeof raw[index]==='number'&&Number.isFinite(raw[index])?raw[index] as number:fallback;
 if(raw.length===widths.length)return widths.map((fallback,index)=>copy(index,fallback));
 // 0.1.60 及以前共 12 项列宽（widthIndex 0..11），新增的「标签」列用默认宽度，旧用户的自定义宽度不丢。
 if(raw.length===widths.length-1)return widths.map((fallback,index)=>copy(index,fallback));
 const legacy:ColumnId[][]=[['name','wave','duration','rate','format','status' as ColumnId],['name','duration','rate','format','status' as ColumnId]];
 const order=legacy.find(item=>item.length===raw.length);
 if(!order)return widths;
 order.forEach((id,index)=>{const target=columnDefinitions.find(column=>column.id===id);if(target&&typeof raw[index]==='number'&&Number.isFinite(raw[index]))widths[target.widthIndex]=raw[index];});
 return widths;
}
export function safeLayout(raw:unknown):Layout{
 const v=(typeof raw==='object'&&raw?raw:{}) as Partial<Layout>;
 const number=(n:unknown,fallback:number,min:number,max:number)=>typeof n==='number'&&Number.isFinite(n)?clamp(n,min,max):fallback;
 const validIds=(value:unknown):ColumnId[]=>Array.isArray(value)?[...new Set(value.filter((id):id is ColumnId=>allColumnIds.includes(id as ColumnId)))]:[];
 const stored=validIds(v.columnOrder);
 // 旧版只认识 6 个列（含已删的状态列）。这类存档若直接沿用，新列会被全部追加到末尾且状态列的隐藏项残留，
 // 因此整体回到新默认列序；只要存档里出现任一新列，就按用户已经调过的顺序继续用。
 const legacyPrefix=['name','wave','duration','rate','format'];
 // 三种情况回到新默认列序：全新安装、纯旧版存档、旧列在前且新列被追加在后（升级途中写回的中间态）。
 const legacyOnly=stored.length>0&&stored.every(id=>legacyPrefix.includes(id));
 const appended=stored.length>legacyPrefix.length&&legacyPrefix.every((id,index)=>stored[index]===id);
 const resetOrder=!stored.length||legacyOnly||appended;
 const columnOrder=resetOrder?[...defaultLayout.columnOrder]:[...stored];
 for(const id of allColumnIds)if(!columnOrder.includes(id))columnOrder.push(id);
 // 只改默认值对老用户不生效（布局默认记住），所以对命中旧默认列序的存档做一次性迁移：
 // 收藏列移到波形列前，其余列与列宽、隐藏项保持不变；迁移后不再命中旧默认，重复加载不会覆盖用户后续调整。
 if(!resetOrder&&legacyDefaultOrders.some(order=>order.length===columnOrder.length&&order.every((id,index)=>columnOrder[index]===id))){
  columnOrder.splice(0,columnOrder.length,...defaultLayout.columnOrder);
 }
 const hiddenColumns=resetOrder||!Array.isArray(v.hiddenColumns)?[...defaultLayout.hiddenColumns]:validIds(v.hiddenColumns);
 // 旧存档还没见过「标签」列：升级后先隐藏，由列设置手动开启；已保存过含标签列序的存档则尊重用户当前选择。
 if(!resetOrder&&!stored.includes('tags')&&!hiddenColumns.includes('tags'))hiddenColumns.push('tags');
 if(hiddenColumns.length===allColumnIds.length)hiddenColumns.splice(hiddenColumns.indexOf('name'),1);
 const columns=migrateColumns(v.columns);
 return {columnOrder,hiddenColumns,sidebar:number(v.sidebar,220,150,420),inspector:number(v.inspector,260,210,460),wave:number(v.wave,110,56,300),columns:defaultLayout.columns.map((fallback,i)=>number(columns?.[i],fallback,i===0?24:i===1?120:36,i===0?900:i===1?600:300)),details:typeof v.details==='boolean'?v.details:true,topCollapsed:v.topCollapsed===true,leftCollapsed:v.leftCollapsed===true,bottomCollapsed:v.bottomCollapsed===true};
}

export function visibleColumns(layout:Layout,library:LibraryKind='sound'){
 const safe=safeLayout(layout),ids=new Set(availableColumns(library).map(column=>column.id));
 return safe.columnOrder.filter(id=>ids.has(id)&&!safe.hiddenColumns.includes(id)).map(id=>columnDefinitions.find(column=>column.id===id)!);
}
export function moveColumn(layout:Layout,id:ColumnId,direction:-1|1):Layout{
 const safe=safeLayout(layout),index=safe.columnOrder.indexOf(id),target=index+direction;
 if(index<0||target<0||target>=safe.columnOrder.length)return safe;
 const order=[...safe.columnOrder];[order[index],order[target]]=[order[target],order[index]];return {...safe,columnOrder:order};
}
/** 把 id 插到 before 之前；before 为 null 表示移到最右。隐藏列保持原有相对位置。 */
export function reorderColumn(layout:Layout,id:ColumnId,before:ColumnId|null):Layout{
 const safe=safeLayout(layout);
 if(!allColumnIds.includes(id))return safe;
 if(before!==null&&(!allColumnIds.includes(before)||before===id))return safe;
 const order=safe.columnOrder.filter(column=>column!==id);
 const index=before===null?order.length:order.indexOf(before);
 if(index<0)return safe;
 order.splice(index,0,id);
 return {...safe,columnOrder:order};
}
export function toggleColumn(layout:Layout,id:ColumnId,library:LibraryKind='sound'):Layout{
 const safe=safeLayout(layout);if(!allColumnIds.includes(id))return safe;
 if(safe.hiddenColumns.includes(id))return {...safe,hiddenColumns:safe.hiddenColumns.filter(value=>value!==id)};
 if(visibleColumns(safe,library).length<=1)return safe;
 return {...safe,hiddenColumns:[...safe.hiddenColumns,id]};
}
export function resetColumns(layout:Layout):Layout{
 return {...safeLayout(layout),columns:[...defaultLayout.columns],columnOrder:[...defaultLayout.columnOrder],hiddenColumns:[...defaultLayout.hiddenColumns]};
}

export type SortField='name'|'duration'|'rate';
export type SortState={field:SortField;dir:'asc'|'desc'};
const SORT_FIELDS:SortField[]=['name','duration','rate'];
export function safeSort(raw:unknown):SortState{
 const [field,direction]=String(raw??'').split('_');
 return {field:SORT_FIELDS.includes(field as SortField)?field as SortField:'name',dir:direction==='desc'?'desc':'asc'};
}
export function sortValue(sort:SortState){return sort.dir==='desc'?`${sort.field}_desc`:sort.field;}
/** 点已排序列切换升降序，点其他列回到该列升序。 */
export function nextSort(sort:SortState,field:SortField):string{
 if(sort.field!==field)return field;
 return sort.dir==='asc'?`${field}_desc`:field;
}
export function selectIds(ids:string[],current:string[],id:string,anchor:string|null,toggle:boolean,range:boolean):string[]{
 if(!ids.includes(id))return current;
 if(range&&anchor&&ids.includes(anchor)){const a=ids.indexOf(anchor),b=ids.indexOf(id);const values=ids.slice(Math.min(a,b),Math.max(a,b)+1);return toggle?[...new Set([...current,...values])]:values;}
 return toggle?(current.includes(id)?current.filter(value=>value!==id):[...current,id]):[id];
}
