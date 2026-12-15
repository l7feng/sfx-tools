//! 2026-12-15：存储布局统一到 `D:\Apps\sfxtools\` 五子目录标准，并负责首次启动的复制迁移。
//!
//! 标准布局（默认根 `D:\Apps\sfxtools`；D 盘不可写时整体回退到旧版 `%LOCALAPPDATA%\local.sfxtools.desktop`，
//! 回退后仍是同样的五子目录结构）：
//! - `app\`：程序本体（exe / README / ico / SHA256SUMS），路径随当前 exe 所在目录，只读展示；
//! - `data\`：软件信息——账号 licensing-v1、界面布局 webview\EBWebView、日志 logs\crash.log、
//!   备份 backup\、语义/模型索引、dedup/extapp 路径记忆，以及引导配置 `storage.json`；
//! - `library\`：素材索引 `catalog.sqlite`（及 WAL / 单实例锁）；
//! - `waveforms\`：波形缓存（waveforms-v1 / waveforms-mini-v1 / full-wave-v1 / visual-analysis-v1）；
//! - `clips\`：片段导出默认目录、处理结果与拖拽临时片段（audio-tools-v1 / layer-renders-v1 / clip-drag-v1）。
//!
//! 引导配置固定写在**默认根**的 `data\storage.json`（改了 data 路径也仍从这里读配置）。
//! 迁移边界：只在目标不存在时从旧位置复制；旧库/旧缓存/旧 WebView 数据原样保留，可回滚；
//! 目标已有 `catalog.sqlite` 时绝不覆盖；素材库无法一致性复制时阻止启动而不是静默建空库。

use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

pub const DEFAULT_BASE: &str = r"D:\Apps\sfxtools";
pub const LEGACY_APP_ID: &str = "local.sfxtools.desktop";
pub const CONFIG_FILE: &str = "storage.json";
pub const MIGRATION_REPORT: &str = "migration-report.json";
pub const MIGRATION_FORMAT: &str = "sfx-tools-storage-migration-v1";

fn default_true() -> bool {
    true
}

/// 可随时修改路径的四个数据/缓存根；`app\` 随安装位置固定，不在配置里。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct StorageConfig {
    #[serde(default = "default_true")]
    pub cache_enabled: bool,
    #[serde(default)]
    pub data_dir: Option<String>,
    #[serde(default)]
    pub library_dir: Option<String>,
    #[serde(default)]
    pub waveforms_dir: Option<String>,
    #[serde(default)]
    pub clips_dir: Option<String>,
    #[serde(default)]
    pub backup_root: Option<String>,
}

impl Default for StorageConfig {
    fn default() -> Self {
        Self {
            cache_enabled: true,
            data_dir: None,
            library_dir: None,
            waveforms_dir: None,
            clips_dir: None,
            backup_root: None,
        }
    }
}

/// 旧版 `%LOCALAPPDATA%\local.sfxtools.desktop\settings-cache.json` 的字段；只用于首次种子迁移。
#[derive(Deserialize, Default)]
struct LegacyCacheConfig {
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    custom_root: Option<String>,
    #[serde(default)]
    backup_root: Option<String>,
}

#[derive(Clone, Debug)]
pub struct StoragePaths {
    pub base: PathBuf,
    pub base_is_fallback: bool,
    /// 引导配置所在目录：始终是默认根下的 `data\`（用户改了 data 路径也不变）。
    pub config_dir: PathBuf,
    pub app_dir: PathBuf,
    pub data_dir: PathBuf,
    pub library_dir: PathBuf,
    pub waveforms_dir: PathBuf,
    pub clips_dir: PathBuf,
    pub db_path: PathBuf,
    pub webview_dir: PathBuf,
    pub logs_dir: PathBuf,
}

impl StoragePaths {
    pub fn config_file(&self) -> PathBuf {
        self.config_dir.join(CONFIG_FILE)
    }
    pub fn migration_report(&self) -> PathBuf {
        self.data_dir.join(MIGRATION_REPORT)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct MigrationItem {
    pub label: String,
    pub from: String,
    pub to: String,
    pub files: u64,
    pub bytes: u64,
    /// "copied" / "skipped"（目标已存在，未覆盖）/ "empty"（旧目录为空）。
    pub status: String,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct MigrationReport {
    pub format: String,
    pub time: String,
    pub base: String,
    pub legacy: String,
    /// copied / kept_existing / no_legacy
    pub catalog_status: String,
    #[serde(default)]
    pub catalog_source: String,
    #[serde(default)]
    pub catalog_target: String,
    #[serde(default)]
    pub catalog_bytes: u64,
    #[serde(default)]
    pub catalog_sha256: String,
    #[serde(default)]
    pub catalog_integrity: String,
    #[serde(default)]
    pub items: Vec<MigrationItem>,
    #[serde(default)]
    pub copied_files: u64,
    #[serde(default)]
    pub copied_bytes: u64,
    #[serde(default)]
    pub warnings: Vec<String>,
    #[serde(default)]
    pub completed: bool,
    #[serde(default)]
    pub error: Option<String>,
}

static ACTIVE: OnceLock<StoragePaths> = OnceLock::new();
static CONFIG: OnceLock<Arc<Mutex<StorageConfig>>> = OnceLock::new();

fn err(error: impl std::fmt::Display) -> String {
    error.to_string()
}

pub fn legacy_root() -> PathBuf {
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
        .join(LEGACY_APP_ID)
}

pub fn roaming_root() -> PathBuf {
    std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
        .join("sfx-tools")
}

fn exe_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from(DEFAULT_BASE).join("app"))
}

/// 当前进程生效的存储路径；未 bootstrap（只会在单测里）时返回标准默认值的只读快照，不落盘。
pub fn active() -> StoragePaths {
    ACTIVE.get().cloned().unwrap_or_else(|| {
        resolve_paths_for(
            &PathBuf::from(DEFAULT_BASE),
            &StorageConfig::default(),
            false,
            &exe_dir(),
        )
    })
}

pub fn config_arc() -> Option<Arc<Mutex<StorageConfig>>> {
    CONFIG.get().cloned()
}

pub fn config_snapshot() -> Option<StorageConfig> {
    CONFIG.get().and_then(|c| c.lock().ok().map(|v| v.clone()))
}

pub fn data_dir() -> PathBuf {
    active().data_dir
}
pub fn logs_dir() -> PathBuf {
    active().logs_dir
}
pub fn clips_dir() -> PathBuf {
    active().clips_dir
}
pub fn waveforms_dir() -> PathBuf {
    active().waveforms_dir
}

/// 旧版启动锁所在目录；仅当当前根不是旧版 AppData 回退目录时需要额外检查旧版实例。
pub fn legacy_root_if_distinct() -> Option<PathBuf> {
    let paths = active();
    let legacy = legacy_root();
    if paths.base_is_fallback || same_path(&paths.base, &legacy) {
        None
    } else {
        Some(legacy)
    }
}

pub fn backup_dir() -> PathBuf {
    let data = data_dir();
    match config_snapshot().and_then(|c| c.backup_root) {
        Some(raw) if !raw.trim().is_empty() => match normalize_input(&raw) {
            Ok(candidate) if safe_dir(&candidate) || (!candidate.exists() && candidate.is_absolute()) => candidate,
            _ => data.join("backup"),
        },
        _ => data.join("backup"),
    }
}

pub fn same_path(a: &Path, b: &Path) -> bool {
    let left = a.to_string_lossy();
    let right = b.to_string_lossy();
    left.trim_end_matches(['\\', '/']).eq_ignore_ascii_case(right.trim_end_matches(['\\', '/']))
}

/// 规范化用户输入路径：去首尾空白与引号、必须是绝对路径、不允许 `..`、去掉末尾分隔符。
pub fn normalize_input(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim().trim_matches('"').trim();
    if trimmed.is_empty() {
        return Err("路径不能为空。".into());
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err("路径必须是绝对路径（例如 D:\\Apps\\sfxtools\\data）。".into());
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err("路径不能包含 ..。".into());
    }
    Ok(path.components().collect())
}

/// 路径安全检查：绝对路径、不含 `..`、各级祖先均无符号链接。
pub fn safe_dir(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return false;
    }
    path.ancestors().all(|p| match fs::symlink_metadata(p) {
        Ok(meta) => !meta.file_type().is_symlink(),
        Err(_) => true,
    })
}

fn probe_writable(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| format!("无法创建目录 {}：{e}", dir.display()))?;
    if !safe_dir(dir) {
        return Err(format!("目录包含符号链接，已拒绝：{}", dir.display()));
    }
    if fs::metadata(dir).map(|m| !m.is_dir()).unwrap_or(false) {
        return Err(format!("路径不是文件夹：{}", dir.display()));
    }
    let probe = dir.join(format!(".sfx-write-{}", Uuid::new_v4()));
    fs::write(&probe, b"ok").map_err(|e| format!("目录不可写 {}：{e}", dir.display()))?;
    let _ = fs::remove_file(&probe);
    Ok(())
}

/// 设置页「选择路径」用：校验绝对路径/无符号链接/可写，并创建目录。
pub fn validate_user_dir(raw: &str) -> Result<PathBuf, String> {
    let path = normalize_input(raw)?;
    probe_writable(&path)?;
    Ok(path)
}

fn pick_override(override_value: Option<&str>, default: PathBuf) -> PathBuf {
    match override_value.map(str::trim).filter(|v| !v.is_empty()) {
        Some(raw) => validate_user_dir(raw).unwrap_or(default),
        None => default,
    }
}

/// 纯解析：给定根目录、配置与程序目录，算出五子目录路径（不创建默认目录）。
pub fn resolve_paths_for(base: &Path, config: &StorageConfig, base_is_fallback: bool, app_dir: &Path) -> StoragePaths {
    let data_dir = pick_override(config.data_dir.as_deref(), base.join("data"));
    let library_dir = pick_override(config.library_dir.as_deref(), base.join("library"));
    let waveforms_dir = pick_override(config.waveforms_dir.as_deref(), base.join("waveforms"));
    let clips_dir = pick_override(config.clips_dir.as_deref(), base.join("clips"));
    let db_path = library_dir.join("catalog.sqlite");
    let webview_dir = data_dir.join("webview");
    let logs_dir = data_dir.join("logs");
    StoragePaths {
        base: base.to_path_buf(),
        base_is_fallback,
        config_dir: base.join("data"),
        app_dir: app_dir.to_path_buf(),
        data_dir,
        library_dir,
        waveforms_dir,
        clips_dir,
        db_path,
        webview_dir,
        logs_dir,
    }
}

fn ensure_root_dirs(paths: &StoragePaths) -> Result<(), String> {
    for dir in [
        &paths.config_dir,
        &paths.data_dir,
        &paths.library_dir,
        &paths.waveforms_dir,
        &paths.clips_dir,
        &paths.webview_dir,
        &paths.logs_dir,
    ] {
        fs::create_dir_all(dir).map_err(|e| format!("无法创建目录 {}：{e}", dir.display()))?;
    }
    Ok(())
}

fn load_or_seed_config(config_dir: &Path, legacy: &Path) -> StorageConfig {
    let path = config_dir.join(CONFIG_FILE);
    if let Ok(bytes) = fs::read(&path) {
        if let Ok(config) = serde_json::from_slice::<StorageConfig>(&bytes) {
            return config;
        }
    }
    let legacy_file = legacy.join("settings-cache.json");
    if let Ok(bytes) = fs::read(&legacy_file) {
        if let Ok(old) = serde_json::from_slice::<LegacyCacheConfig>(&bytes) {
            return StorageConfig {
                cache_enabled: old.enabled.unwrap_or(true),
                waveforms_dir: old.custom_root.filter(|s| !s.trim().is_empty()),
                backup_root: old.backup_root.filter(|s| !s.trim().is_empty()),
                ..Default::default()
            };
        }
    }
    StorageConfig::default()
}

pub fn write_config_file(config_dir: &Path, config: &StorageConfig) -> Result<(), String> {
    fs::create_dir_all(config_dir).map_err(err)?;
    let bytes = serde_json::to_vec_pretty(config).map_err(err)?;
    let target = config_dir.join(CONFIG_FILE);
    let temporary = config_dir.join(format!("storage-{}.tmp", Uuid::new_v4()));
    fs::write(&temporary, bytes).map_err(err)?;
    if target.exists() {
        let _ = fs::remove_file(&target);
    }
    fs::rename(&temporary, &target).map_err(|e| {
        let _ = fs::remove_file(&temporary);
        e.to_string()
    })?;
    Ok(())
}

/// 解析默认根（优先 `D:\Apps\sfxtools`，不可写时回退旧版 AppData 目录）、读取/种子化配置并固定本次进程路径。
pub fn bootstrap() -> Result<StoragePaths, String> {
    let legacy = legacy_root();
    let preferred = PathBuf::from(DEFAULT_BASE);
    let (base, fallback) = if probe_writable(&preferred.join("data")).is_ok() {
        (preferred, false)
    } else {
        let fallback = legacy.clone();
        probe_writable(&fallback.join("data"))?;
        (fallback, true)
    };
    let config_dir = base.join("data");
    let config = load_or_seed_config(&config_dir, &legacy);
    let paths = resolve_paths_for(&base, &config, fallback, &exe_dir());
    ensure_root_dirs(&paths)?;
    let _ = ACTIVE.set(paths.clone());
    let _ = CONFIG.set(Arc::new(Mutex::new(config)));
    Ok(paths)
}

/// UTC+8 的本地时间戳；避免为格式化时间引入 chrono。
pub fn stamp() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
        + 8 * 3600;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!(
        "{:04}{:02}{:02}-{:02}{:02}{:02}",
        year,
        m,
        d,
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

// ─────────────────────────── 复制迁移 ───────────────────────────

struct TempCleanup {
    paths: Vec<PathBuf>,
    armed: bool,
}
impl TempCleanup {
    fn new(paths: Vec<PathBuf>) -> Self {
        Self { paths, armed: true }
    }
    fn disarm(mut self) {
        self.armed = false;
    }
}
impl Drop for TempCleanup {
    fn drop(&mut self) {
        if self.armed {
            for path in &self.paths {
                let _ = fs::remove_file(path);
            }
        }
    }
}

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut raw = path.as_os_str().to_os_string();
    raw.push(suffix);
    PathBuf::from(raw)
}

fn file_size(path: &Path) -> u64 {
    fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

fn sha256_file(path: &Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};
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

fn legacy_cache_dir(legacy: &Path) -> PathBuf {
    let file = legacy.join("settings-cache.json");
    if let Ok(bytes) = fs::read(&file) {
        if let Ok(old) = serde_json::from_slice::<LegacyCacheConfig>(&bytes) {
            if let Some(raw) = old.custom_root.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
                if let Ok(path) = normalize_input(raw) {
                    if path.is_dir() {
                        return path;
                    }
                }
            }
        }
    }
    legacy.to_path_buf()
}

/// 复制单个文件到目标；目标已存在时跳过（返回 None），绝不覆盖。
fn copy_file_new(from: &Path, to: &Path) -> Result<Option<u64>, String> {
    if to.exists() {
        return Ok(None);
    }
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent).map_err(err)?;
    }
    let name = to.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let temp = to.with_file_name(format!(".{name}.{}.part", Uuid::new_v4()));
    let cleanup = TempCleanup::new(vec![temp.clone()]);
    let bytes = fs::copy(from, &temp).map_err(|e| format!("复制失败 {}：{e}", from.display()))?;
    if to.exists() {
        return Ok(None);
    }
    match fs::rename(&temp, to) {
        Ok(()) => {
            cleanup.disarm();
            Ok(Some(bytes))
        }
        Err(e) => {
            if to.exists() {
                Ok(None)
            } else {
                Err(format!("写入失败 {}：{e}", to.display()))
            }
        }
    }
}

fn merge_walk(from: &Path, to: &Path, files: &mut u64, bytes: &mut u64, skipped: &mut u64) -> Result<(), String> {
    fs::create_dir_all(to).map_err(err)?;
    let entries = fs::read_dir(from).map_err(err)?;
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else { continue };
        if meta.file_type().is_symlink() {
            continue; // 不跟随、不复制链接
        }
        let target = to.join(entry.file_name());
        if meta.is_dir() {
            merge_walk(&path, &target, files, bytes, skipped)?;
        } else if meta.is_file() {
            match copy_file_new(&path, &target)? {
                Some(count) => {
                    *files += 1;
                    *bytes = bytes.saturating_add(count);
                }
                None => *skipped += 1,
            }
        }
    }
    Ok(())
}

/// 合并式复制目录：只补目标缺失的文件，已存在的文件一律保留。
fn copy_tree_merge(from: &Path, to: &Path) -> Result<(u64, u64, u64), String> {
    let (mut files, mut bytes, mut skipped) = (0u64, 0u64, 0u64);
    merge_walk(from, to, &mut files, &mut bytes, &mut skipped)?;
    Ok((files, bytes, skipped))
}

fn copy_tree_fresh(from: &Path, dst: &Path) -> Result<(u64, u64, u64), String> {
    if dst.exists() {
        return Ok((0, 0, 0));
    }
    let Some(parent) = dst.parent() else { return Err("目标目录无父目录。".into()) };
    fs::create_dir_all(parent).map_err(err)?;
    let name = dst.file_name().and_then(|n| n.to_str()).unwrap_or("dir");
    let temp = parent.join(format!(".{name}.migrating-{}", Uuid::new_v4()));
    let cleanup = TempCleanup::new(vec![]);
    struct DirGuard<'a> {
        path: &'a Path,
        armed: bool,
    }
    impl Drop for DirGuard<'_> {
        fn drop(&mut self) {
            if self.armed {
                let _ = fs::remove_dir_all(self.path);
            }
        }
    }
    let mut guard = DirGuard { path: &temp, armed: true };
    let (mut files, mut bytes, mut skipped) = (0u64, 0u64, 0u64);
    merge_walk(from, &temp, &mut files, &mut bytes, &mut skipped)?;
    if dst.exists() {
        guard.armed = true;
        return Ok((0, 0, 0));
    }
    fs::rename(&temp, dst).map_err(|e| format!("写入失败 {}：{e}", dst.display()))?;
    guard.armed = false;
    cleanup.disarm();
    Ok((files, bytes, skipped))
}

/// 把旧库一致性复制到新位置：优先 `VACUUM INTO`（含 WAL 未检查点内容），失败时回退为
/// 复制主库 + WAL/SHM 后在副本上合并 WAL；校验 `integrity_check` 通过后才落到正式文件名。
fn migrate_catalog(old: &Path, new: &Path) -> Result<(u64, String, String), String> {
    let parent = new.parent().ok_or("素材库目标路径无效。")?;
    fs::create_dir_all(parent).map_err(err)?;
    let temp = parent.join(format!(".catalog-migrating-{}.sqlite", Uuid::new_v4()));
    let cleanup = TempCleanup::new(vec![
        temp.clone(),
        sidecar(&temp, "-wal"),
        sidecar(&temp, "-shm"),
        sidecar(&temp, "-journal"),
    ]);
    let vacuum = (|| -> Result<(), String> {
        let conn = rusqlite::Connection::open_with_flags(old, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(err)?;
        conn.busy_timeout(Duration::from_secs(10)).map_err(err)?;
        conn.execute("VACUUM INTO ?1", [temp.display().to_string()]).map_err(err)?;
        Ok(())
    })();
    if vacuum.is_err() {
        let _ = fs::remove_file(&temp);
        fs::copy(old, &temp).map_err(|e| format!("复制旧素材库失败：{e}"))?;
        for suffix in ["-wal", "-shm"] {
            let src = sidecar(old, suffix);
            if src.exists() {
                let _ = fs::copy(&src, sidecar(&temp, suffix));
            }
        }
        if let Ok(conn) = rusqlite::Connection::open(&temp) {
            let _ = conn.busy_timeout(Duration::from_secs(10));
            let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        }
        let _ = fs::remove_file(sidecar(&temp, "-wal"));
        let _ = fs::remove_file(sidecar(&temp, "-shm"));
    }
    let (integrity, schema) = {
        let conn = rusqlite::Connection::open_with_flags(&temp, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| format!("无法打开迁移副本：{e}"))?;
        let integrity: String = conn.query_row("PRAGMA integrity_check", [], |r| r.get(0)).map_err(err)?;
        let schema: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0)).map_err(err)?;
        (integrity, schema)
    };
    if integrity != "ok" {
        return Err(format!("旧版素材库完整性校验未通过（{integrity}），未迁移。"));
    }
    if new.exists() {
        return Ok((file_size(new), sha256_file(new).unwrap_or_default(), schema.to_string()));
    }
    fs::rename(&temp, new).map_err(|e| format!("写入新素材库失败：{e}"))?;
    // 重命名后临时 WAL/SHM 名称不再匹配正式库，直接清掉避免留下垃圾。
    for suffix in ["-wal", "-shm", "-journal"] {
        let _ = fs::remove_file(sidecar(&temp, suffix));
    }
    cleanup.disarm();
    let bytes = file_size(new);
    let digest = sha256_file(new)?;
    Ok((bytes, digest, schema.to_string()))
}

/// 纯迁移：从旧版平铺目录复制到五子目录结构；不删除任何旧文件，目标已有内容不覆盖。
/// `legacy_cache` 是旧缓存根（默认与 `legacy` 相同，旧版自定义过缓存根时会不同）。
pub fn migrate_from(
    legacy: &Path,
    legacy_cache: &Path,
    roaming: &Path,
    paths: &StoragePaths,
    time: &str,
) -> Result<MigrationReport, String> {
    let mut report = MigrationReport {
        format: MIGRATION_FORMAT.into(),
        time: time.into(),
        base: paths.base.display().to_string(),
        legacy: legacy.display().to_string(),
        catalog_source: legacy.join("catalog.sqlite").display().to_string(),
        catalog_target: paths.db_path.display().to_string(),
        ..Default::default()
    };
    for dir in [&paths.data_dir, &paths.library_dir, &paths.waveforms_dir, &paths.clips_dir] {
        fs::create_dir_all(dir).map_err(err)?;
    }
    // 1) 素材库：目标已有则绝不覆盖；旧库存在才复制。
    let old_db = legacy.join("catalog.sqlite");
    if paths.db_path.exists() {
        report.catalog_status = "kept_existing".into();
        report.catalog_bytes = file_size(&paths.db_path);
        report.catalog_integrity = "ok".into(); // 当前正在使用的库，不重复校验
    } else if old_db.exists() {
        let (bytes, digest, schema) = migrate_catalog(&old_db, &paths.db_path)?;
        report.catalog_status = "copied".into();
        report.catalog_bytes = bytes;
        report.catalog_sha256 = digest;
        report.catalog_integrity = format!("ok (schema {schema})");
    } else {
        report.catalog_status = "no_legacy".into();
    }

    let mut warnings = Vec::new();
    let mut items = Vec::new();
    let add = |label: &str, from: PathBuf, to: PathBuf, fresh: bool, items: &mut Vec<MigrationItem>, warnings: &mut Vec<String>| {
        if !from.exists() {
            return;
        }
        let result = if fresh { copy_tree_fresh(&from, &to) } else { copy_tree_merge(&from, &to) };
        match result {
            Ok((files, bytes, skipped)) => items.push(MigrationItem {
                label: label.into(),
                from: from.display().to_string(),
                to: to.display().to_string(),
                files,
                bytes,
                status: if files > 0 { "copied".into() } else if skipped > 0 { "skipped".into() } else { "empty".into() },
                note: if skipped > 0 { Some(format!("跳过已存在 {skipped} 项")) } else { None },
            }),
            Err(e) => warnings.push(format!("{label}：{e}")),
        }
    };

    // 2) data\：界面布局(WebView2) 整目录迁移；账号/索引/备份/临时等合并复制；旧的 Roaming 日志与路径记忆也搬进来。
    add(
        "界面布局与偏好（WebView2）",
        legacy.join("EBWebView"),
        paths.webview_dir.join("EBWebView"),
        true,
        &mut items,
        &mut warnings,
    );
    for (label, name) in [
        ("账号与授权", "licensing-v1"),
        ("音频-文本缓存", "audio-text-v1"),
        ("声学特征索引", "audio-index-v1"),
        ("模型登记", "model-registry-v1"),
        ("模型下载缓存", "model-downloads-v1"),
        ("语义向量索引", "semantic-vector-v1"),
        ("语义索引", "semantic"),
        ("数据备份", "backup"),
        ("库维护临时文件", "library-maintenance-v1"),
    ] {
        add(label, legacy.join(name), paths.data_dir.join(name), false, &mut items, &mut warnings);
    }
    add(
        "外部程序路径记忆（extapp）",
        roaming.join("extapp"),
        paths.data_dir.join("extapp"),
        false,
        &mut items,
        &mut warnings,
    );
    add(
        "去重工具工作目录（dedup）",
        roaming.join("dedup"),
        paths.data_dir.join("dedup"),
        false,
        &mut items,
        &mut warnings,
    );
    let add_file = |label: &str, from: PathBuf, to: PathBuf, items: &mut Vec<MigrationItem>, warnings: &mut Vec<String>| {
        if !from.is_file() {
            return;
        }
        let base = MigrationItem {
            label: label.into(),
            from: from.display().to_string(),
            to: to.display().to_string(),
            ..Default::default()
        };
        match copy_file_new(&from, &to) {
            Ok(Some(bytes)) => items.push(MigrationItem { files: 1, bytes, status: "copied".into(), ..base }),
            Ok(None) => items.push(MigrationItem { status: "skipped".into(), note: Some("目标已存在，保留目标文件".into()), ..base }),
            Err(e) => warnings.push(format!("{label}：{e}")),
        }
    };
    for name in ["crash.log", "crash.log.1"] {
        add_file(
            "崩溃日志",
            roaming.join(name),
            paths.logs_dir.join(name),
            &mut items,
            &mut warnings,
        );
    }

    // 3) waveforms\：旧波形/可视化缓存按原目录名复制（可再生，失败不阻断）。
    for (label, name) in [
        ("列表波形缓存", "waveforms-v1"),
        ("简化小波形缓存", "waveforms-mini-v1"),
        ("完整波形缓存", "full-wave-v1"),
        ("高级频谱/RMS 缓存", "visual-analysis-v1"),
    ] {
        add(label, legacy_cache.join(name), paths.waveforms_dir.join(name), false, &mut items, &mut warnings);
    }

    // 4) clips\：处理结果、叠层渲染与拖拽临时片段。
    for (label, name) in [
        ("音频工具处理结果", "audio-tools-v1"),
        ("叠层渲染结果", "layer-renders-v1"),
        ("拖拽临时片段", "clip-drag-v1"),
    ] {
        add(label, legacy_cache.join(name), paths.clips_dir.join(name), false, &mut items, &mut warnings);
    }

    report.copied_files = items.iter().filter(|i| i.status == "copied").map(|i| i.files).sum::<u64>()
        + if report.catalog_status == "copied" { 1 } else { 0 };
    report.copied_bytes = items.iter().filter(|i| i.status == "copied").map(|i| i.bytes).sum::<u64>()
        + if report.catalog_status == "copied" { report.catalog_bytes } else { 0 };
    report.items = items;
    report.warnings = warnings;
    Ok(report)
}

fn write_report(path: &Path, report: &MigrationReport) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(err)?;
    }
    let bytes = serde_json::to_vec_pretty(report).map_err(err)?;
    let temp = path.with_file_name(format!(".{}.{}.tmp", MIGRATION_REPORT, Uuid::new_v4()));
    fs::write(&temp, bytes).map_err(err)?;
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    fs::rename(&temp, path).map_err(|e| {
        let _ = fs::remove_file(&temp);
        e.to_string()
    })?;
    Ok(())
}

/// 读取已完成的迁移报告（用于设置页展示与跳过重复迁移）。
pub fn read_migration_report(paths: &StoragePaths) -> Option<MigrationReport> {
    let bytes = fs::read(paths.migration_report()).ok()?;
    let report: MigrationReport = serde_json::from_slice(&bytes).ok()?;
    if report.error.is_some() {
        return None;
    }
    Some(report)
}

/// 启动时调用：已完成的迁移直接跳过；首次或上次有警告时从旧位置补复制（绝不覆盖已有目标）。
pub fn run_migration() -> Result<MigrationReport, String> {
    let paths = active();
    if let Some(existing) = read_migration_report(&paths) {
        if existing.completed {
            return Ok(existing);
        }
    }
    let legacy = legacy_root();
    let legacy_cache = legacy_cache_dir(&legacy);
    let roaming = roaming_root();
    let report_path = paths.migration_report();
    let mut report = match migrate_from(&legacy, &legacy_cache, &roaming, &paths, &stamp()) {
        Ok(report) => report,
        Err(error) => {
            let failed = MigrationReport {
                format: MIGRATION_FORMAT.into(),
                time: stamp(),
                base: paths.base.display().to_string(),
                legacy: legacy.display().to_string(),
                completed: false,
                error: Some(error.clone()),
                ..Default::default()
            };
            let _ = write_report(&report_path, &failed);
            return Err(error);
        }
    };
    // 有警告时下次启动会再补一次（只补缺失项）；无警告才标记完成，之后不再扫描旧目录。
    report.completed = report.warnings.is_empty();
    write_report(&report_path, &report)?;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("sfx-storage-{tag}-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn default_layout_uses_five_subdirectories_under_base() {
        let base = temp_dir("layout");
        let paths = resolve_paths_for(&base, &StorageConfig::default(), false, Path::new(r"D:\Apps\sfxtools\app"));
        assert_eq!(paths.data_dir, base.join("data"));
        assert_eq!(paths.library_dir, base.join("library"));
        assert_eq!(paths.waveforms_dir, base.join("waveforms"));
        assert_eq!(paths.clips_dir, base.join("clips"));
        assert_eq!(paths.db_path, base.join("library").join("catalog.sqlite"));
        assert_eq!(paths.webview_dir, base.join("data").join("webview"));
        assert_eq!(paths.logs_dir, base.join("data").join("logs"));
        assert_eq!(paths.config_dir, base.join("data"));
        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn custom_paths_override_defaults_and_invalid_ones_fall_back() {
        let base = temp_dir("custom");
        let custom = temp_dir("custom-data");
        let config = StorageConfig {
            data_dir: Some(custom.display().to_string()),
            library_dir: Some("relative/library".into()),
            ..Default::default()
        };
        let paths = resolve_paths_for(&base, &config, false, &base);
        assert_eq!(paths.data_dir, custom);
        assert_eq!(paths.config_dir, base.join("data"), "引导配置仍固定在默认根 data 下");
        assert_eq!(paths.library_dir, base.join("library"), "无效自定义路径回退默认");
        assert_eq!(paths.waveforms_dir, base.join("waveforms"));
        fs::remove_dir_all(base).ok();
        fs::remove_dir_all(custom).ok();
    }

    #[test]
    fn config_roundtrip_preserves_fields() {
        let dir = temp_dir("config");
        let config = StorageConfig {
            cache_enabled: false,
            data_dir: Some(r"D:\Apps\sfxtools\data".into()),
            waveforms_dir: Some(r"E:\cache\waveforms".into()),
            backup_root: Some(r"D:\Apps\sfxtools\data\backup".into()),
            ..Default::default()
        };
        write_config_file(&dir, &config).unwrap();
        let loaded: StorageConfig = serde_json::from_slice(&fs::read(dir.join(CONFIG_FILE)).unwrap()).unwrap();
        assert_eq!(loaded, config);
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn migration_copies_legacy_layout_and_never_overwrites_or_deletes() {
        let legacy = temp_dir("legacy");
        let base = temp_dir("new");
        let roaming = temp_dir("roaming");
        // 旧库（WAL 模式，含一条素材记录）
        {
            let conn = rusqlite::Connection::open(legacy.join("catalog.sqlite")).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode=WAL; PRAGMA user_version=7;
                 CREATE TABLE assets(id TEXT PRIMARY KEY, path TEXT);
                 INSERT INTO assets VALUES('a1','D:\\audio\\door.wav');",
            )
            .unwrap();
        }
        fs::create_dir_all(legacy.join("EBWebView").join("Default")).unwrap();
        fs::write(legacy.join("EBWebView").join("Default").join("Preferences"), b"prefs").unwrap();
        fs::create_dir_all(legacy.join("waveforms-v1")).unwrap();
        fs::write(legacy.join("waveforms-v1").join("a.json"), b"wave").unwrap();
        fs::create_dir_all(legacy.join("audio-tools-v1")).unwrap();
        fs::write(legacy.join("audio-tools-v1").join("job-0.wav"), b"tool").unwrap();
        fs::create_dir_all(legacy.join("clip-drag-v1")).unwrap();
        fs::write(legacy.join("clip-drag-v1").join("clip.wav"), b"clip").unwrap();
        fs::create_dir_all(legacy.join("layer-renders-v1")).unwrap();
        fs::write(legacy.join("layer-renders-v1").join("layer.wav"), b"layer").unwrap();
        fs::create_dir_all(legacy.join("licensing-v1")).unwrap();
        fs::write(legacy.join("licensing-v1").join("license.json"), b"{}").unwrap();
        fs::create_dir_all(legacy.join("audio-text-v1")).unwrap();
        fs::create_dir_all(legacy.join("backup").join("backup-1")).unwrap();
        fs::write(legacy.join("backup").join("backup-1").join("manifest.json"), b"{}").unwrap();
        fs::create_dir_all(legacy.join("library-maintenance-v1")).unwrap();
        fs::write(legacy.join("library-maintenance-v1").join("hashes.sqlite"), b"db").unwrap();
        fs::create_dir_all(roaming.join("sfx-tools").join("dedup")).unwrap();
        fs::write(roaming.join("sfx-tools").join("dedup").join("exe.txt"), b"dedup.exe").unwrap();
        fs::create_dir_all(roaming.join("sfx-tools").join("extapp")).unwrap();
        fs::write(roaming.join("sfx-tools").join("extapp").join("UCS.txt"), b"ucs.exe").unwrap();
        fs::write(roaming.join("sfx-tools").join("crash.log"), b"boom").unwrap();

        let paths = resolve_paths_for(&base, &StorageConfig::default(), false, &base.join("app"));
        ensure_root_dirs(&paths).unwrap();
        let report = migrate_from(&legacy, &legacy, &roaming.join("sfx-tools"), &paths, "20261215-130000").unwrap();
        assert_eq!(report.catalog_status, "copied");
        assert!(report.warnings.is_empty(), "warnings: {:?}", report.warnings);
        assert!(report.items.iter().all(|i| matches!(i.status.as_str(), "copied" | "empty")), "{:?}", report.items);
        assert!(report.items.iter().any(|i| i.label == "崩溃日志" && i.to.ends_with("crash.log") && i.status == "copied"));
        assert!(report.copied_bytes > 0);

        // 新库内容与完整性
        let conn = rusqlite::Connection::open(&paths.db_path).unwrap();
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM assets", [], |r| r.get(0)).unwrap();
        assert_eq!(count, 1);
        let integrity: String = conn.query_row("PRAGMA integrity_check", [], |r| r.get(0)).unwrap();
        assert_eq!(integrity, "ok");
        drop(conn);
        // 旧库/旧文件仍在（可回滚）
        assert!(legacy.join("catalog.sqlite").exists());
        assert!(legacy.join("waveforms-v1").join("a.json").exists());
        // 五子目录映射
        assert_eq!(fs::read(paths.webview_dir.join("EBWebView").join("Default").join("Preferences")).unwrap(), b"prefs");
        assert!(paths.data_dir.join("licensing-v1").join("license.json").exists());
        assert!(paths.data_dir.join("backup").join("backup-1").join("manifest.json").exists());
        assert!(paths.data_dir.join("library-maintenance-v1").join("hashes.sqlite").exists());
        assert!(paths.data_dir.join("dedup").join("exe.txt").exists());
        assert!(paths.data_dir.join("extapp").join("UCS.txt").exists());
        assert_eq!(fs::read(paths.logs_dir.join("crash.log")).unwrap(), b"boom");
        assert!(paths.waveforms_dir.join("waveforms-v1").join("a.json").exists());
        assert!(paths.clips_dir.join("audio-tools-v1").join("job-0.wav").exists());
        assert!(paths.clips_dir.join("clip-drag-v1").join("clip.wav").exists());
        assert!(paths.clips_dir.join("layer-renders-v1").join("layer.wav").exists());

        // 第二次迁移：不覆盖新位置已有文件、不重复计数、旧文件仍在
        fs::write(paths.waveforms_dir.join("waveforms-v1").join("a.json"), b"changed").unwrap();
        fs::write(paths.clips_dir.join("clip-drag-v1").join("clip.wav"), b"newer").unwrap();
        let again = migrate_from(&legacy, &legacy, &roaming.join("sfx-tools"), &paths, "20261215-130100").unwrap();
        assert_eq!(again.catalog_status, "kept_existing");
        assert_eq!(fs::read(paths.waveforms_dir.join("waveforms-v1").join("a.json")).unwrap(), b"changed");
        assert_eq!(fs::read(paths.clips_dir.join("clip-drag-v1").join("clip.wav")).unwrap(), b"newer");
        assert!(again.items.iter().all(|i| matches!(i.status.as_str(), "skipped" | "empty")), "{:?}", again.items);
        assert_eq!(again.copied_bytes, 0);
        fs::remove_dir_all(base).ok();
        fs::remove_dir_all(legacy).ok();
        fs::remove_dir_all(roaming).ok();
    }

    #[test]
    fn migration_keeps_existing_target_catalog_and_handles_missing_legacy() {
        let legacy = temp_dir("legacy2");
        let base = temp_dir("new2");
        let roaming = temp_dir("roaming2");
        let paths = resolve_paths_for(&base, &StorageConfig::default(), false, &base.join("app"));
        ensure_root_dirs(&paths).unwrap();
        // 无旧版数据：不报错、不建库
        let empty = migrate_from(&legacy, &legacy, &roaming, &paths, "t0").unwrap();
        assert_eq!(empty.catalog_status, "no_legacy");
        assert!(!paths.db_path.exists());
        // 目标已有自己的库 + 旧库同时存在：目标库原样保留
        {
            let conn = rusqlite::Connection::open(&paths.db_path).unwrap();
            conn.execute_batch("CREATE TABLE assets(id TEXT PRIMARY KEY, path TEXT); INSERT INTO assets VALUES('new','n');").unwrap();
        }
        let before = fs::read(&paths.db_path).unwrap();
        {
            let conn = rusqlite::Connection::open(legacy.join("catalog.sqlite")).unwrap();
            conn.execute_batch("CREATE TABLE assets(id TEXT PRIMARY KEY, path TEXT); INSERT INTO assets VALUES('old','o');").unwrap();
        }
        let report = migrate_from(&legacy, &legacy, &roaming, &paths, "t1").unwrap();
        assert_eq!(report.catalog_status, "kept_existing");
        assert_eq!(fs::read(&paths.db_path).unwrap(), before);
        fs::remove_dir_all(base).ok();
        fs::remove_dir_all(legacy).ok();
        fs::remove_dir_all(roaming).ok();
    }

    #[test]
    fn migration_reads_uncheckpointed_wal_rows() {
        let legacy = temp_dir("legacy-wal");
        let base = temp_dir("new-wal");
        let roaming = temp_dir("roaming-wal");
        let paths = resolve_paths_for(&base, &StorageConfig::default(), false, &base.join("app"));
        ensure_root_dirs(&paths).unwrap();
        let old_file = legacy.join("catalog.sqlite");
        let conn = rusqlite::Connection::open(&old_file).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
             CREATE TABLE assets(id TEXT PRIMARY KEY, path TEXT);
             INSERT INTO assets VALUES('wal-row','D:\\audio\\wal.wav');",
        )
        .unwrap();
        // 连接保持打开且不检查点，模拟旧进程仍在运行时迁移：副本仍应包含最新已提交记录。
        let report = migrate_from(&legacy, &legacy, &roaming, &paths, "t2").unwrap();
        assert_eq!(report.catalog_status, "copied");
        drop(conn);
        let new_conn = rusqlite::Connection::open(&paths.db_path).unwrap();
        let id: String = new_conn.query_row("SELECT id FROM assets", [], |r| r.get(0)).unwrap();
        assert_eq!(id, "wal-row");
        drop(new_conn);
        fs::remove_dir_all(base).ok();
        fs::remove_dir_all(legacy).ok();
        fs::remove_dir_all(roaming).ok();
    }
}
