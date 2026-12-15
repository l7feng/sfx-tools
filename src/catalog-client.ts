export type CatalogAsset={id:string;path:string;name:string;format:string;size:number;modified:string;rate:number|null;channels:number|null;duration:number|null;status:string;error:string|null;favorite:boolean;favorite_group?:string|null;tags:string[];
 /** 0.1.56 音乐库分析：算法估算值，只作候选；人工标签优先。 */
 bpm?:number|null;musicalKey?:string|null;bpmConfidence?:number|null;keyConfidence?:number|null;keyAlt?:string|null};
/** 算法调性（"C major" / "A# minor"）转中文，和人工标签区分开。 */
export function keyLabel(value:string){
 const [note,...rest]=value.trim().split(/\s+/);
 const mode=rest.join(' ').toLowerCase();
 return `${note} ${mode==='major'?'大调':mode==='minor'?'小调':rest.join(' ')}`.trim();
}
export type AnalysisStatus={running:boolean;total:number;done:number;failed:number;current:string|null;finishedAt:string|null};
export type CatalogPage={items:CatalogAsset[];total:number};
export type FolderNode={path:string;parent:string|null;name:string;count:number};
export function displayPath(path:string){return path.startsWith('\\\\?\\UNC\\')?'\\\\'+path.slice(8):path.startsWith('\\\\?\\')?path.slice(4):path;}
/** 素材所在的文件夹（保留后端存储的路径写法，显示时再走 displayPath）。
 *  用于「重新扫描此目录」「检查此目录可用性」：与目录树节点、catalog_start / catalog_check_availability 的 folder 参数一致。 */
export function parentFolder(path:string):string|null{
 let trimmed=path.trim();
 if(!trimmed)return null;
 // 去掉末尾多余的分隔符（`C:\`、`\\?\E:\` 这类根目录保留原样，下面原样返回）。
 while(trimmed.length>1&&/[\\/]$/.test(trimmed)&&!/^[A-Za-z]:[\\/]$/.test(trimmed)&&!/^\\\\\?\\[A-Za-z]:[\\/]$/.test(trimmed))trimmed=trimmed.slice(0,-1);
 const cut=Math.max(trimmed.lastIndexOf('\\'),trimmed.lastIndexOf('/'));
 if(cut<0)return null;
 let parent=trimmed.slice(0,cut);
 if(/^[A-Za-z]:$/.test(parent)||/^\\\\\?\\[A-Za-z]:$/.test(parent))parent+='\\';
 else if(!parent||parent==='\\'||parent==='/'||parent==='\\\\?\\UNC'||parent==='\\\\?'||parent==='\\\\?\\')return null;
 return parent;
}
export type ImportJob={id:string;root:string;status:string;discovered:number;processed:number;added:number;updated:number;removed:number;skipped:number;failed:number;error:string|null;library?:'sound'|'music'};
export const jobLabels:Record<string,string>={queued:'等待中',running:'扫描中',completed:'完成',completed_with_errors:'已结束 · 有文件未导入',cancelled:'已取消',interrupted:'重启中断',failed:'失败',cancelling:'正在取消'};
export const resumable=(job:ImportJob)=>['cancelled','interrupted','failed','completed_with_errors'].includes(job.status);
export function filterPage(items:CatalogAsset[],query:string,format:string){
 const words=query.trim().toLowerCase().split(/\s+/).filter(Boolean);
 return items.filter(a=>(format==='全部格式'||a.format.toUpperCase()===format)&&words.every(w=>`${a.name} ${a.path}`.toLowerCase().includes(w)));
}
export function formatBytes(size:number){return size<1024?`${size} B`:size<1048576?`${(size/1024).toFixed(1)} KB`:`${(size/1048576).toFixed(1)} MB`;}
/** 侧栏「最近添加」数据源：按入库先后取最近 N 条（后端 catalog_recent，limit 会被钳到 1–200）。
 *  当前没有界面在调用它 —— 侧栏那块要不要填真实数据还没拍板，先留接口，接上去只差 10 行。 */
export async function recentAssets(limit=8):Promise<CatalogAsset[]>{
 const {invoke,isTauri}=await import('@tauri-apps/api/core');
 if(!isTauri()) return [];
 return invoke<CatalogAsset[]>('catalog_recent',{limit});
}
