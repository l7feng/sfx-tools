/** 统一「处理结果」通道（2026-12-15）：
 *  反转 / 单声道分离 / 距离 / 效果器 / 变速 的结果都记在这一份激活态里；
 *  列表行拖出、结果条「拖到 DAW」都带上 jobId + 声道索引，由后端核验后交给 OLE 拖拽。
 *  做成模块级单例是因为拖出发生在 catalog.tsx，而处理与激活发生在播放器工具条/侧栏；
 *  订阅通知让工具条、播放器波形与列表拖拽都能即时看到最新激活态。 */
export type ArmedOperation='reverse'|'mono_split'|'distance'|'effect'|'speed';
export type Armed={op:ArmedOperation;jobId:string|null;assetId:string|null;outputIndex:number;speed:number};
export const armedLabels:Record<ArmedOperation,string>={reverse:'反转',mono_split:'单声道分离',distance:'距离',effect:'效果器',speed:'变速'};
let armed:Armed|null=null;
const listeners=new Set<()=>void>();
export const getArmed=()=>armed;
export function subscribeArmed(listener:()=>void){listeners.add(listener);return()=>{listeners.delete(listener);};}
export function sameArmed(a:Armed|null,b:Armed|null){
 if(a===b)return true;
 if(!a||!b)return false;
 return a.op===b.op&&a.jobId===b.jobId&&a.assetId===b.assetId&&a.outputIndex===b.outputIndex&&a.speed===b.speed;
}
export function setArmed(next:Armed|null){
 const value=next?{...next,outputIndex:Number.isFinite(next.outputIndex)?Math.max(0,Math.trunc(next.outputIndex)):0}:null;
 if(sameArmed(armed,value))return;
 armed=value;
 for(const listener of [...listeners])listener();
}
/** 只在当前激活态命中给定条件时清空，避免误清掉别的素材/别的工具刚激活的结果。 */
export function clearArmedIf(match:(current:Armed)=>boolean){
 const current=armed;if(current&&match(current))setArmed(null);
}
/** 列表行拖出命中规则：单选该素材且已有 jobId；否则回退拖原文件。 */
export function armedForDrag(current:Armed|null,assetId:string,ids:readonly string[]):Armed|null{
 if(!current||!current.jobId||current.assetId!==assetId||ids.length!==1||ids[0]!==assetId)return null;
 return current;
}
/** 声道索引必须落在当前任务输出范围内（例如单声道源的分离只有 1 个输出）。 */
export function clampOutputIndex(index:number,outputCount:number){
 if(!Number.isFinite(index)||outputCount<=0)return 0;
 return Math.max(0,Math.min(outputCount-1,Math.trunc(index)));
}
