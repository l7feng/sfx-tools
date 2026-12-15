import test from 'node:test';
import assert from 'node:assert/strict';
import {effectiveFolder,effectiveQuery} from '../src/search-scope.ts';
test('全局搜索忽略当前目录；点目录退出搜索后恢复目录范围',()=>{
 const folder='D:\\audio\\forest';
 assert.equal(effectiveFolder(folder,' rain ',true),null);
 assert.equal(effectiveQuery('rain',true),'rain');
 assert.equal(effectiveFolder(folder,'rain',false),folder);
 assert.equal(effectiveQuery('rain',false),'');
 assert.equal(effectiveFolder(folder,'  ',true),folder);
 assert.equal(effectiveFolder(null,'rain',true),null);
});
