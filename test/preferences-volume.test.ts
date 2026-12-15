import {test} from 'node:test';
import assert from 'node:assert/strict';
import {loadPreferences,migrateVolumeOnce,safePreferences,defaultPreferences} from '../src/preferences.ts';

const PREFERENCES_KEY='sound-workbench-preferences-v1';
const SEARCH_DEFAULTS_KEY='sound-workbench-search-defaults-v2';

const fakeStorage=(initial:Record<string,string>={})=>{
 const data:{[key:string]:string}={...initial};
 return {data,getItem:(key:string)=>key in data?data[key]:null,setItem:(key:string,value:string)=>{data[key]=value;}};
};

test('旧存档无标记：音量一次性抬到 80 并把标记写回存档',()=>{
 const storage=fakeStorage({[PREFERENCES_KEY]:JSON.stringify({volume:15}),[SEARCH_DEFAULTS_KEY]:'1'});
 const result=loadPreferences(storage);
 assert.equal(result.volume,80);
 assert.equal(result.volumeMigratedTo80,true);
 const saved=JSON.parse(storage.data[PREFERENCES_KEY]);
 assert.equal(saved.volume,80);
 assert.equal(saved.volumeMigratedTo80,true);
});

test('已有标记：按用户实际设置，不再覆盖，也不改写存档',()=>{
 const storage=fakeStorage({[PREFERENCES_KEY]:JSON.stringify({volume:37,volumeMigratedTo80:true}),[SEARCH_DEFAULTS_KEY]:'1'});
 const result=loadPreferences(storage);
 assert.equal(result.volume,37);
 assert.equal(result.volumeMigratedTo80,true);
 assert.equal(JSON.parse(storage.data[PREFERENCES_KEY]).volume,37);
});

test('迁移只生效一次：标记写回后用户改音量不被回改',()=>{
 const storage=fakeStorage({[PREFERENCES_KEY]:JSON.stringify({volume:15}),[SEARCH_DEFAULTS_KEY]:'1'});
 assert.equal(loadPreferences(storage).volume,80);
 storage.data[PREFERENCES_KEY]=JSON.stringify({...JSON.parse(storage.data[PREFERENCES_KEY]),volume:42});
 assert.equal(loadPreferences(storage).volume,42);
});

test('无存档与脏值兜底：默认 80，迁移后带标记',()=>{
 assert.equal(defaultPreferences.volume,80);
 assert.equal(safePreferences(null).volume,80);
 const result=loadPreferences(fakeStorage());
 assert.equal(result.volume,80);
 assert.equal(result.volumeMigratedTo80,true);
});

test('存储不可用时本次仍按 80 生效且不抛错',()=>{
 const broken={getItem:()=>{throw new Error('storage down');},setItem:()=>{}};
 assert.equal(loadPreferences(broken).volume,80);
 assert.equal(migrateVolumeOnce(safePreferences({volume:15})).preferences.volume,80);
 assert.equal(migrateVolumeOnce(safePreferences({volume:15})).changed,true);
 assert.equal(migrateVolumeOnce(safePreferences({volume:42,volumeMigratedTo80:true})).changed,false);
});
