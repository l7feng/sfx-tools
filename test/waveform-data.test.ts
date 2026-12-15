import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createWaveformScheduler,reverseEnvelope,withWaveformRetry,type WaveformData} from '../src/waveform-data.ts';

const asset=(id:string)=>({id,size:1,modified:'m'});
const wave=(n=1):WaveformData=>({peaks:[n],duration:1,analyzed_duration:1,truncated:false});
const tick=()=>new Promise<void>(resolve=>setTimeout(resolve,0));

test('波形调度器最多同时解码 maxConcurrent 个，队列随完成继续推进',async()=>{
 let running=0,peak=0;const pending:Array<()=>void>=[];
 const scheduler=createWaveformScheduler(id=>new Promise(resolve=>{
  running++;peak=Math.max(peak,running);
  pending.push(()=>{running--;resolve(wave(Number(id)));});
 }),20,20,3);
 const jobs=Array.from({length:7},(_,i)=>scheduler.get(asset(String(i)),0));
 await tick();
 assert.equal(pending.length,3,'前三个立即并发');
 assert.equal(peak,3);
 while(pending.length){
  pending.shift()!();
  await tick();
  assert.ok(peak<=3,'任何时刻都不超过并发上限');
 }
 const results=await Promise.all(jobs);
 assert.equal(results.length,7);
 assert.equal(peak,3);
});

test('高优先级请求插到队列前面，选中素材先出波形',async()=>{
 const order:string[]=[];const gates:Array<()=>void>=[];
 const scheduler=createWaveformScheduler(id=>new Promise(resolve=>{order.push(id);gates.push(()=>resolve(wave(1)));}),10,10,1);
 const jobs=[scheduler.get(asset('active'),0),scheduler.get(asset('low'),0),scheduler.get(asset('high'),10),scheduler.get(asset('low2'),0)];
 await tick();
 assert.deepEqual(order,['active']);
 gates.shift()!();await tick();
 assert.deepEqual(order,['active','high']);
 gates.shift()!();await tick();
 gates.shift()!();await tick();
 gates.shift()!();await tick();
 await Promise.all(jobs);
 assert.deepEqual(order,['active','high','low','low2']);
});

test('同一素材同一变体共享在途请求，结果进入内存缓存，迷你/完整互不串用',async()=>{
 let calls=0;
 const scheduler=createWaveformScheduler(async()=>{calls++;await tick();return wave(1);},10,10,2);
 const [a,b]=await Promise.all([scheduler.get(asset('x'),0),scheduler.get(asset('x'),0)]);
 assert.equal(a,b);assert.equal(calls,1,'同一 key 的在途请求合并');
 await scheduler.get(asset('x'),0);assert.equal(calls,1,'命中内存缓存');
 await scheduler.get(asset('x'),0,undefined,{simple:true});assert.equal(calls,2,'mini 与 full 分开缓存');
});

test('瞬时队列错误由重试兜住，永久解码错误立即上抛',async()=>{
 let attempts=0;
 const flaky=withWaveformRetry(async()=>{attempts++;if(attempts<3)throw new Error('波形队列繁忙，请稍后重试');return wave(9);},[1,1,1,1]);
 const result=await flaky(asset('x'));
 assert.equal(result.peaks[0],9);assert.equal(attempts,3);
 let broken=0;
 const permanent=withWaveformRetry(async()=>{broken++;throw new Error('解码失败：文件损坏');},[1,1,1,1]);
 await assert.rejects(()=>permanent(asset('x')),/文件损坏/);
 assert.equal(broken,1);
});

test('反转预览按时间轴镜像峰值与各声道轨道，不改写原始数组',()=>{
 const peaks=[1,2,3,4],lanes=[[1,2,3],[5,6,7]];
 const reversed=reverseEnvelope(peaks,lanes);
 assert.deepEqual(reversed.peaks,[4,3,2,1]);
 assert.deepEqual(reversed.lanes,[[3,2,1],[7,6,5]]);
 assert.deepEqual(peaks,[1,2,3,4]);assert.deepEqual(lanes,[[1,2,3],[5,6,7]]);
 assert.equal(reverseEnvelope(peaks,null).lanes,null);
});
