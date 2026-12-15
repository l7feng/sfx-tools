import {test} from 'node:test';
import assert from 'node:assert/strict';
import {closestFromTarget} from '../src/dom-target.ts';

const fakeElement=(tag:string,parent:(selector:string)=>Element|null=()=>null)=>({nodeType:1,tag,closest:(selector:string)=>parent(selector)} as unknown as Element);

test('元素目标照常走 closest',()=>{
 const hit=fakeElement('td',()=>fakeElement('section'));
 const target=fakeElement('td',selector=>selector.includes('.asset-scroll')?hit:null);
 assert.equal(closestFromTarget(target,'.asset-scroll,.real-player,.statusbar'),hit);
});

test('文本节点目标取父元素再 closest，不再因缺少 closest 抛错',()=>{
 const row=fakeElement('tr');
 const parent=fakeElement('strong',selector=>selector==='.asset-scroll,.real-player,.statusbar'?row:null);
 const textNode={nodeType:3,parentElement:parent} as unknown as EventTarget;
 assert.equal(closestFromTarget(textNode,'.asset-scroll,.real-player,.statusbar'),row);
});

test('空目标、document/window、无父元素的文本节点都安全返回 null',()=>{
 assert.equal(closestFromTarget(null,'.asset-scroll'),null);
 assert.equal(closestFromTarget(undefined,'.asset-scroll'),null);
 assert.equal(closestFromTarget({nodeType:9} as unknown as EventTarget,'.asset-scroll'),null);
 assert.equal(closestFromTarget({nodeType:3,parentElement:null} as unknown as EventTarget,'.asset-scroll'),null);
 assert.equal(closestFromTarget({} as unknown as EventTarget,'.asset-scroll'),null);
});
