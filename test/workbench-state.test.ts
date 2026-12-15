import {test} from 'node:test';
import assert from 'node:assert/strict';
import {safeLayout,defaultLayout,clamp,reorderColumn,visibleColumns,toggleColumn,resetColumns,columnDefinitions} from '../src/workbench-state.ts';

test('空存档等于默认布局',()=>{
 const layout=safeLayout({});
 assert.deepEqual(layout,defaultLayout);
});

test('越界的侧栏/检查器/波形会被夹回范围，而不是按原值渲染',()=>{
 const layout=safeLayout({sidebar:900,inspector:10,wave:999});
 assert.equal(layout.sidebar,420);
 assert.equal(layout.inspector,210);
 assert.equal(layout.wave,300);
});

test('NaN / 字符串等脏值回落默认值，不产生 NaN 宽度',()=>{
 const layout=safeLayout({sidebar:'wide',inspector:Number.NaN,wave:null});
 assert.equal(layout.sidebar,220);
 assert.equal(layout.inspector,260);
 assert.equal(layout.wave,110);
 for(const width of layout.columns) assert.ok(Number.isFinite(width),`列宽不能是 NaN：${width}`);
});

test('列宽逐项夹取：太窄抬到下限、太宽压到上限',()=>{
 const layout=safeLayout({columns:[1,9999,50,50,50,50,50,50,50,50,50,50]});
 assert.equal(layout.columns[0],24,'首列下限 24');
 assert.equal(layout.columns[1],600,'名称列上限 600');
 assert.equal(layout.columns[2],50,'其余列 36–300 之间保持原值');
});

test('旧版列序（含已删除的状态列）整体回到新默认列序',()=>{
 const layout=safeLayout({columnOrder:['name','wave','duration','rate','format','status']});
 assert.deepEqual(layout.columnOrder,defaultLayout.columnOrder);
});

test('用户自定义的新列序被保留，缺的列补到末尾',()=>{
 const layout=safeLayout({columnOrder:['playlist','name','duration']});
 assert.deepEqual(layout.columnOrder.slice(0,3),['playlist','name','duration']);
 assert.equal(new Set(layout.columnOrder).size,defaultLayout.columnOrder.length,'补全后不应有重复列');
});

test('所有列都被隐藏时至少留下名称列',()=>{
 const all=defaultLayout.columnOrder;
 const layout=safeLayout({hiddenColumns:all});
 assert.ok(!layout.hiddenColumns.includes('name'),'名称列必须可见');
});

test('clamp 边界',()=>{
 assert.equal(clamp(5,1,3),3);
 assert.equal(clamp(-1,1,3),1);
});

test('列头拖拽排序：插到目标列之前，隐藏列位置不动',()=>{
 const layout=reorderColumn(defaultLayout,'name','duration');
 const order=layout.columnOrder;
 assert.deepEqual(order.slice(0,5),['index','favorite','wave','category','name']);
 assert.ok(layout.hiddenColumns.includes('format'),'隐藏列不应因排序被显示');
 assert.equal(new Set(order).size,defaultLayout.columnOrder.length,'排序后仍应保留全部列');
});

test('列头拖拽排序：可移到最左或最右，未知目标不改动',()=>{
 const first=reorderColumn(defaultLayout,'playlist','index');
 assert.equal(first.columnOrder[0],'playlist');
 const last=reorderColumn(defaultLayout,'name',null);
 assert.equal(last.columnOrder.at(-1),'name');
 const unknown=reorderColumn(defaultLayout,'name','status' as never);
 assert.deepEqual(unknown.columnOrder,defaultLayout.columnOrder);
 const self=reorderColumn(defaultLayout,'name','name');
 assert.deepEqual(self.columnOrder,defaultLayout.columnOrder);
});

test('5 库内自定义标签列：默认隐藏，可在列设置里开启并恢复默认',()=>{
 const tags=columnDefinitions.find(column=>column.id==='tags');
 assert.ok(tags,'应定义标签列');
 assert.equal(tags?.label,'标签');
 assert.equal(tags?.source,'library');
 assert.ok(!visibleColumns(defaultLayout,'sound').some(column=>column.id==='tags'),'标签列默认不显示');
 const shown=toggleColumn(defaultLayout,'tags','sound');
 assert.ok(!shown.hiddenColumns.includes('tags'));
 assert.ok(visibleColumns(shown,'sound').some(column=>column.id==='tags'),'列设置开启后标签列可见');
 assert.ok(visibleColumns(shown,'music').some(column=>column.id==='tags'),'音乐库同样可开启标签列');
 assert.ok(resetColumns(shown).hiddenColumns.includes('tags'),'恢复默认列后标签列回到隐藏');
 assert.equal(tags?.musicOnly,undefined,'标签列在音效库和音乐库都可用');
});

test('旧存档升级：保留原列宽，新标签列默认隐藏；已保存过标签列序的存档尊重用户选择',()=>{
 const legacyWidths=[40,260,120,110,90,90,70,60,80,75,45,50];
 const legacyOrder=['index','wave','name','category','duration','bpm','key','channels','rate','format','favorite','playlist'];
 const upgraded=safeLayout({columns:legacyWidths,columnOrder:legacyOrder,hiddenColumns:['format']});
 assert.deepEqual(upgraded.columns.slice(0,12),legacyWidths,'旧列宽不应被重置');
 assert.equal(upgraded.columns.length,defaultLayout.columns.length);
 assert.equal(upgraded.columns[12],defaultLayout.columns[12],'新标签列使用默认宽度');
 assert.ok(upgraded.hiddenColumns.includes('tags'),'旧存档升级后标签列默认隐藏');
 assert.ok(upgraded.hiddenColumns.includes('format'),'旧存档已隐藏的列保持不变');
 assert.equal(upgraded.columnOrder.at(-1),'tags','缺的标签列补到末尾');
 const optedIn=safeLayout({columns:legacyWidths,columnOrder:[...legacyOrder,'tags'],hiddenColumns:['format']});
 assert.ok(!optedIn.hiddenColumns.includes('tags'),'用户已开启标签列时应保持可见');
 const allLegacyHidden=safeLayout({columns:legacyWidths,columnOrder:legacyOrder,hiddenColumns:legacyOrder});
 assert.ok(!allLegacyHidden.hiddenColumns.includes('name'),'旧存档所有旧列都隐藏时仍至少留下名称列');
});

test('默认列序：收藏列排在波形列之前',()=>{
 const visible=visibleColumns(defaultLayout,'sound').map(column=>column.id);
 assert.ok(visible.indexOf('favorite')>=0&&visible.indexOf('favorite')<visible.indexOf('wave'),'默认可见列中收藏应在波形前');
 const music=visibleColumns(defaultLayout,'music').map(column=>column.id);
 assert.ok(music.indexOf('favorite')>=0&&music.indexOf('favorite')<music.indexOf('wave'),'音乐库同样收藏在波形前');
 assert.deepEqual(defaultLayout.columnOrder.slice(0,3),['index','favorite','wave']);
});

test('旧默认列序存档一次性迁移到新默认列序；自定义列序和列宽/隐藏项保留',()=>{
 const oldDefault=['index','wave','name','category','duration','bpm','key','channels','rate','format','favorite','playlist','tags'];
 const widths=[32,210,110,96,68,68,64,52,68,64,36,44,140];
 const migrated=safeLayout({columnOrder:oldDefault,columns:widths,hiddenColumns:['format']});
 assert.deepEqual(migrated.columnOrder,defaultLayout.columnOrder,'未调过列序的旧默认存档迁移到新默认');
 assert.deepEqual(migrated.columns,widths,'迁移不改列宽');
 assert.deepEqual(migrated.hiddenColumns,['format'],'迁移不改隐藏项');
 // 还没有「标签」列的旧默认存档（12 项）同样迁移，标签列仍默认隐藏。
 const oldTwelve=oldDefault.filter(id=>id!=='tags');
 const migratedTwelve=safeLayout({columnOrder:oldTwelve,hiddenColumns:['format']});
 assert.deepEqual(migratedTwelve.columnOrder,defaultLayout.columnOrder);
 assert.ok(migratedTwelve.hiddenColumns.includes('tags'));
 // 更早没有 BPM/调性列的默认存档（缺列由 safeLayout 追加到末尾后）也识别为旧默认。
 const preBpm=['index','wave','name','category','duration','channels','rate','format','favorite','playlist'];
 const migratedPreBpm=safeLayout({columnOrder:preBpm});
 assert.deepEqual(migratedPreBpm.columnOrder,defaultLayout.columnOrder);
 // 用户自定义列序保留；即使收藏在波形之后也不会被反复改写。
 const custom=['index','wave','name','favorite','playlist','category','duration','bpm','key','channels','rate','format','tags'];
 const kept=safeLayout({columnOrder:custom});
 assert.deepEqual(kept.columnOrder,custom);
 assert.deepEqual(safeLayout(kept).columnOrder,custom,'已是自定义列序时再次加载保持稳定');
});
