import {test} from 'node:test';
import assert from 'node:assert/strict';
import {filterTreeNodes} from '../src/tree-filter.ts';

const nodes=[
 {path:'D:\\SampleLib',parent:null,name:'SampleLib'},
 {path:'D:\\SampleLib\\Rain',parent:'D:\\SampleLib',name:'Rain'},
 {path:'D:\\SampleLib\\Rain\\Soft',parent:'D:\\SampleLib\\Rain',name:'Soft'},
 {path:'D:\\SampleLib\\Wind',parent:'D:\\SampleLib',name:'Wind'},
 {path:'D:\\SampleLib\\Storm',parent:'D:\\SampleLib',name:'Storm'},
 {path:'D:\\SampleLib\\Storm\\Thunder',parent:'D:\\SampleLib\\Storm',name:'Thunder'}
];
const kept=(term:string)=>filterTreeNodes(nodes,term).map(node=>node.name);

test('空词返回完整目录（清空输入即恢复）',()=>{
 assert.deepEqual(kept(''),['SampleLib','Rain','Soft','Wind','Storm','Thunder']);
 assert.deepEqual(kept('   '),['SampleLib','Rain','Soft','Wind','Storm','Thunder']);
});

test('命中文件夹保留祖先链，深层目录也能看见完整路径',()=>{
 assert.deepEqual(kept('thunder'),['SampleLib','Storm','Thunder']);
 assert.deepEqual(kept('rain'),['SampleLib','Rain','Soft']);
});

test('命中文件夹连同后代一起保留，大小写不敏感、词前后空白忽略',()=>{
 assert.deepEqual(kept('STORM'),['SampleLib','Storm','Thunder']);
 assert.deepEqual(kept('  WiNd '),['SampleLib','Wind']);
});

test('没有命中时返回空数组，由界面显示无匹配提示',()=>{
 assert.deepEqual(kept('zzz'),[]);
});
