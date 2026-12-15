import {test} from 'node:test';
import assert from 'node:assert/strict';
import {defaultPreferences,loadPreferences,migrateVolumeOnce,safePreferences} from '../src/preferences.ts';

test('试听音量缺省 80%，旧存档尚无一次性迁移标记',()=>{
 assert.equal(defaultPreferences.volume,80);
 assert.equal(defaultPreferences.volumeMigratedTo80,false);
 assert.equal(safePreferences({}).volume,80);
 assert.equal(safePreferences(null).volume,80);
 assert.equal(safePreferences({}).volumeMigratedTo80,false);
});

test('safePreferences 只做 0–100 限幅，是否迁移由 migrateVolumeOnce 决定',()=>{
 assert.equal(safePreferences({volume:50}).volume,50);
 assert.equal(safePreferences({volume:0}).volume,0);
 assert.equal(safePreferences({volume:100}).volume,100);
 assert.equal(safePreferences({volume:150}).volume,100);
 assert.equal(safePreferences({volume:-3}).volume,0);
});

test('旧存档首次加载一次性迁移到 80，并保存标记、保留其他设置',()=>{
 const saved=safePreferences({volume:50,waveColor:'white'});
 const result=migrateVolumeOnce(saved);
 assert.equal(result.changed,true);
 assert.equal(result.preferences.volume,80);
 assert.equal(result.preferences.volumeMigratedTo80,true);
 assert.equal(result.preferences.waveColor,'white');
 assert.equal(saved.volume,50);
});

test('已有迁移标记后用户手动音量保持不变',()=>{
 for(const volume of [0,35,100]){
  const saved=safePreferences({volume,volumeMigratedTo80:true});
  const result=migrateVolumeOnce(saved);
  assert.equal(result.changed,false);
  assert.equal(result.preferences.volume,volume);
  assert.equal(result.preferences.volumeMigratedTo80,true);
 }
});

function fakeStorage(initial:Record<string,string>={}){
 const data=new Map(Object.entries(initial));
 return {
  getItem:(key:string)=>data.get(key)??null,
  setItem:(key:string,value:string)=>{data.set(key,value);}
 };
}

const PREFS_KEY='sound-workbench-preferences-v1';
const SEARCH_KEY='sound-workbench-search-defaults-v2';

test('加载旧存档时一次性迁移音量并写回标记，二次加载保留用户手动值',()=>{
 const storage=fakeStorage({
  [PREFS_KEY]:JSON.stringify({volume:50,waveColor:'white'}),
  [SEARCH_KEY]:'1'
 });
 const first=loadPreferences(storage);
 assert.equal(first.volume,80);
 assert.equal(first.volumeMigratedTo80,true);
 assert.equal(first.waveColor,'white');
 const stored=JSON.parse(storage.getItem(PREFS_KEY)!);
 assert.equal(stored.volume,80);
 assert.equal(stored.volumeMigratedTo80,true);
 stored.volume=35;
 storage.setItem(PREFS_KEY,JSON.stringify(stored));
 const second=loadPreferences(storage);
 assert.equal(second.volume,35);
 assert.equal(second.volumeMigratedTo80,true);
});
