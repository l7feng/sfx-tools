/** 收藏页「导出到文件夹」的纯函数口径与展示文案；不依赖 React / Tauri，便于无界面测试。 */
export type FavoriteExportStatus = {
  scope_key: string;
  target_dir: string | null;
  scope_total: number;
  exported_count: number;
};

export type FavoriteExportResult = {
  scope_key: string;
  target_dir: string;
  total: number;
  added: number;
  updated: number;
  restored: number;
  conflict_saved: number;
  renamed: number;
  skipped: number;
  unavailable: number;
  failed: number;
  kept_old: number;
  exported_count: number;
  notes: string[];
};

export type FavoriteExportNotice = 'success' | 'warning';

/** 收藏范围标题：与收藏页分组条一致（全部收藏 / 未分组 / 指定分组）。 */
export function favoriteScopeLabel(group: string | null, ungrouped: boolean) {
  return ungrouped ? '收藏 · 未分组' : group ? `收藏 · ${group}` : '全部收藏';
}

/** 只显示目标文件夹的最后一段名字（去掉 Windows 扩展长度前缀与末尾分隔符）。 */
export function folderLabel(path: string) {
  const clean = path.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '').replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? clean;
}

/** 结果摘要：只列出非零计数；什么都没写且全跳过时说明已是最新。 */
export function favoriteExportSummary(result: FavoriteExportResult) {
  const parts: string[] = [];
  if (result.added) parts.push(`新增 ${result.added}`);
  if (result.updated) parts.push(`更新 ${result.updated}`);
  if (result.restored) parts.push(`补回 ${result.restored}`);
  if (result.conflict_saved) parts.push(`冲突另存 ${result.conflict_saved}`);
  if (result.skipped) parts.push(`跳过 ${result.skipped}`);
  if (result.unavailable) parts.push(`不可用跳过 ${result.unavailable}`);
  if (result.failed) parts.push(`失败 ${result.failed}`);
  if (result.kept_old) parts.push(`保留旧导出 ${result.kept_old}`);
  return parts.length ? parts.join(' · ') : `共 ${result.total} 项，已是最新`;
}

/** 通知标题：有失败或不可用时降级为警告口径。 */
export function favoriteExportHeadline(result: FavoriteExportResult) {
  if (result.failed > 0) return `收藏导出完成，${result.failed} 项失败`;
  if (result.unavailable > 0) return `收藏导出完成，${result.unavailable} 项不可用`;
  const written = result.added + result.updated + result.restored + result.conflict_saved;
  return written > 0 ? `收藏已导出 · 写入 ${written} 项` : '收藏导出已是最新';
}

export function favoriteExportTone(result: FavoriteExportResult): FavoriteExportNotice {
  return result.failed > 0 || result.unavailable > 0 ? 'warning' : 'success';
}

/** 通知详情：摘要 + 目标文件夹 + 第一条说明（其余只报条数，避免提示过长）。 */
export function favoriteExportDetail(result: FavoriteExportResult, targetDir = result.target_dir) {
  const base = `${favoriteExportSummary(result)} · ${folderLabel(targetDir)}`;
  if (!result.notes.length) return base;
  return `${base} · ${result.notes[0]}${result.notes.length > 1 ? `（另有 ${result.notes.length - 1} 条说明）` : ''}`;
}
