import {test} from 'node:test';
import assert from 'node:assert/strict';
import {armedForDrag,armedLabels,clampOutputIndex,clearArmedIf,getArmed,setArmed,subscribeArmed} from '../src/audio-armed.ts';

test('处理结果激活态通知订阅者，并按声道索引区分变化',()=>{
 let calls=0;const stop=subscribeArmed(()=>{calls++;});
 try{
  setArmed({op:'mono_split',jobId:'job-1',assetId:'asset-1',outputIndex:0,speed:1});
  assert.equal(calls,1);
  assert.deepEqual(getArmed(),{op:'mono_split',jobId:'job-1',assetId:'asset-1',outputIndex:0,speed:1});
  setArmed({op:'mono_split',jobId:'job-1',assetId:'asset-1',outputIndex:0,speed:1});
  assert.equal(calls,1,'相同激活态不重复通知');
  setArmed({op:'mono_split',jobId:'job-1',assetId:'asset-1',outputIndex:1,speed:1});
  assert.equal(calls,2,'切换到右声道必须通知，拖出与试听才会跟着变');
  assert.equal(getArmed()?.outputIndex,1);
 }finally{stop();setArmed(null);}
});

test('距离/效果器/变速与反转都使用同一套标签和激活态',()=>{
 assert.deepEqual(Object.keys(armedLabels).sort(),['distance','effect','mono_split','reverse','speed']);
 setArmed({op:'distance',jobId:'job-d',assetId:'a',outputIndex:2.9,speed:1});
 assert.equal(getArmed()?.outputIndex,2,'声道索引取整');
 setArmed({op:'speed',jobId:'job-s',assetId:'a',outputIndex:0,speed:1.5});
 assert.equal(getArmed()?.speed,1.5);
 setArmed(null);
 assert.equal(getArmed(),null);
});

test('列表行拖出只在单选命中同一素材且有 jobId 时使用处理结果',()=>{
 const armed={op:'reverse' as const,jobId:'job-r',assetId:'asset-1',outputIndex:0,speed:1};
 assert.equal(armedForDrag(armed,'asset-1',['asset-1']),armed);
 assert.equal(armedForDrag(armed,'asset-1',['asset-1','asset-2']),null,'多选拖出回退原文件');
 assert.equal(armedForDrag(armed,'asset-2',['asset-2']),null,'换了素材不命中');
 assert.equal(armedForDrag({...armed,jobId:null},'asset-1',['asset-1']),null,'未就绪不拖半成品');
 assert.equal(armedForDrag(null,'asset-1',['asset-1']),null);
});

test('声道切换被当前输出数量夹住，单声道源不会越界',()=>{
 assert.equal(clampOutputIndex(1,2),1);
 assert.equal(clampOutputIndex(5,2),1);
 assert.equal(clampOutputIndex(-3,2),0);
 assert.equal(clampOutputIndex(1,1),0);
 assert.equal(clampOutputIndex(Number.NaN,2),0);
 assert.equal(clampOutputIndex(0,0),0);
});

test('按条件清理只影响指定的激活结果',()=>{
 setArmed({op:'effect',jobId:'job-e',assetId:'a',outputIndex:0,speed:1});
 clearArmedIf(current=>current.jobId==='other');
 assert.equal(getArmed()?.jobId,'job-e');
 clearArmedIf(current=>current.jobId==='job-e');
 assert.equal(getArmed(),null);
});
