import {test} from 'node:test';
import assert from 'node:assert/strict';
import type {ImportJob} from '../src/catalog-client.ts';
import {TASK_HIDDEN_STORAGE_KEY,chipState,hideFinishedJobs,jobKindLabel,loadHiddenJobs,parseHiddenJobs,pruneHiddenJobs,saveHiddenJobs,summarizeJobs} from '../src/task-center-state.ts';

function job(id:string,status:string,extra:Partial<ImportJob>={}):ImportJob{
 return {id,root:`E:\\Music\\${id}`,status,discovered:10,processed:10,added:8,updated:0,removed:0,skipped:0,failed:0,error:null,library:'sound',...extra};
}

test('历史 completed_with_errors 不再算失败：胶囊在没有进行中/失败/中断时隐藏',()=>{
 const jobs=[job('a','completed_with_errors',{failed:2}),job('b','completed_with_errors',{failed:1}),job('c','completed')];
 const summary=summarizeJobs(jobs,new Set());
 assert.equal(summary.active.length,0);
 assert.equal(summary.attention.length,0);
 assert.equal(summary.finishedWithErrors.length,2);
 assert.equal(chipState(jobs,new Set()),null);
});

test('胶囊只提示进行中与失败/中断，并给出清楚的文案与色调',()=>{
 const running=job('r','running',{discovered:200,processed:50});
 const activeOnly=chipState([running,job('x','completed_with_errors',{failed:3})],new Set());
 assert.deepEqual(activeOnly,{active:1,attention:0,percent:25,label:'任务 1 · 25%',tone:''});
 const mixed=chipState([running,job('f','failed',{failed:1})],new Set());
 assert.equal(mixed?.label,'任务 1 · 25% · 1 项待处理');
 assert.equal(mixed?.tone,' is-warn');
 const attentionOnly=chipState([job('f','failed'),job('i','interrupted'),job('x','completed_with_errors',{failed:3})],new Set());
 assert.deepEqual(attentionOnly,{active:0,attention:2,percent:0,label:'任务 2 · 失败或中断',tone:' is-failed'});
 assert.equal(jobKindLabel('completed_with_errors'),'已结束 · 有文件未导入');
});

test('隐藏列表参与统计：被收起的已结束任务不再出现，活动任务不受影响',()=>{
 const jobs=[job('r','running',{discovered:100,processed:100}),job('f','failed')];
 assert.equal(chipState(jobs,new Set(['f']))?.label,'任务 1 · 100%');
 const hiddenJobs=[job('f','failed'),job('e','cancelled')];
 assert.equal(chipState(hiddenJobs,new Set(['f','e'])),null);
});

test('「清空已结束」只收进已结束任务，保留进行中，去重且不改原数组',()=>{
 const jobs=[job('r','running'),job('q','queued'),job('f','failed'),job('e','completed_with_errors',{failed:1}),job('c','completed')];
 const hidden=['old','f'];
 const next=hideFinishedJobs(hidden,jobs);
 assert.deepEqual(next,['f','e','c','old']);
 assert.deepEqual(hidden,['old','f']);
 assert.deepEqual(hideFinishedJobs(next,jobs),next);
 assert.deepEqual(hideFinishedJobs([], [job('r','running')]),[]);
});

test('继续扫描复用任务 ID 时从隐藏列表剔除，重新显示进度',()=>{
 const jobs=[job('r','running'),job('q','completed')];
 assert.deepEqual(pruneHiddenJobs(['r','q','gone'],jobs),['q','gone']);
 const hidden=['q'];
 assert.equal(pruneHiddenJobs(hidden,jobs),hidden);
 assert.equal(pruneHiddenJobs([],jobs).length,0);
});

test('清空已结束的隐藏列表持久化到 localStorage，损坏内容安全降级',()=>{
 const store=new Map<string,string>();
 const storage={getItem:(key:string)=>store.get(key)??null,setItem:(key:string,value:string)=>{store.set(key,value);}};
 assert.deepEqual(loadHiddenJobs(storage),[]);
 saveHiddenJobs(storage,['a','b']);
 assert.equal(store.get(TASK_HIDDEN_STORAGE_KEY),'["a","b"]');
 assert.deepEqual(loadHiddenJobs(storage),['a','b']);
 assert.deepEqual(parseHiddenJobs('not json'),[]);
 assert.deepEqual(parseHiddenJobs('{"a":1}'),[]);
 assert.deepEqual(parseHiddenJobs('["a",1,"a","",null,"b"]'),['a','b']);
 // 存储抛错不影响调用方（本次会话仍可用）
 const broken={getItem:()=>{throw new Error('denied');},setItem:()=>{throw new Error('denied');}};
 assert.deepEqual(loadHiddenJobs(broken),[]);
 assert.doesNotThrow(()=>saveHiddenJobs(broken,['x']));
});
