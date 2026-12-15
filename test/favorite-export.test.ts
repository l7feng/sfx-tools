import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  favoriteScopeLabel,folderLabel,favoriteExportSummary,favoriteExportHeadline,favoriteExportTone,favoriteExportDetail,
  type FavoriteExportResult,
} from '../src/favorite-export-client.ts';

const empty: FavoriteExportResult = {
  scope_key: 'sound|favorites|all', target_dir: '\\\\?\\D:\\Exports\\收藏', total: 2,
  added: 0, updated: 0, restored: 0, conflict_saved: 0, renamed: 0, skipped: 2,
  unavailable: 0, failed: 0, kept_old: 0, exported_count: 2, notes: [],
};

test('收藏范围标题与收藏页分组条口径一致', () => {
  assert.equal(favoriteScopeLabel(null, false), '全部收藏');
  assert.equal(favoriteScopeLabel(null, true), '收藏 · 未分组');
  assert.equal(favoriteScopeLabel('环境', false), '收藏 · 环境');
});

test('目标文件夹展示名去掉扩展长度前缀并取最后一段', () => {
  assert.equal(folderLabel('\\\\?\\D:\\Exports\\收藏'), '收藏');
  assert.equal(folderLabel('D:\\Exports\\Sound\\'), 'Sound');
  assert.equal(folderLabel('\\\\?\\UNC\\server\\share\\out'), 'out');
  assert.equal(folderLabel('/home/user/out/'), 'out');
});

test('结果摘要只列非零项，全部跳过时说明已是最新', () => {
  assert.equal(favoriteExportSummary(empty), '跳过 2');
  const first = {...empty, added: 2, skipped: 0, total: 2, exported_count: 2};
  assert.equal(favoriteExportSummary(first), '新增 2');
  const incremental = {...empty, added: 1, updated: 1, restored: 1, conflict_saved: 1, kept_old: 3, skipped: 2, unavailable: 1, failed: 1};
  assert.equal(favoriteExportSummary(incremental), '新增 1 · 更新 1 · 补回 1 · 冲突另存 1 · 跳过 2 · 不可用跳过 1 · 失败 1 · 保留旧导出 3');
  assert.equal(favoriteExportSummary({...empty, total: 0, skipped: 0}), '共 0 项，已是最新');
});

test('通知标题和语气：有失败或不可用按警告提示', () => {
  assert.equal(favoriteExportHeadline(empty), '收藏导出已是最新');
  assert.equal(favoriteExportTone(empty), 'success');
  const first = {...empty, added: 2, skipped: 0};
  assert.equal(favoriteExportHeadline(first), '收藏已导出 · 写入 2 项');
  assert.equal(favoriteExportTone(first), 'success');
  const unavailable = {...empty, skipped: 0, unavailable: 1, total: 1};
  assert.equal(favoriteExportHeadline(unavailable), '收藏导出完成，1 项不可用');
  assert.equal(favoriteExportTone(unavailable), 'warning');
  const failed = {...empty, failed: 2, total: 2, skipped: 0};
  assert.equal(favoriteExportHeadline(failed), '收藏导出完成，2 项失败');
  assert.equal(favoriteExportTone(failed), 'warning');
});

test('通知详情带摘要、目标文件夹，只展开第一条说明并报剩余条数', () => {
  assert.equal(favoriteExportDetail(empty), '跳过 2 · 收藏');
  const noted = {...empty, conflict_saved: 1, notes: ['a：已另存', 'b：不可用']};
  assert.equal(favoriteExportDetail(noted), '冲突另存 1 · 跳过 2 · 收藏 · a：已另存（另有 1 条说明）');
  assert.equal(favoriteExportDetail(noted, 'D:\\Other\\目标'), '冲突另存 1 · 跳过 2 · 目标 · a：已另存（另有 1 条说明）');
});
