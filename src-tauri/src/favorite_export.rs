//! 收藏页「导出到文件夹」：把当前收藏范围里的素材复制到用户指定的目录，并按清单做增量更新。
//! 只读取源素材、只增不删；不覆盖外部文件或被改动过的副本，重名/被占用时另存为「名称 (2)」。
use super::*;
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::sync::OnceLock;

const NOTE_LIMIT: usize = 12;
const MAX_STEM_CHARS: usize = 120;

pub(super) fn initialize(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS favorite_exports (
            scope_key TEXT PRIMARY KEY,
            target_dir TEXT NOT NULL,
            updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS favorite_export_items (
            scope_key TEXT NOT NULL REFERENCES favorite_exports(scope_key) ON DELETE CASCADE,
            asset_id TEXT NOT NULL,
            source_path TEXT NOT NULL,
            source_size INTEGER NOT NULL,
            source_modified TEXT NOT NULL,
            target_name TEXT NOT NULL,
            exported_size INTEGER NOT NULL,
            exported_modified TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY(scope_key, asset_id));",
    )
    .map_err(err)
}

static EXPORT_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
fn export_lock() -> &'static Mutex<()> { EXPORT_LOCK.get_or_init(|| Mutex::new(())) }

#[derive(Debug, Serialize)]
pub struct FavoriteExportStatus {
    pub scope_key: String,
    pub target_dir: Option<String>,
    pub scope_total: u64,
    pub exported_count: u64,
}

#[derive(Debug, Serialize, Default)]
pub struct FavoriteExportResult {
    pub scope_key: String,
    pub target_dir: String,
    pub total: u64,
    /// 本次新写入的素材数。
    pub added: u64,
    /// 源素材已变化，覆盖更新了我们自己上次写出的完整副本。
    pub updated: u64,
    /// 目标文件被删后按记录名补回。
    pub restored: u64,
    /// 目标位置被外部文件/文件夹占用，或副本被改动：不覆盖，改名另存。
    pub conflict_saved: u64,
    /// 本次写入落在「名称 (2)」等替代文件名上的素材数（含在 added/updated/restored/conflict_saved 内）。
    pub renamed: u64,
    /// 源与目标两侧都与清单一致，无需写入。
    pub skipped: u64,
    /// 库内状态不可用或源文件与库记录不一致，本次跳过（保留原清单与目标文件）。
    pub unavailable: u64,
    pub failed: u64,
    /// 已不在当前收藏范围但仍留在目标文件夹里的旧导出数（只增不删，不清理）。
    pub kept_old: u64,
    /// 本范围清单里的记录总数（导出完成后的已导出项数）。
    pub exported_count: u64,
    pub notes: Vec<String>,
}

struct Scope { key: String, library: String, group: Option<String>, ungrouped: bool }
struct ScopeAsset { id: String, path: String, name: String, size: u64, modified: String, status: String }
#[derive(Clone)]
struct ManifestItem {
    asset_id: String,
    source_size: u64,
    source_modified: String,
    target_name: String,
    exported_size: u64,
    exported_modified: String,
}
#[derive(Clone, Debug, PartialEq)]
struct FileIdentity { size: u64, modified: String }
enum TargetState { Missing, Plain(FileIdentity), Other }
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Outcome { Added, Updated, Restored, ConflictSaved, Skipped }

fn scope(library: &str, group: Option<&str>, ungrouped: bool) -> Result<Scope, String> {
    let library = validate_library(library)?.to_owned();
    let group = match group.map(str::trim).filter(|value| !value.is_empty()) {
        None => None,
        Some(value) => {
            if value.chars().count() > 40 || value.chars().any(char::is_control) {
                return Err("收藏分组筛选内容无效。".into());
            }
            Some(value.to_owned())
        }
    };
    if group.is_some() && ungrouped { return Err("收藏范围无效：不能同时指定分组和未分组。".into()); }
    // 作用域键只由库、范围类型和分组名组成；分组名按原样写入，便于前端用同一状态查询。
    let key = match (&group, ungrouped) {
        (Some(name), _) => format!("{library}|favorites|group:{name}"),
        (None, true) => format!("{library}|favorites|ungrouped"),
        (None, false) => format!("{library}|favorites|all"),
    };
    Ok(Scope { key, library, group, ungrouped })
}

/// 导出范围 = 当前收藏页面正在展示的那一层收藏视图：当前库 + 全部收藏 / 未分组 / 某个分组。
/// 与页面分页、临时关键词、格式/时长等临时筛选无关，始终导出该收藏范围下的全部素材。
fn scope_assets(conn: &Connection, scope: &Scope) -> Result<Vec<ScopeAsset>, String> {
    let mut sql = String::from(
        "SELECT a.id,a.path,a.name,a.size,a.modified,a.status
         FROM assets a
         JOIN user_metadata m ON m.asset_id=a.id
         JOIN asset_libraries l ON l.asset_id=a.id AND l.library=?1
         WHERE COALESCE(m.favorite,0)=1",
    );
    let mut values: Vec<rusqlite::types::Value> = vec![rusqlite::types::Value::Text(scope.library.clone())];
    if let Some(group) = &scope.group {
        values.push(rusqlite::types::Value::Text(group.clone()));
        sql.push_str(&format!(" AND m.favorite_group=?{}", values.len()));
    }
    if scope.ungrouped { sql.push_str(" AND COALESCE(m.favorite_group,'')=''"); }
    sql.push_str(" ORDER BY a.name COLLATE NOCASE,a.id");
    let mut stmt = conn.prepare(&sql).map_err(err)?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(values.iter()), |r| {
            Ok(ScopeAsset { id: r.get(0)?, path: r.get(1)?, name: r.get(2)?, size: r.get(3)?, modified: r.get(4)?, status: r.get(5)? })
        })
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    Ok(rows)
}

fn status(db: &Path, library: &str, group: Option<&str>, ungrouped: bool) -> Result<FavoriteExportStatus, String> {
    let scope = scope(library, group, ungrouped)?;
    let conn = connection(db)?;
    let target_dir: Option<String> = conn
        .query_row("SELECT target_dir FROM favorite_exports WHERE scope_key=?1", [&scope.key], |r| r.get(0))
        .optional()
        .map_err(err)?;
    let scope_total = scope_assets(&conn, &scope)?.len() as u64;
    let exported_count: u64 = conn
        .query_row("SELECT COUNT(*) FROM favorite_export_items WHERE scope_key=?1", [&scope.key], |r| r.get(0))
        .map_err(err)?;
    Ok(FavoriteExportStatus { scope_key: scope.key, target_dir, scope_total, exported_count })
}

fn sanitize_file_name(raw: &str) -> String {
    let base = raw.rsplit(['\\', '/']).next().unwrap_or(raw).trim();
    let mut cleaned = String::new();
    for ch in base.chars() {
        if ch < ' ' || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') { cleaned.push('_'); } else { cleaned.push(ch); }
    }
    let cleaned = cleaned.trim_end_matches(['.', ' ']);
    let (stem, ext) = split_ext(cleaned);
    let mut stem: String = stem.trim_end_matches(['.', ' ']).chars().take(MAX_STEM_CHARS).collect();
    stem = stem.trim_end_matches(['.', ' ']).to_owned();
    if stem.is_empty() || stem == "." || stem == ".." { stem = "audio".into(); }
    let device = stem.split('.').next().unwrap_or("").to_ascii_uppercase();
    if ["CON", "PRN", "AUX", "NUL"].contains(&device.as_str())
        || (device.len() == 4 && (device.starts_with("COM") || device.starts_with("LPT")) && matches!(device.as_bytes()[3], b'1'..=b'9'))
    {
        stem = format!("_{stem}");
    }
    format!("{stem}{ext}")
}
/// 只把末尾「.字母数字」视作扩展名；其余点号留在文件名里按普通字符清洗。
fn split_ext(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(index) if index > 0 && index + 1 < name.len() && name[index + 1..].len() <= 12 && name[index + 1..].chars().all(|ch| ch.is_ascii_alphanumeric()) => (&name[..index], &name[index..]),
        _ => (name, ""),
    }
}
fn alt_name(desired: &str, n: u32) -> String {
    let (stem, ext) = split_ext(desired);
    format!("{stem} ({n}){ext}")
}
fn leaf_ok(name: &str) -> bool {
    !name.is_empty() && name.len() <= 240 && name != "." && name != ".." && !name.ends_with('.') && !name.ends_with(' ')
        && !name.chars().any(|ch| ch < ' ' || "<>:\"/\\|?*".contains(ch))
}

fn identity_of(metadata: &fs::Metadata) -> Result<FileIdentity, String> {
    Ok(FileIdentity { size: metadata.len(), modified: metadata_stamp(metadata)? })
}
fn target_state(path: &Path) -> Result<TargetState, String> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(TargetState::Missing),
        Err(error) => Err(format!("无法读取目标位置：{error}")),
        Ok(metadata) => {
            if metadata.is_file() && !is_reparse(&metadata) { Ok(TargetState::Plain(identity_of(&metadata)?)) } else { Ok(TargetState::Other) }
        }
    }
}
/// 源素材必须与库记录（ready + size + modified）一致才导出；只读不改写源文件。
fn verify_source(asset: &ScopeAsset) -> Result<FileIdentity, String> {
    if asset.status != "ready" { return Err("素材当前状态为不可用".into()); }
    let path = Path::new(&asset.path);
    if !path.is_absolute() { return Err("素材路径无效".into()); }
    let metadata = fs::symlink_metadata(path).map_err(|e| format!("源文件无法访问：{e}"))?;
    if !metadata.is_file() || is_reparse(&metadata) { return Err("源文件不是普通文件".into()); }
    let identity = identity_of(&metadata)?;
    if identity.size != asset.size || identity.modified != asset.modified {
        return Err("源文件与库记录不一致（可能已变化），请重新扫描后再导出".into());
    }
    Ok(identity)
}

struct PartialGuard(Option<PathBuf>);
impl Drop for PartialGuard {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() { let _ = fs::remove_file(path); }
    }
}
/// 先写到目标目录内的临时半成品，fsync 并复核长度与源身份后再改名落盘；失败时自动清理半成品。
fn copy_to_partial(source: &Path, dir: &Path, expected: &FileIdentity, asset: &ScopeAsset) -> Result<PathBuf, String> {
    let partial = dir.join(format!(".sfx-export-{}.partial", Uuid::new_v4()));
    let mut guard = PartialGuard(Some(partial.clone()));
    let mut input = fs::File::open(source).map_err(|e| format!("无法读取源文件：{e}"))?;
    let mut output = fs::OpenOptions::new().write(true).create_new(true).open(&partial).map_err(|e| format!("无法在目标文件夹创建临时文件：{e}"))?;
    let mut buffer = vec![0u8; 256 * 1024];
    let mut copied = 0u64;
    loop {
        let count = input.read(&mut buffer).map_err(|e| format!("读取源文件失败：{e}"))?;
        if count == 0 { break; }
        copied += count as u64;
        if copied > expected.size { return Err("源文件长度与库记录不一致".into()); }
        output.write_all(&buffer[..count]).map_err(|e| format!("写入目标文件失败：{e}"))?;
    }
    output.sync_all().map_err(|e| format!("刷新目标文件失败：{e}"))?;
    drop(output);
    if copied != expected.size { return Err("源文件长度与库记录不一致".into()); }
    if &verify_source(asset)? != expected { return Err("复制期间源文件发生变化".into()); }
    let written = identity_of(&fs::symlink_metadata(&partial).map_err(err)?)?;
    if written.size != expected.size { return Err("目标文件长度核验失败".into()); }
    guard.0 = None;
    Ok(partial)
}
/// 不覆盖地落盘：MoveFileExW 不带 REPLACE_EXISTING，目标已存在时失败而不是覆盖。
fn rename_new(from: &Path, to: &Path) -> Result<(), String> {
    #[cfg(windows)]
    unsafe {
        use windows::{core::HSTRING, Win32::Storage::FileSystem::{MoveFileExW, MOVE_FILE_FLAGS}};
        MoveFileExW(&HSTRING::from(path_string(from)?), &HSTRING::from(path_string(to)?), MOVE_FILE_FLAGS(0)).map_err(err)
    }
    #[cfg(not(windows))]
    {
        fs::hard_link(from, to).map_err(err)?;
        fs::remove_file(from).map_err(err)
    }
}
fn available(dir: &Path, reserved: &HashSet<String>, name: &str) -> Result<bool, String> {
    if reserved.contains(&name.to_lowercase()) { return Ok(false); }
    Ok(matches!(target_state(&dir.join(name))?, TargetState::Missing))
}
/// 在目标目录里取一个既不与既有文件冲突、也不与本次已分配/清单已记录名字冲突的文件名。
fn allocate(dir: &Path, reserved: &mut HashSet<String>, desired: &str) -> Result<String, String> {
    if available(dir, reserved, desired)? {
        reserved.insert(desired.to_lowercase());
        return Ok(desired.to_owned());
    }
    for n in 2u32..100_000 {
        let candidate = alt_name(desired, n);
        if available(dir, reserved, &candidate)? {
            reserved.insert(candidate.to_lowercase());
            return Ok(candidate);
        }
    }
    Err(format!("无法为「{desired}」找到可用的文件名（重名过多）。"))
}
/// 把已经写好的半成品放到预分配的名字上；若检查后被别的进程抢占则重新取名，绝不覆盖。
fn place_new(partial: &Path, dir: &Path, reserved: &mut HashSet<String>, desired: &str, first: String) -> Result<String, String> {
    match rename_new(partial, &dir.join(&first)) {
        Ok(()) => Ok(first),
        Err(_) => {
            let alt = allocate(dir, reserved, desired)?;
            rename_new(partial, &dir.join(&alt))?;
            Ok(alt)
        }
    }
}
fn save_item(conn: &Connection, scope_key: &str, asset: &ScopeAsset, target_name: &str, exported: &FileIdentity) -> Result<(), String> {
    conn.execute(
        "INSERT INTO favorite_export_items(scope_key,asset_id,source_path,source_size,source_modified,target_name,exported_size,exported_modified,updated_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)
         ON CONFLICT(scope_key,asset_id) DO UPDATE SET source_path=excluded.source_path,source_size=excluded.source_size,source_modified=excluded.source_modified,
         target_name=excluded.target_name,exported_size=excluded.exported_size,exported_modified=excluded.exported_modified,updated_at=excluded.updated_at",
        params![scope_key, asset.id, asset.path, asset.size as i64, asset.modified, target_name, exported.size as i64, exported.modified, now()],
    )
    .map_err(err)?;
    Ok(())
}
fn load_manifest(conn: &Connection, scope_key: &str) -> Result<HashMap<String, ManifestItem>, String> {
    let mut stmt = conn
        .prepare("SELECT asset_id,source_size,source_modified,target_name,exported_size,exported_modified FROM favorite_export_items WHERE scope_key=?1")
        .map_err(err)?;
    let rows = stmt
        .query_map([scope_key], |r| {
            Ok(ManifestItem { asset_id: r.get(0)?, source_size: r.get(1)?, source_modified: r.get(2)?, target_name: r.get(3)?, exported_size: r.get(4)?, exported_modified: r.get(5)? })
        })
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    Ok(rows.into_iter().map(|item| (item.asset_id.clone(), item)).collect())
}

/// 单个素材的增量判定：
/// 1) 清单无记录 → 新增（目标重名时改名另存）；
/// 2) 清单记录名在目标处缺失 → 补回（原记录名可用则复用）；
/// 3) 目标仍是上次写出的完整副本 → 源没变则跳过，源变了则原子替换我们自己的副本；
/// 4) 目标被外部文件/文件夹占用或副本已被改动 → 不覆盖，改名另存并更新清单。
/// 增量依据是「源 size+modified 与上次导出一致」且「目标 size+modified 仍等于上次导出结果」。
fn export_one(
    conn: &Connection, scope_key: &str, dir: &Path, reserved: &mut HashSet<String>,
    asset: &ScopeAsset, expected: &FileIdentity, previous: Option<&ManifestItem>,
) -> Result<(Outcome, String), String> {
    let desired = sanitize_file_name(&asset.name);
    let source = Path::new(&asset.path);
    let Some(item) = previous else {
        let name = allocate(dir, reserved, &desired)?;
        let partial = copy_to_partial(source, dir, expected, asset)?;
        let mut guard = PartialGuard(Some(partial.clone()));
        let final_name = place_new(&partial, dir, reserved, &desired, name)?;
        guard.0 = None;
        let exported = identity_of(&fs::symlink_metadata(dir.join(&final_name)).map_err(err)?)?;
        save_item(conn, scope_key, asset, &final_name, &exported)?;
        return Ok((Outcome::Added, final_name));
    };
    let unchanged = item.source_size == asset.size && item.source_modified == asset.modified;
    let recorded_ok = leaf_ok(&item.target_name) && !item.target_name.contains('/') && !item.target_name.contains('\\');
    let recorded_state = if recorded_ok { target_state(&dir.join(&item.target_name))? } else { TargetState::Other };
    match recorded_state {
        TargetState::Missing if recorded_ok => {
            let partial = copy_to_partial(source, dir, expected, asset)?;
            let mut guard = PartialGuard(Some(partial.clone()));
            let final_name = place_new(&partial, dir, reserved, &desired, item.target_name.clone())?;
            guard.0 = None;
            let exported = identity_of(&fs::symlink_metadata(dir.join(&final_name)).map_err(err)?)?;
            save_item(conn, scope_key, asset, &final_name, &exported)?;
            Ok((Outcome::Restored, final_name))
        }
        TargetState::Plain(identity) if recorded_ok && identity.size == item.exported_size && identity.modified == item.exported_modified => {
            if unchanged { return Ok((Outcome::Skipped, item.target_name.clone())); }
            let partial = copy_to_partial(source, dir, expected, asset)?;
            let mut guard = PartialGuard(Some(partial.clone()));
            let target = dir.join(&item.target_name);
            let still_ours = matches!(target_state(&target)?, TargetState::Plain(ref now) if now.size == item.exported_size && now.modified == item.exported_modified);
            // 只替换我们自己上次写出且未被改动的副本；若期间被改动或占用则改为另存。
            let (outcome, final_name) = if still_ours && fs::rename(&partial, &target).is_ok() {
                guard.0 = None;
                (Outcome::Updated, item.target_name.clone())
            } else {
                let alt = allocate(dir, reserved, &desired)?;
                let placed = place_new(&partial, dir, reserved, &desired, alt)?;
                guard.0 = None;
                (Outcome::ConflictSaved, placed)
            };
            let exported = identity_of(&fs::symlink_metadata(dir.join(&final_name)).map_err(err)?)?;
            save_item(conn, scope_key, asset, &final_name, &exported)?;
            Ok((outcome, final_name))
        }
        _ => {
            let alt = allocate(dir, reserved, &desired)?;
            let partial = copy_to_partial(source, dir, expected, asset)?;
            let mut guard = PartialGuard(Some(partial.clone()));
            let final_name = place_new(&partial, dir, reserved, &desired, alt)?;
            guard.0 = None;
            let exported = identity_of(&fs::symlink_metadata(dir.join(&final_name)).map_err(err)?)?;
            save_item(conn, scope_key, asset, &final_name, &exported)?;
            Ok((Outcome::ConflictSaved, final_name))
        }
    }
}

fn run(db: &Path, library: &str, group: Option<&str>, ungrouped: bool, folder: Option<&str>) -> Result<FavoriteExportResult, String> {
    let scope = scope(library, group, ungrouped)?;
    let conn = connection(db)?;
    let assets = scope_assets(&conn, &scope)?;
    if assets.is_empty() { return Err("当前收藏页面没有素材，未执行导出。".into()); }
    let requested = match folder.map(str::trim).filter(|value| !value.is_empty()) {
        Some(raw) => Some(preview_root(raw).map_err(|e| format!("导出目标文件夹无效：{e}"))?),
        None => None,
    };
    let remembered: Option<String> = conn
        .query_row("SELECT target_dir FROM favorite_exports WHERE scope_key=?1", [&scope.key], |r| r.get(0))
        .optional()
        .map_err(err)?;
    let target_dir = match (requested, remembered.as_deref()) {
        (Some(dir), _) => dir,
        (None, Some(dir)) => preview_root(dir).map_err(|e| format!("上次使用的目标文件夹不可用：{e}。请重新选择「更换文件夹…」。"))?,
        (None, None) => return Err("尚未选择导出目标文件夹，请先点「导出到文件夹…」。".into()),
    };
    // 目标文件夹按收藏范围记忆；换了文件夹就从该范围的新清单开始，旧文件夹里的文件不删不动。
    let changed_folder = match &remembered { Some(old) => !old.eq_ignore_ascii_case(&target_dir), None => true };
    conn.execute(
        "INSERT INTO favorite_exports(scope_key,target_dir,updated_at) VALUES(?1,?2,?3)
         ON CONFLICT(scope_key) DO UPDATE SET target_dir=excluded.target_dir,updated_at=excluded.updated_at",
        params![scope.key, target_dir, now()],
    )
    .map_err(err)?;
    if changed_folder { conn.execute("DELETE FROM favorite_export_items WHERE scope_key=?1", [&scope.key]).map_err(err)?; }

    let dir = Path::new(&target_dir);
    let manifest = load_manifest(&conn, &scope.key)?;
    let mut reserved: HashSet<String> = manifest.values().map(|item| item.target_name.to_lowercase()).collect();
    let scope_ids: HashSet<&str> = assets.iter().map(|asset| asset.id.as_str()).collect();
    let mut result = FavoriteExportResult { scope_key: scope.key.clone(), target_dir: target_dir.clone(), total: assets.len() as u64, ..Default::default() };
    for asset in &assets {
        let expected = match verify_source(asset) {
            Ok(identity) => identity,
            Err(reason) => {
                result.unavailable += 1;
                if result.notes.len() < NOTE_LIMIT { result.notes.push(format!("{}：{reason}，已跳过。", asset.name)); }
                continue;
            }
        };
        let previous = manifest.get(&asset.id);
        match export_one(&conn, &scope.key, dir, &mut reserved, asset, &expected, previous) {
            Ok((outcome, final_name)) => {
                match outcome {
                    Outcome::Added => result.added += 1,
                    Outcome::Updated => result.updated += 1,
                    Outcome::Restored => result.restored += 1,
                    Outcome::ConflictSaved => {
                        result.conflict_saved += 1;
                        if result.notes.len() < NOTE_LIMIT {
                            result.notes.push(format!("{}：目标同名位置已有其他文件或副本被改动，未覆盖，已另存为「{final_name}」。", asset.name));
                        }
                    }
                    Outcome::Skipped => result.skipped += 1,
                }
                if outcome != Outcome::Skipped && final_name != sanitize_file_name(&asset.name) { result.renamed += 1; }
                reserved.insert(final_name.to_lowercase());
            }
            Err(reason) => {
                result.failed += 1;
                if result.notes.len() < NOTE_LIMIT { result.notes.push(format!("{}：导出失败（{reason}）。", asset.name)); }
            }
        }
    }
    // 只增不删：清单里已不在当前收藏范围的旧导出不清理，只统计仍存在的数量用于回报。
    for item in manifest.values() {
        if scope_ids.contains(item.asset_id.as_str()) { continue; }
        if leaf_ok(&item.target_name) && !matches!(target_state(&dir.join(&item.target_name))?, TargetState::Missing) { result.kept_old += 1; }
    }
    result.exported_count = conn.query_row("SELECT COUNT(*) FROM favorite_export_items WHERE scope_key=?1", [&scope.key], |r| r.get(0)).map_err(err)?;
    Ok(result)
}

#[tauri::command]
pub async fn favorite_export_status(
    library: String, favorite_group: Option<String>, favorite_ungrouped: Option<bool>, state: tauri::State<'_, CatalogState>,
) -> Result<FavoriteExportStatus, String> {
    let db = state.inner.db_path.clone();
    tauri::async_runtime::spawn_blocking(move || status(&db, &library, favorite_group.as_deref(), favorite_ungrouped.unwrap_or(false))).await.map_err(err)?
}

#[tauri::command]
pub async fn favorite_export_run(
    library: String, favorite_group: Option<String>, favorite_ungrouped: Option<bool>, folder: Option<String>, state: tauri::State<'_, CatalogState>,
) -> Result<FavoriteExportResult, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = export_lock().lock().map_err(|_| "收藏导出正在被占用，请稍后重试。".to_string())?;
        state.with_idle(|db| run(db, &library, favorite_group.as_deref(), favorite_ungrouped.unwrap_or(false), folder.as_deref()))
    })
    .await
    .map_err(err)?
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture { root: PathBuf, catalog: Option<CatalogState> }
    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("sfx-favorite-export-{}", Uuid::new_v4()));
            fs::create_dir(&root).unwrap();
            let root = fs::canonicalize(root).unwrap();
            for name in ["a", "b", "out", "out2"] { fs::create_dir(root.join(name)).unwrap(); }
            let catalog = CatalogState::new(root.join("catalog.sqlite")).unwrap();
            Self { root, catalog: Some(catalog) }
        }
        fn db(&self) -> PathBuf { self.catalog.as_ref().unwrap().database_path() }
        fn out(&self, name: &str) -> String { preview_root(&self.root.join(name).display().to_string()).unwrap() }
        fn asset(&self, dir: &str, name: &str, content: &[u8], library: &str, favorite: bool, group: Option<&str>) -> String {
            let path = self.root.join(dir).join(name);
            fs::write(&path, content).unwrap();
            let identity = identity_of(&fs::symlink_metadata(&path).unwrap()).unwrap();
            let id = Uuid::new_v4().to_string();
            let stored = path_string(&path).unwrap();
            let conn = connection(&self.db()).unwrap();
            conn.execute(
                "INSERT INTO assets(id,path_key,path,name,format,size,modified,rate,channels,duration,status) VALUES(?1,?2,?2,?3,'WAV',?4,?5,44100,1,0.1,'ready')",
                params![id, stored, name, identity.size as i64, identity.modified],
            ).unwrap();
            conn.execute("INSERT INTO asset_libraries(asset_id,library) VALUES(?1,?2)", params![id, library]).unwrap();
            if favorite { conn.execute("INSERT INTO user_metadata(asset_id,favorite,favorite_group) VALUES(?1,1,?2)", params![id, group]).unwrap(); }
            id
        }
        /// 模拟重新扫描后的库记录：源文件内容变化，库里的 size/modified 跟着更新。
        fn rescan_source(&self, id: &str, content: &[u8]) {
            let conn = connection(&self.db()).unwrap();
            let path: String = conn.query_row("SELECT path FROM assets WHERE id=?1", [id], |r| r.get(0)).unwrap();
            fs::write(&path, content).unwrap();
            let identity = identity_of(&fs::symlink_metadata(&path).unwrap()).unwrap();
            conn.execute("UPDATE assets SET size=?2,modified=?3 WHERE id=?1", params![id, identity.size as i64, identity.modified]).unwrap();
        }
        fn target_files(&self, dir: &str) -> Vec<String> {
            let mut names: Vec<String> = fs::read_dir(self.root.join(dir)).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().to_string()).collect();
            names.sort();
            names
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) { self.catalog.take(); let _ = fs::remove_dir_all(&self.root); }
    }

    #[test]
    fn favorite_export_is_incremental_only_adds_and_never_deletes() {
        let f = Fixture::new();
        let door = f.asset("a", "门.wav", b"door-A", "sound", true, Some("环境"));
        let wind = f.asset("b", "风.wav", b"wind-B-original", "sound", true, Some("环境"));
        let _rain = f.asset("a", "雨.wav", b"rain", "sound", true, Some("天气"));
        let _step = f.asset("a", "脚步.wav", b"step", "sound", true, None);
        let _voice = f.asset("a", "旁白.wav", b"voice", "sound", false, None);
        let _bgm = f.asset("a", "配乐.wav", b"music", "music", true, Some("环境"));
        let target = f.out("out");
        let before = status(&f.db(), "sound", Some("环境"), false).unwrap();
        assert_eq!(before.target_dir, None);
        assert_eq!((before.scope_total, before.exported_count), (2, 0));
        assert!(run(&f.db(), "sound", Some("环境"), false, None).is_err(), "首次没有目标文件夹必须报错");

        let first = run(&f.db(), "sound", Some("环境"), false, Some(target.as_str())).unwrap();
        assert_eq!((first.total, first.added, first.updated, first.restored, first.conflict_saved, first.skipped, first.unavailable, first.failed, first.kept_old), (2, 2, 0, 0, 0, 0, 0, 0, 0));
        assert_eq!(first.target_dir, target);
        assert_eq!(fs::read(f.root.join("out/门.wav")).unwrap(), b"door-A");
        assert_eq!(fs::read(f.root.join("out/风.wav")).unwrap(), b"wind-B-original");
        assert_eq!(fs::read(f.root.join("a/门.wav")).unwrap(), b"door-A", "只读取源文件，不改写");
        assert_eq!(status(&f.db(), "sound", Some("环境"), false).unwrap().target_dir, Some(target.clone()));
        assert_eq!(status(&f.db(), "sound", None, false).unwrap().target_dir, None, "其他收藏范围互不影响");
        assert_eq!(status(&f.db(), "sound", None, true).unwrap().target_dir, None);

        let second = run(&f.db(), "sound", Some("环境"), false, None).unwrap();
        assert_eq!((second.added, second.updated, second.restored, second.conflict_saved, second.skipped, second.kept_old), (0, 0, 0, 0, 2, 0), "再次更新导出：均已是最新则跳过");

        // 新收藏一个、源内容变化并重扫、取消收藏一个：只增/更新，不删旧导出。
        let _thunder = f.asset("a", "雷.wav", b"thunder-E", "sound", true, Some("环境"));
        f.rescan_source(&wind, b"wind-B-updated-longer");
        set_favorite(&f.db(), &door, false).unwrap();
        let third = run(&f.db(), "sound", Some("环境"), false, None).unwrap();
        assert_eq!(third.total, 2);
        assert_eq!((third.added, third.updated, third.restored, third.conflict_saved, third.skipped, third.kept_old), (1, 1, 0, 0, 0, 1));
        assert_eq!(fs::read(f.root.join("out/风.wav")).unwrap(), b"wind-B-updated-longer");
        assert_eq!(fs::read(f.root.join("out/雷.wav")).unwrap(), b"thunder-E");
        assert_eq!(fs::read(f.root.join("out/门.wav")).unwrap(), b"door-A", "取消收藏后的旧导出保留不删");

        // 目标文件被删：按记录名补回。
        fs::remove_file(f.root.join("out/雷.wav")).unwrap();
        let fourth = run(&f.db(), "sound", Some("环境"), false, None).unwrap();
        assert_eq!((fourth.added, fourth.updated, fourth.restored, fourth.conflict_saved, fourth.skipped), (0, 0, 1, 0, 1));
        assert_eq!(fs::read(f.root.join("out/雷.wav")).unwrap(), b"thunder-E");

        // 目标文件被外部修改：绝不覆盖，改名另存「名称 (2)」，之后增量沿清单里的新名字走。
        fs::write(f.root.join("out/风.wav"), b"external edit").unwrap();
        let fifth = run(&f.db(), "sound", Some("环境"), false, None).unwrap();
        assert_eq!((fifth.added, fifth.updated, fifth.restored, fifth.conflict_saved, fifth.skipped, fifth.renamed), (0, 0, 0, 1, 1, 1));
        assert_eq!(fs::read(f.root.join("out/风.wav")).unwrap(), b"external edit", "外部改动不被覆盖");
        assert_eq!(fs::read(f.root.join("out/风 (2).wav")).unwrap(), b"wind-B-updated-longer");
        assert_eq!(fifth.notes.len(), 1);
        let sixth = run(&f.db(), "sound", Some("环境"), false, None).unwrap();
        assert_eq!((sixth.added, sixth.updated, sixth.conflict_saved, sixth.skipped, sixth.kept_old), (0, 0, 0, 2, 1));
        assert_eq!(sixth.renamed, 0, "跳过项不重复计入改名");

        // 更换目标文件夹：从新清单开始，旧目录文件原样保留。
        let target2 = f.out("out2");
        let moved = run(&f.db(), "sound", Some("环境"), false, Some(target2.as_str())).unwrap();
        assert_eq!((moved.added, moved.skipped, moved.kept_old), (2, 0, 0));
        assert_eq!(fs::read(f.root.join("out2/风.wav")).unwrap(), b"wind-B-updated-longer");
        assert_eq!(fs::read(f.root.join("out2/雷.wav")).unwrap(), b"thunder-E");
        assert_eq!(fs::read(f.root.join("out/门.wav")).unwrap(), b"door-A");
        assert_eq!(fs::read(f.root.join("out/风.wav")).unwrap(), b"external edit");
        assert_eq!(status(&f.db(), "sound", Some("环境"), false).unwrap().target_dir, Some(target2));
        for dir in ["out", "out2"] {
            assert!(f.target_files(dir).iter().all(|name| !name.ends_with(".partial") && !name.starts_with('.')), "不残留半成品文件");
        }
    }

    #[test]
    fn favorite_export_renames_name_conflicts_and_skips_unavailable_sources() {
        let f = Fixture::new();
        let _first = f.asset("a", "爆炸.wav", b"first-boom", "sound", true, None);
        let _second = f.asset("b", "爆炸.wav", b"second-boom", "sound", true, None);
        let _missing = f.asset("a", "丢失.wav", b"will-be-missing", "sound", true, None);
        let changed = f.asset("a", "变化.wav", b"before", "sound", true, None);
        let weird = f.asset("a", "按行.wav", b"weird", "sound", true, None);
        {
            let conn = connection(&f.db()).unwrap();
            conn.execute("UPDATE assets SET name=?2 WHERE id=?1", params![weird, "a:b?.wav"]).unwrap();
        }
        fs::remove_file(f.root.join("a/丢失.wav")).unwrap();
        fs::write(f.root.join("a/变化.wav"), b"changed-on-disk").unwrap();
        fs::write(f.root.join("out/爆炸.wav"), b"foreign-keep").unwrap();
        let target = f.out("out");

        let result = run(&f.db(), "sound", None, true, Some(target.as_str())).unwrap();
        assert_eq!((result.total, result.added, result.skipped, result.unavailable, result.failed, result.renamed), (5, 3, 0, 2, 0, 2));
        assert_eq!(fs::read(f.root.join("out/爆炸.wav")).unwrap(), b"foreign-keep", "既有外部文件不覆盖");
        let mut written = vec![fs::read(f.root.join("out/爆炸 (2).wav")).unwrap(), fs::read(f.root.join("out/爆炸 (3).wav")).unwrap()];
        written.sort();
        assert_eq!(written, vec![b"first-boom".to_vec(), b"second-boom".to_vec()], "两首同名素材分别落盘到 (2)/(3)，不覆盖外部同名文件");
        assert_eq!(fs::read(f.root.join("out/a_b_.wav")).unwrap(), b"weird", "非法文件名字符被替换为下划线");
        assert!(!f.root.join("out/丢失.wav").exists());
        assert!(!f.root.join("out/变化.wav").exists());
        assert_eq!(result.notes.len(), 2);

        let again = run(&f.db(), "sound", None, true, None).unwrap();
        assert_eq!((again.added, again.skipped, again.unavailable, again.renamed), (0, 3, 2, 0));

        // 源文件修复并重扫后，缺失素材自动补导出；仍缺失的继续跳过。
        f.rescan_source(&changed, b"after-fix");
        let recovered = run(&f.db(), "sound", None, true, None).unwrap();
        assert_eq!((recovered.added, recovered.skipped, recovered.unavailable), (1, 3, 1));
        assert_eq!(fs::read(f.root.join("out/变化.wav")).unwrap(), b"after-fix");

        // 目标副本被换成同名文件夹：不覆盖、不进入，另取可用名。
        fs::remove_file(f.root.join("out/爆炸 (2).wav")).unwrap();
        fs::create_dir(f.root.join("out/爆炸 (2).wav")).unwrap();
        let occupied = run(&f.db(), "sound", None, true, None).unwrap();
        assert_eq!((occupied.conflict_saved, occupied.renamed, occupied.skipped, occupied.unavailable), (1, 1, 3, 1));
        assert!(f.root.join("out/爆炸 (2).wav").is_dir(), "占用原记录名的文件夹原样保留");
        let mut both = vec![fs::read(f.root.join("out/爆炸 (3).wav")).unwrap(), fs::read(f.root.join("out/爆炸 (4).wav")).unwrap()];
        both.sort();
        assert_eq!(both, vec![b"first-boom".to_vec(), b"second-boom".to_vec()], "被占用的那份另存到 (4)，另一份保持 (3)");
        assert_eq!(fs::read(f.root.join("out/爆炸.wav")).unwrap(), b"foreign-keep");
    }

    #[test]
    fn favorite_export_scopes_are_validated_and_remembered_separately() {
        let f = Fixture::new();
        let _sfx = f.asset("a", "音效.wav", b"sfx", "sound", true, Some("组"));
        let _bgm = f.asset("a", "音乐.wav", b"bgm", "music", true, None);
        let target = f.out("out");
        assert!(run(&f.db(), "sound", Some("组"), true, Some(target.as_str())).is_err(), "不能同时指定分组和未分组");
        assert!(run(&f.db(), "video", None, false, Some(target.as_str())).is_err());
        assert!(run(&f.db(), "sound", Some(&"长".repeat(41)), false, Some(target.as_str())).is_err());
        assert!(run(&f.db(), "sound", None, true, Some(target.as_str())).is_err(), "空范围不导出");
        assert_eq!(status(&f.db(), "sound", None, true).unwrap().target_dir, None, "空范围失败不记忆文件夹");

        let r1 = run(&f.db(), "sound", Some("组"), false, Some(target.as_str())).unwrap();
        assert_eq!(r1.added, 1);
        let r2 = run(&f.db(), "music", None, false, Some(target.as_str())).unwrap();
        assert_eq!(r2.added, 1);
        assert_eq!(fs::read(f.root.join("out/音效.wav")).unwrap(), b"sfx");
        assert_eq!(fs::read(f.root.join("out/音乐.wav")).unwrap(), b"bgm");
        assert_eq!(status(&f.db(), "sound", Some("组"), false).unwrap().exported_count, 1);
        assert_eq!(status(&f.db(), "music", None, false).unwrap().exported_count, 1);
        assert_eq!(status(&f.db(), "sound", None, true).unwrap().exported_count, 0);
        assert_eq!(status(&f.db(), "sound", Some("组"), false).unwrap().target_dir, Some(target.clone()));
        assert_eq!(status(&f.db(), "music", None, false).unwrap().target_dir, Some(target));
        assert!(fs::read_dir(f.root.join("out")).unwrap().all(|entry| !entry.unwrap().file_name().to_string_lossy().ends_with(".partial")));

        assert_eq!(sanitize_file_name("CON.wav"), "_CON.wav");
        assert_eq!(sanitize_file_name("com1"), "_com1");
        assert_eq!(sanitize_file_name("a/b:c*.wav"), "b_c_.wav");
        assert_eq!(sanitize_file_name("  ..  "), "audio");
        assert_eq!(sanitize_file_name("trail. "), "trail");
    }
}
