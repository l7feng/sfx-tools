import {test} from 'node:test';
import assert from 'node:assert/strict';
import {effectiveFolder,effectiveQuery} from '../src/search-scope.ts';

test('搜索态一律全库：忽略当前选中的文件夹',()=>{
 const folder='D:\\audio\\forest';
 assert.equal(effectiveFolder(folder,'rain',true),null);
 assert.equal(effectiveQuery('rain',true),'rain');
});

test('点目录树退出搜索：保留输入文字，但按文件夹浏览',()=>{
 const folder='D:\\audio\\forest';
 assert.equal(effectiveFolder(folder,'rain',false),folder);
 assert.equal(effectiveQuery('rain',false),'');
});

test('没有搜索词时不会误触发全库；空词直接把范围留给目录',()=>{
 assert.equal(effectiveFolder('D:\\a','  ',true),'D:\\a');
 assert.equal(effectiveFolder(null,'',true),null);
 assert.equal(effectiveQuery('',true),'');
});
