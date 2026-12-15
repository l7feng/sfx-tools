//! 设置页后端：存储位置（D:\Apps\sfxtools 五子目录）、波形缓存治理、临时产物清理、缓存预生成、数据备份、输出设备枚举。
//!
//! 安全边界（务必保持）：
//! - 只扫描/删除本模块白名单内的缓存目录里的普通文件；拒符号链接，不递归子目录。
//! - 绝不触碰 catalog.sqlite（除备份/迁移时只读读取）、用户素材、模型目录与白名单之外的路径。
//! - 备份每次新建目录、独占创建，永不覆盖旧备份；只写应用自己的备份目录。
//! - 存储路径（data / library / waveforms / clips）写入默认根下的 `data\storage.json`，下次启动生效；
//!   写入前校验绝对路径、目录可写、无符号链接，且不能与其它存储目录相同或互相包含。
//!   程序目录（app\）随安装位置固定，只读展示。

use cpal::traits::{DeviceTrait, HostTrait};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use uuid::Uuid;

use crate::storage::{self, StorageConfig, StoragePaths};

/// 波形缓存组：目录名相对 waveforms 根。新增缓存目录必须显式登记才会被统计/清理。
pub const WAVE_GROUPS: &[(&str, &str)] = &[
    ("waveforms-v1", "列表波形"),
    ("waveforms-mini-v1", "简化小波形"),
    ("full-wave-v1", "完整波形"),
    ("visual-analysis-v1", "高级频谱/RMS"),
];
/// 可再生临时产物组（位于 clips 根下）：处理结果、叠层渲染、拖拽临时片段。
pub const CLIP_TEMP_GROUPS: &[(&str, &str)] = &[
    ("audio-tools-v1", "音频工具结果"),
    ("layer-renders-v1", "叠层渲染结果"),
    ("clip-drag-v1", "拖拽临时片段"),
];
/// 可再生临时产物组（位于 data 根下）。
pub const DATA_TEMP_GROUPS: &[(&str, &str)] = &[("library-maintenance-v1", "库维护临时文件")];

#[derive(Clone, Serialize)]
pub struct CacheGroup {
    pub id: String,
    pub label: String,
    pub path: String,
    pub files: u64,
    pub bytes: u64,
}
#[derive(Clone, Serialize)]
pub struct RootInfo {
    pub kind: String,
    pub label: String,
    pub description: String,
    /// 配置里保存的路径（下次启动生效）。
    pub path: String,
    /// 本次运行实际使用的路径。
    pub active_path: String,
    /// 标准默认路径（D:\Apps\sfxtools\<子目录>）。
    pub default_path: String,
    pub custom: bool,
    pub restart_required: bool,
    pub editable: bool,
    /// 已保存的自定义路径当前不可用、本次回退到默认目录时的提示。
    pub fallback_note: Option<String>,
    pub files: u64,
    pub bytes: u64,
}
#[derive(Clone, Serialize)]
pub struct MigrationNotice {
    pub time: String,
    pub legacy: String,
    /// copied / kept_existing / no_legacy
    pub catalog_status: String,
    pub catalog_bytes: u64,
    pub copied_files: u64,
    pub copied_bytes: u64,
    pub warnings: Vec<String>,
}
#[derive(Clone, Serialize)]
pub struct StorageInfo {
    pub enabled: bool,
    pub base: String,
    pub base_fallback: bool,
    pub config_path: String,
    pub database_bytes: u64,
    pub backup_root: String,
    pub roots: Vec<RootInfo>,
    pub wave_groups: Vec<CacheGroup>,
    pub temp_groups: Vec<CacheGroup>,
    pub migration: Option<MigrationNotice>,
    pub restart_required: bool,
}
#[derive(Clone, Serialize, Default)]
pub struct CleanResult {
    pub files: u64,
    pub bytes: u64,
    pub groups: usize,
}
#[derive(Clone, Serialize)]
pub struct Pregenerate {
    pub status: String,
    pub total: usize,
    pub done: usize,
    pub skipped: usize,
    pub failed: usize,
    pub error: Option<String>,
    pub current: Option<String>,
    pub cancelable: bool,
}
#[derive(Clone, Serialize)]
pub struct OutputDevice {
    pub id: String,
    pub name: String,
}
#[derive(Clone, Serialize)]
pub struct BackupItem {
    pub name: String,
    pub path: String,
    pub bytes: u64,
    pub created: String,
}
#[derive(Clone, Serialize)]
pub struct BackupResult {
    pub name: String,
    pub path: String,
    pub bytes: u64,
    pub catalog_bytes: u64,
    pub integrity: String,
    pub manifest: String,
}

#[derive(Clone)]
pub struct SettingsState {
    job: Arc<Mutex<Option<Pregenerate>>>,
    cancel: Arc<AtomicBool>,
    running: Arc<AtomicBool>,
}

impl SettingsState {
    pub fn new() -> Self {
        Self {
            job: Arc::new(Mutex::new(None)),
            cancel: Arc::new(AtomicBool::new(false)),
            running: Arc::new(AtomicBool::new(false)),
        }
    }
}

fn err(error: impl std::fmt::Display) -> String {
    error.to_string()
}

/// 路径安全检查：绝对路径、不含 `..`、各级祖先均无符号链接。
fn safe_dir(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    if path.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
        return false;
    }
    path.ancestors().all(|p| match fs::symlink_metadata(p) {
        Ok(meta) => !meta.file_type().is_symlink(),
        Err(_) => true,
    })
}

/// 当前进程实际使用的波形缓存根（player 波形缓存也走这里）。
pub fn cache_root() -> PathBuf {
    storage::waveforms_dir()
}
pub fn wave_dir(simple: bool) -> PathBuf {
    cache_root().join(if simple { "waveforms-mini-v1" } else { "waveforms-v1" })
}
pub fn cache_enabled() -> bool {
    storage::config_snapshot().map(|config| config.cache_enabled).unwrap_or(true)
}

fn scan_group(root: &Path, id: &str, label: &str) -> CacheGroup {
    let dir = root.join(id);
    let mut files = 0u64;
    let mut bytes = 0u64;
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else { continue };
            if meta.is_file() && !meta.file_type().is_symlink() {
                files += 1;
                bytes = bytes.saturating_add(meta.len());
            }
        }
    }
    CacheGroup { id: id.to_string(), label: label.to_string(), path: dir.display().to_string(), files, bytes }
}

/// 只删白名单组目录里的普通文件；不递归、不跟随链接、不删目录本身。
fn clear_groups(root: &Path, ids: &HashSet<String>, allowed: &[(&str, &str)]) -> Result<CleanResult, String> {
    let mut out = CleanResult::default();
    for (id, _) in allowed {
        if !ids.contains(*id) {
            continue;
        }
        let dir = root.join(id);
        if !safe_dir(&dir) {
            return Err(format!("缓存目录不安全，已停止清理：{}", dir.display()));
        }
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        out.groups += 1;
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else { continue };
            if !meta.is_file() || meta.file_type().is_symlink() {
                continue;
            }
            if fs::remove_file(&path).is_ok() {
                out.files += 1;
                out.bytes = out.bytes.saturating_add(meta.len());
            }
        }
    }
    Ok(out)
}

/// 清理全部可再生临时产物：clips 下的处理结果/叠层/拖拽片段 + data 下的库维护临时文件。
fn clear_temp_all(paths: &StoragePaths) -> Result<CleanResult, String> {
    let clip_ids: HashSet<String> = CLIP_TEMP_GROUPS.iter().map(|(id, _)| id.to_string()).collect();
    let data_ids: HashSet<String> = DATA_TEMP_GROUPS.iter().map(|(id, _)| id.to_string()).collect();
    let mut total = clear_groups(&paths.clips_dir, &clip_ids, CLIP_TEMP_GROUPS)?;
    let data = clear_groups(&paths.data_dir, &data_ids, DATA_TEMP_GROUPS)?;
    total.files += data.files;
    total.bytes = total.bytes.saturating_add(data.bytes);
    total.groups += data.groups;
    Ok(total)
}

fn file_size(path: &Path) -> u64 {
    fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

/// 目录顶层文件大小之和（备份目录体积用，不递归子目录）。
fn dir_size(path: &Path) -> u64 {
    fs::read_dir(path)
        .map(|entries| entries.flatten().filter_map(|e| fs::metadata(e.path()).ok()).map(|m| m.len()).sum())
        .unwrap_or(0)
}

/// 递归统计文件数与字节数；跳过符号链接，读不到的项直接忽略。
fn tree_size(root: &Path) -> (u64, u64) {
    let mut files = 0u64;
    let mut bytes = 0u64;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else { continue };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                stack.push(path);
            } else if meta.is_file() {
                files += 1;
                bytes = bytes.saturating_add(meta.len());
            }
        }
    }
    (files, bytes)
}

fn sum_groups(groups: &[CacheGroup]) -> (u64, u64) {
    (
        groups.iter().map(|g| g.files).sum(),
        groups.iter().map(|g| g.bytes).sum(),
    )
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(err)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buffer).map_err(err)?;
        if n == 0 {
            break;
        }
        hasher.update(&buffer[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn raw_override<'a>(config: &'a StorageConfig, kind: &str) -> Option<&'a str> {
    match kind {
        "data" => config.data_dir.as_deref(),
        "library" => config.library_dir.as_deref(),
        "waveforms" => config.waveforms_dir.as_deref(),
        "clips" => config.clips_dir.as_deref(),
        _ => None,
    }
}

fn kind_label(kind: &str) -> &'static str {
    match kind {
        "app" => "程序目录（app）",
        "data" => "软件数据（data）",
        "library" => "素材库（library）",
        "waveforms" => "波形缓存（waveforms）",
        "clips" => "片段导出（clips）",
        _ => "存储目录",
    }
}

/// 两个目录相同或互相包含（Windows 盘符大小写不敏感）。
fn overlaps(left: &Path, right: &Path) -> bool {
    let a = PathBuf::from(left.to_string_lossy().to_lowercase());
    let b = PathBuf::from(right.to_string_lossy().to_lowercase());
    a == b || a.starts_with(&b) || b.starts_with(&a)
}

fn build_storage_info() -> StorageInfo {
    let paths = storage::active();
    let config = storage::config_snapshot().unwrap_or_default();
    let resolved = storage::resolve_paths_for(&paths.base, &config, paths.base_is_fallback, &paths.app_dir);

    let wave_groups: Vec<CacheGroup> = WAVE_GROUPS
        .iter()
        .map(|(id, label)| scan_group(&paths.waveforms_dir, id, label))
        .collect();
    let mut temp_groups: Vec<CacheGroup> = CLIP_TEMP_GROUPS
        .iter()
        .map(|(id, label)| scan_group(&paths.clips_dir, id, label))
        .collect();
    temp_groups.extend(
        DATA_TEMP_GROUPS
            .iter()
            .map(|(id, label)| scan_group(&paths.data_dir, id, label)),
    );

    let (library_files, library_bytes) = tree_size(&paths.library_dir);
    let (data_files, data_bytes) = tree_size(&paths.data_dir);
    let (clip_files, clip_bytes) = tree_size(&paths.clips_dir);
    let (wave_files, wave_bytes) = sum_groups(&wave_groups);

    let default_base = &paths.base;
    let make = |kind: &str, label: &str, description: &str, configured: &Path, active: &Path, default: &Path, editable: bool, files: u64, bytes: u64| {
        let custom = !storage::same_path(configured, default);
        let restart_required = !storage::same_path(configured, active);
        // 只有「已保存的自定义路径不可用 → 解析回退到默认」时提示；保存了默认路径本身不算。
        let fallback_note = match raw_override(&config, kind) {
            Some(raw) if !raw.trim().is_empty() => match storage::normalize_input(raw) {
                Ok(saved) if !storage::same_path(&saved, default) && storage::same_path(configured, default) => {
                    Some("已保存的自定义路径当前不可用，本次回退到默认目录。".to_string())
                }
                Err(_) if storage::same_path(configured, default) => {
                    Some("已保存的自定义路径无效，本次回退到默认目录。".to_string())
                }
                _ => None,
            },
            _ => None,
        };
        RootInfo {
            kind: kind.to_string(),
            label: label.to_string(),
            description: description.to_string(),
            path: configured.display().to_string(),
            active_path: active.display().to_string(),
            default_path: default.display().to_string(),
            custom,
            restart_required,
            editable,
            fallback_note,
            files,
            bytes,
        }
    };

    // 程序目录不递归统计体积（debug 构建目录可能非常大），只展示位置。
    let app = make(
        "app",
        "程序目录",
        "程序本体（exe、README、图标、SHA256SUMS）；随安装位置固定",
        &paths.app_dir,
        &paths.app_dir,
        &PathBuf::from(storage::DEFAULT_BASE).join("app"),
        false,
        0,
        0,
    );
    let data = make(
        "data",
        "软件信息（data）",
        "账号与授权、界面布局（WebView2）、日志、数据备份与存储配置",
        &resolved.data_dir,
        &paths.data_dir,
        &default_base.join("data"),
        true,
        data_files,
        data_bytes,
    );
    let library = make(
        "library",
        "素材库索引（library）",
        "catalog.sqlite：素材路径、标签、收藏分组、播放列表、备注、历史等全部库信息",
        &resolved.library_dir,
        &paths.library_dir,
        &default_base.join("library"),
        true,
        library_files,
        library_bytes,
    );
    let waveforms = make(
        "waveforms",
        "波形缓存（waveforms）",
        "列表波形、完整波形与频谱缓存的根目录，可再生、可随时清空",
        &resolved.waveforms_dir,
        &paths.waveforms_dir,
        &default_base.join("waveforms"),
        true,
        wave_files,
        wave_bytes,
    );
    let clips = make(
        "clips",
        "片段导出（clips）",
        "导出/拖拽的默认目录：片段 WAV、处理结果、叠层渲染与拖拽临时片段",
        &resolved.clips_dir,
        &paths.clips_dir,
        &default_base.join("clips"),
        true,
        clip_files,
        clip_bytes,
    );
    let roots = vec![app, data, library, waveforms, clips];
    let restart_required = roots.iter().any(|root| root.restart_required);

    let migration = storage::read_migration_report(&paths).map(|report| MigrationNotice {
        time: report.time,
        legacy: report.legacy,
        catalog_status: report.catalog_status,
        catalog_bytes: report.catalog_bytes,
        copied_files: report.copied_files,
        copied_bytes: report.copied_bytes,
        warnings: report.warnings,
    });

    StorageInfo {
        enabled: config.cache_enabled,
        base: paths.base.display().to_string(),
        base_fallback: paths.base_is_fallback,
        config_path: paths.config_file().display().to_string(),
        database_bytes: file_size(&paths.db_path),
        backup_root: storage::backup_dir().display().to_string(),
        roots,
        wave_groups,
        temp_groups,
        migration,
        restart_required,
    }
}

// ─────────────────────────── Tauri 命令 ───────────────────────────

#[tauri::command]
pub fn settings_storage_info() -> StorageInfo {
    build_storage_info()
}

/// 修改 data / library / waveforms / clips 的路径；`path = None` 恢复默认。
/// 保存后在下次启动生效，界面通过返回的 `restart_required` 与 `active_path` 明确展示。
#[tauri::command]
pub fn settings_storage_set_path(kind: String, path: Option<String>) -> Result<StorageInfo, String> {
    let kind = kind.trim();
    if kind == "app" {
        return Err("程序目录随安装位置固定，不能在这里修改；如需整体搬家，请移动整个 D:\\Apps\\sfxtools 文件夹后重新创建快捷方式。".into());
    }
    if !["data", "library", "waveforms", "clips"].contains(&kind) {
        return Err("未知的存储目录类型。".into());
    }
    let validated = match path.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        None => None,
        Some(raw) => Some(storage::validate_user_dir(raw)?),
    };
    let paths = storage::active();
    let shared = storage::config_arc().ok_or("存储配置尚未初始化。")?;
    {
        let mut config = shared.lock().map_err(|_| "存储配置锁不可用。".to_string())?;
        let mut next = config.clone();
        let value = validated.as_ref().map(|value| value.display().to_string());
        match kind {
            "data" => next.data_dir = value,
            "library" => next.library_dir = value,
            "waveforms" => next.waveforms_dir = value,
            "clips" => next.clips_dir = value,
            _ => unreachable!(),
        }
        let resolved = storage::resolve_paths_for(&paths.base, &next, paths.base_is_fallback, &paths.app_dir);
        // 用户明确选定的目录必须原样生效（校验通过后解析结果应等于所选目录）。
        if let Some(chosen) = validated.as_ref() {
            let accepted = match kind {
                "data" => &resolved.data_dir,
                "library" => &resolved.library_dir,
                "waveforms" => &resolved.waveforms_dir,
                "clips" => &resolved.clips_dir,
                _ => unreachable!(),
            };
            if !storage::same_path(chosen, accepted) {
                return Err("所选目录未通过校验，未保存。".into());
            }
        }
        let mine = match kind {
            "data" => &resolved.data_dir,
            "library" => &resolved.library_dir,
            "waveforms" => &resolved.waveforms_dir,
            "clips" => &resolved.clips_dir,
            _ => unreachable!(),
        };
        let others = [
            ("app", &resolved.app_dir),
            ("data", &resolved.data_dir),
            ("library", &resolved.library_dir),
            ("waveforms", &resolved.waveforms_dir),
            ("clips", &resolved.clips_dir),
        ];
        for (other_kind, other_path) in others {
            if other_kind != kind && overlaps(mine, other_path) {
                return Err(format!(
                    "所选目录与「{}」相同或互相包含，请为每类文件选择独立目录。",
                    kind_label(other_kind)
                ));
            }
        }
        storage::write_config_file(&paths.config_dir, &next)?;
        *config = next;
    }
    Ok(build_storage_info())
}

/// 片段/处理结果导出时用作「选择文件夹」对话框的初始目录（默认 `D:\Apps\sfxtools\clips`）。
#[tauri::command]
pub fn settings_clips_dir() -> Result<String, String> {
    let dir = storage::clips_dir();
    fs::create_dir_all(&dir).map_err(err)?;
    Ok(dir.display().to_string())
}

#[tauri::command]
pub fn settings_cache_set_enabled(enabled: bool) -> Result<StorageInfo, String> {
    let shared = storage::config_arc().ok_or("存储配置尚未初始化。")?;
    {
        let mut config = shared.lock().map_err(|_| "存储配置锁不可用。".to_string())?;
        let mut next = config.clone();
        next.cache_enabled = enabled;
        storage::write_config_file(&storage::active().config_dir, &next)?;
        *config = next;
    }
    Ok(build_storage_info())
}

#[tauri::command]
pub fn settings_cache_clear(groups: Vec<String>) -> Result<CleanResult, String> {
    let ids: HashSet<String> = groups.into_iter().collect();
    clear_groups(&cache_root(), &ids, WAVE_GROUPS)
}

#[tauri::command]
pub fn settings_temp_clear() -> Result<CleanResult, String> {
    clear_temp_all(&storage::active())
}

/// 只打开本应用自己的程序/数据/素材库/缓存/片段/备份目录（含其子目录），拒绝任意路径。
#[tauri::command]
pub fn settings_open_folder(path: String) -> Result<(), String> {
    let paths = storage::active();
    let config = storage::config_snapshot().unwrap_or_default();
    let resolved = storage::resolve_paths_for(&paths.base, &config, paths.base_is_fallback, &paths.app_dir);
    let candidate = storage::normalize_input(&path)?;
    let allowed = [
        paths.app_dir.clone(),
        paths.config_dir.clone(),
        paths.data_dir.clone(),
        paths.library_dir.clone(),
        paths.waveforms_dir.clone(),
        paths.clips_dir.clone(),
        resolved.data_dir.clone(),
        resolved.library_dir.clone(),
        resolved.waveforms_dir.clone(),
        resolved.clips_dir.clone(),
        storage::backup_dir(),
        resolved.data_dir.join("backup"),
    ];
    if !allowed.iter().any(|root| candidate == *root || candidate.starts_with(root)) {
        return Err("只能打开本应用的存储、缓存、片段、备份或程序目录。".into());
    }
    fs::create_dir_all(&candidate).map_err(err)?;
    crate::desktop::open_folder(&candidate)
}

// ── 缓存预生成 ──

fn set_job(state: &SettingsState, update: impl FnOnce(&mut Pregenerate)) {
    if let Ok(mut slot) = state.job.lock() {
        let job = slot.get_or_insert_with(|| Pregenerate {
            status: "running".into(),
            total: 0,
            done: 0,
            skipped: 0,
            failed: 0,
            error: None,
            current: None,
            cancelable: true,
        });
        update(job);
    }
}

#[tauri::command]
pub fn settings_cache_pregenerate(scope: String, library: Option<String>, folder: Option<String>, state: tauri::State<'_, SettingsState>) -> Result<(), String> {
    if !["all", "library", "folder"].contains(&scope.as_str()) {
        return Err("预生成范围无效。".into());
    }
    if state.running.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_err() {
        return Err("已有缓存预生成任务运行，请稍后重试。".into());
    }
    state.cancel.store(false, Ordering::Release);
    let inner = state.inner().clone();
    let db = storage::active().db_path;
    let dir = wave_dir(true);
    {
        let mut slot = inner.job.lock().map_err(|_| "任务状态锁不可用".to_string())?;
        *slot = Some(Pregenerate { status: "running".into(), total: 0, done: 0, skipped: 0, failed: 0, error: None, current: None, cancelable: true });
    }
    tauri::async_runtime::spawn_blocking(move || {
        let result = (|| -> Result<(), String> {
            let conn = rusqlite::Connection::open_with_flags(&db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(err)?;
            conn.busy_timeout(Duration::from_secs(5)).map_err(err)?;
            let mut sql = String::from("SELECT a.path FROM assets a WHERE a.status='ready'");
            let mut params: Vec<String> = Vec::new();
            if let Some(lib) = library.as_deref().filter(|v| *v == "sound" || *v == "music") {
                params.push(lib.to_string());
                sql.push_str(&format!(" AND EXISTS(SELECT 1 FROM asset_libraries l WHERE l.asset_id=a.id AND l.library=?{})", params.len()));
            }
            if scope == "folder" {
                if let Some(prefix) = folder.as_deref().filter(|v| !v.is_empty()) {
                    params.push(prefix.to_string());
                    let n = params.len();
                    sql.push_str(&format!(" AND substr(a.path,1,length(?{n}))=?{n}"));
                }
            }
            sql.push_str(" ORDER BY a.id LIMIT 100000");
            let mut statement = conn.prepare(&sql).map_err(err)?;
            let rows: Vec<String> = statement
                .query_map(rusqlite::params_from_iter(params.iter()), |r| r.get(0))
                .map_err(err)?.collect::<Result<Vec<_>, _>>().map_err(err)?;
            set_job(&inner, |job| job.total = rows.len());
            for path in rows {
                if inner.cancel.load(Ordering::Acquire) {
                    set_job(&inner, |job| job.status = "cancelled".into());
                    break;
                }
                let source = Path::new(&path);
                set_job(&inner, |job| job.current = Some(source.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| path.clone())));
                match crate::player::pregenerate_wave_cache(source, &dir, true) {
                    Ok(true) => set_job(&inner, |job| job.done += 1),
                    Ok(false) => set_job(&inner, |job| job.skipped += 1),
                    Err(_) => set_job(&inner, |job| job.failed += 1),
                }
            }
            set_job(&inner, |job| {
                if job.status == "running" {
                    job.status = "completed".into();
                }
                job.current = None;
                job.cancelable = false;
            });
            Ok(())
        })();
        if let Err(error) = result {
            set_job(&inner, |job| {
                job.status = "failed".into();
                job.error = Some(error);
                job.cancelable = false;
            });
        }
        inner.running.store(false, Ordering::Release);
    });
    Ok(())
}

#[tauri::command]
pub fn settings_cache_progress(state: tauri::State<'_, SettingsState>) -> Option<Pregenerate> {
    state.job.lock().ok().and_then(|slot| slot.clone())
}

#[tauri::command]
pub fn settings_cache_cancel(state: tauri::State<'_, SettingsState>) {
    state.cancel.store(true, Ordering::Release);
}

// ── 输出设备 ──

#[tauri::command]
pub fn settings_output_devices() -> Vec<OutputDevice> {
    let mut out = vec![OutputDevice { id: "default".into(), name: "系统默认".into() }];
    if let Ok(devices) = cpal::default_host().output_devices() {
        for device in devices {
            if let Ok(name) = device.name() {
                if !name.trim().is_empty() && !out.iter().any(|item| item.name == name) {
                    out.push(OutputDevice { id: name.clone(), name });
                }
            }
        }
    }
    out
}

/// 供 player 按名称查找设备；找不到就回落系统默认。
pub fn find_output_device(name: &str) -> Option<cpal::Device> {
    if name.trim().is_empty() || name == "default" {
        return None;
    }
    cpal::default_host().output_devices().ok()?.find(|device| {
        device.name().map(|value| value == name).unwrap_or(false)
    })
}

#[tauri::command]
pub fn settings_player_set_device(name: Option<String>, player: tauri::State<'_, crate::player::PlayerState>) -> Result<(), String> {
    player.set_output_device(name.unwrap_or_default());
    Ok(())
}

// ── 数据备份 ──

#[tauri::command]
pub fn settings_backup_list() -> Vec<BackupItem> {
    let root = storage::backup_dir();
    let Ok(entries) = fs::read_dir(&root) else { return vec![] };
    let mut items: Vec<BackupItem> = entries.flatten().filter_map(|entry| {
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).ok()?;
        if !meta.is_dir() || meta.file_type().is_symlink() {
            return None;
        }
        let name = path.file_name()?.to_string_lossy().into_owned();
        if !name.starts_with("backup-") {
            return None;
        }
        let manifest = path.join("manifest.json");
        let created = fs::read(&manifest).ok().and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
            .and_then(|value| value.get("created").and_then(|v| v.as_str()).map(str::to_owned))
            .unwrap_or_else(|| name.clone());
        Some(BackupItem { name, path: path.display().to_string(), bytes: dir_size(&path), created })
    }).collect();
    items.sort_by(|a, b| b.name.cmp(&a.name));
    items
}

/// 每次生成新目录，独占创建，绝不覆盖旧备份。
/// `snapshot` 是前端收集的 localStorage（主题/偏好/布局/列设置等），原样落盘。
#[tauri::command]
pub fn settings_backup_create(snapshot: Option<serde_json::Value>) -> Result<BackupResult, String> {
    let root = storage::backup_dir();
    fs::create_dir_all(&root).map_err(err)?;
    if !safe_dir(&root) {
        return Err("备份目录包含符号链接，已停止。".into());
    }
    let name = format!("backup-{}-{}", storage::stamp(), &Uuid::new_v4().to_string()[..8]);
    let target = root.join(&name);
    fs::create_dir(&target).map_err(err)?; // 已存在即失败，不覆盖

    let catalog = target.join("catalog.sqlite");
    // VACUUM INTO 生成一致性快照，且不会改写运行中的主库。
    let db_path = storage::active().db_path;
    let connection = rusqlite::Connection::open_with_flags(&db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(err)?;
    connection.execute("VACUUM INTO ?1", [catalog.display().to_string()]).map_err(err)?;
    let integrity: String = {
        let check = rusqlite::Connection::open_with_flags(&catalog, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(err)?;
        check.query_row("PRAGMA integrity_check", [], |row| row.get(0)).map_err(err)?
    };
    if integrity != "ok" {
        return Err("备份完整性校验未通过，已保留文件供调查。".into());
    }
    drop(connection);

    let settings = target.join("settings.json");
    fs::write(&settings, serde_json::to_vec_pretty(&snapshot.unwrap_or(serde_json::Value::Null)).map_err(err)?).map_err(err)?;
    let catalog_bytes = file_size(&catalog);
    let digest = sha256_file(&catalog)?;
    let created = storage::stamp();
    let manifest = serde_json::json!({
        "format": "sfx-tools-backup-v1",
        "created": created,
        "app_version": env!("CARGO_PKG_VERSION"),
        "catalog": { "file": "catalog.sqlite", "bytes": catalog_bytes, "sha256": digest, "integrity": integrity },
        "settings": "settings.json",
        "note": "恢复：退出程序后，把 catalog.sqlite 复制回素材库目录（默认 D:\\Apps\\sfxtools\\library，可在 设置→存储与缓存 查看当前路径；先自行保留现有文件）；settings.json 为界面设置快照，可按需手动参考。"
    });
    let manifest_path = target.join("manifest.json");
    fs::write(&manifest_path, serde_json::to_vec_pretty(&manifest).map_err(err)?).map_err(err)?;
    fs::write(target.join("README.txt"), "SFX Tools 数据备份\n\n包含：catalog.sqlite（素材库与收藏/评分/笔记/分类/播放列表/历史）、settings.json（主题、偏好、布局、列设置等界面快照）、manifest.json（校验信息）。\n\n每次备份都是独立目录，不会覆盖旧备份。恢复前请先退出程序并自行保留当前数据。\n").map_err(err)?;
    Ok(BackupResult {
        name,
        path: target.display().to_string(),
        bytes: dir_size(&target),
        catalog_bytes,
        integrity,
        manifest: manifest_path.display().to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!("sfx-settings-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        (root.clone(), root)
    }

    #[test]
    fn clear_only_removes_whitelisted_plain_files() {
        let (root, guard) = fixture();
        let wave = root.join("waveforms-v1");
        let other = root.join("catalog.sqlite");
        fs::create_dir_all(&wave).unwrap();
        fs::write(wave.join("a.json"), b"one").unwrap();
        fs::write(wave.join("b.tmp"), b"two").unwrap();
        fs::create_dir_all(wave.join("nested")).unwrap();
        fs::write(wave.join("nested/keep.json"), b"keep").unwrap();
        fs::write(&other, b"database").unwrap();
        let ids: HashSet<String> = ["waveforms-v1".to_string(), "catalog.sqlite".to_string(), "nope".to_string()].into_iter().collect();
        let result = clear_groups(&root, &ids, WAVE_GROUPS).unwrap();
        assert_eq!(result.files, 2);
        assert_eq!(result.bytes, 6);
        assert!(other.exists(), "不得触碰数据库文件");
        assert!(wave.join("nested/keep.json").exists(), "不递归子目录");
        fs::remove_dir_all(guard).unwrap();
    }

    #[test]
    fn temp_clear_spans_clips_and_data_but_keeps_catalog() {
        let (root, guard) = fixture();
        let base = root.join("base");
        let paths = storage::resolve_paths_for(&base, &StorageConfig::default(), false, &base.join("app"));
        for dir in [&paths.clips_dir, &paths.data_dir] {
            fs::create_dir_all(dir).unwrap();
        }
        fs::create_dir_all(paths.clips_dir.join("audio-tools-v1")).unwrap();
        fs::write(paths.clips_dir.join("audio-tools-v1/job.wav"), b"1234").unwrap();
        fs::create_dir_all(paths.clips_dir.join("clip-drag-v1")).unwrap();
        fs::write(paths.clips_dir.join("clip-drag-v1/clip.wav"), b"123456").unwrap();
        fs::create_dir_all(paths.clips_dir.join("keep-user-file")).unwrap();
        fs::write(paths.clips_dir.join("my-export.wav"), b"keep").unwrap();
        fs::create_dir_all(paths.data_dir.join("library-maintenance-v1")).unwrap();
        fs::write(paths.data_dir.join("library-maintenance-v1/hashes.sqlite"), b"db").unwrap();
        fs::create_dir_all(paths.data_dir.join("licensing-v1")).unwrap();
        fs::write(paths.data_dir.join("licensing-v1/license.json"), b"{}").unwrap();
        fs::create_dir_all(&paths.library_dir).unwrap();
        fs::write(paths.library_dir.join("catalog.sqlite"), b"catalog").unwrap();
        let result = clear_temp_all(&paths).unwrap();
        assert_eq!(result.files, 3);
        assert_eq!(result.bytes, 4 + 6 + 2);
        assert!(!paths.clips_dir.join("audio-tools-v1/job.wav").exists());
        assert!(!paths.clips_dir.join("clip-drag-v1/clip.wav").exists());
        assert!(!paths.data_dir.join("library-maintenance-v1/hashes.sqlite").exists());
        assert!(paths.clips_dir.join("my-export.wav").exists(), "用户导出文件不在清理白名单内");
        assert!(paths.clips_dir.join("keep-user-file").exists());
        assert!(paths.data_dir.join("licensing-v1/license.json").exists(), "账号数据不得被清理");
        assert_eq!(fs::read(paths.library_dir.join("catalog.sqlite")).unwrap(), b"catalog", "素材库不得被清理");
        fs::remove_dir_all(guard).unwrap();
    }

    #[test]
    fn scan_group_reports_only_plain_files() {
        let (root, guard) = fixture();
        let dir = root.join("full-wave-v1");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("a.json"), b"12345").unwrap();
        fs::create_dir_all(dir.join("sub")).unwrap();
        let group = scan_group(&root, "full-wave-v1", "完整波形");
        assert_eq!(group.files, 1);
        assert_eq!(group.bytes, 5);
        fs::remove_dir_all(guard).unwrap();
    }

    #[test]
    fn stamp_is_sortable_and_local() {
        let a = storage::stamp();
        assert_eq!(a.len(), 15);
        assert!(a.chars().all(|c| c.is_ascii_digit() || c == '-'));
    }

    #[test]
    fn safe_dir_rejects_relative_paths() {
        let (root, guard) = fixture();
        assert!(!safe_dir(Path::new("relative/cache")));
        assert!(safe_dir(&root));
        fs::remove_dir_all(guard).unwrap();
    }

    #[test]
    fn overlaps_detects_same_and_nested_directories() {
        assert!(overlaps(Path::new(r"D:\Apps\sfxtools\data"), Path::new(r"D:\Apps\sfxtools\data")));
        assert!(overlaps(Path::new(r"d:\APPS\SFXTOOLS\data"), Path::new(r"D:\Apps\sfxtools\data")));
        assert!(overlaps(Path::new(r"D:\Apps\sfxtools\data"), Path::new(r"D:\Apps\sfxtools")));
        assert!(overlaps(Path::new(r"D:\Apps\sfxtools"), Path::new(r"D:\Apps\sfxtools\waveforms")));
        assert!(!overlaps(Path::new(r"D:\Apps\sfxtools\data"), Path::new(r"D:\Apps\sfxtools\waveforms")));
        assert!(!overlaps(Path::new(r"D:\data"), Path::new(r"D:\database")));
    }

    #[test]
    fn output_devices_always_include_system_default() {
        let devices = settings_output_devices();
        assert_eq!(devices[0].id, "default");
        assert_eq!(devices[0].name, "系统默认");
    }
}
