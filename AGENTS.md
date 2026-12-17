# AGENTS.md — SFX Tools 协作与发版约定

本文件给后续接手的人/Agent 使用。项目是 Windows 本地音效与音乐素材工作台：Tauri 2 + React 19 + TypeScript + Vite + Rust（SQLite/rusqlite），单文件 release（`bundle.active=false`）。

## 机器与环境纪律

- 仓库目录 `D:\Ai-Files\Repos\sfx-tools` 在 Work 与 Home(7Feng) 之间文件同步：**不要两端并行改同一文件**；本地改动直接落盘，无常驻构建服务。
- 用户可能正在同一台机器上工作：**不启动 GUI、不抢前台/鼠标键盘、不结束用户正在运行的 SFX Tools 进程**。验证以类型检查、单测、无界面构建为主；必须目视确认的项写进回报待办。
- 构建/测试用低优先级后台方式（`Start-Process -PriorityClass Idle` 或等价方式），避免卡用户当前操作；release 构建前清掉 `SW_FFMPEG_PATH` / `SOUND_WORKBENCH_FFMPEG`，避免把开发机 FFmpeg 路径打进产物。
- 本项目当前**没有 `.git`**：不要擅自 `git init`、提交或推送；只有用户明确授权且 `.git` 存在时才 commit/tag/push。
- 仓库只使用本机工具链，不新增全局依赖；MSVC/Rust 路径只通过探测获取（`vswhere` → `D:\Ai-Files\Tools\BuildEnv\vs2022-cpp` → `C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools`），不要硬编码单机路径写死到彼此覆盖。Rust 固定 `1.99.1-x86_64-pc-windows-msvc`（`CARGO_HOME=D:\Ai-Files\Tools\BuildEnv\sfx-tools-rust\cargo`、`RUSTUP_HOME=D:\Ai-Files\Tools\BuildEnv\sfx-tools-rust\rustup`，`RUSTUP_AUTO_INSTALL=0`）。

## 数据与稳定版路径

- 运行数据统一落在 `D:\Apps\sfxtools\` 五子目录：`app\`（程序本体，只读）、`data\`（`storage.json`、WebView2 布局、日志、授权、备份等）、`library\`（`catalog.sqlite`）、`waveforms\`（波形/频谱缓存，可再生）、`clips\`（音频工具结果、叠层渲染、拖拽临时片段）。
- 引导配置固定为 `D:\Apps\sfxtools\data\storage.json`；自定义 `data / library / waveforms / clips` 路径保存后**下次启动生效**，不自动搬数据。
- 兼容入口：`D:\sfxtools` 已改为指向 `D:\Apps\sfxtools` 的 Junction，只为接住旧脚本/旧文档里的绝对路径，不要在它下面新建文件。
- 旧版数据只在迁移时**复制**读取：`%LOCALAPPDATA%\local.sfxtools.desktop`、`%APPDATA%\sfx-tools`、旧 exe 目录、junction `D:\My-Software\Tools\SFX Tools` 与旧备份已于 2026-12-15 经用户确认清理，不再保留回滚副本；首次迁移结果 `D:\Apps\sfxtools\data\migration-report.json` 仍由程序读写（设置页展示），不要删除。
- 稳定版安装位置 `D:\Apps\sfxtools\app\`：`SFX Tools.exe`、`README.md`、`sfx-tools.ico`、`SHA256SUMS.txt`；桌面只有「SFX Tools」一个快捷方式，指向它（与 `D:\Ai-Files\Tools\DesktopShortcuts\shortcuts.json` 一致）。原「SFX Tools（稳定版）」重复快捷方式、「SFX Tools」源码快捷版及两端 `src-tauri\target\debug` 构建产物已于 2026-12-16 取消并清理；源码调试只能手动运行 `scripts\start-dev.cmd`。稳定版与 debug 共用启动锁，不能同时打开。

## 仓库根目录约定

- 根目录只放工程配置与文档：`.gitignore`、`package.json`、`package-lock.json`、`tsconfig.json`、`index.html`、`rust-toolchain.toml`、`README.md`、`CHANGELOG.md`、`AGENTS.md`、`THIRD-PARTY-NOTICES.md`，以及两个被 Rust 编译期 `include_str!` 嵌入的 Python 桥（`ai_bridge.py`、`audio_text_bridge.py`）。不往根目录新增零散脚本、日志或临时文件。
- 入口与维护脚本一律放 `scripts/`：`start-dev.cmd`（开发启动）、`preview.cmd`（浏览器预览）、`verify.ps1`（check/test/build/dev 验证）、`release.ps1`（发版）；辅助工具放 `tools/`。
- 一次性产物、实验脚本、临时日志放 `Temp/`：已在 `.gitignore` 忽略（只保留占位 `Temp/.gitkeep`），不入库，可随时清空；需要跨机共享的文件不要放这里。

## 常用验证命令

- 前端：`npm test`（`node --experimental-strip-types --test "test/*.test.ts"`）、`npx tsc --noEmit`、`npm run build`（`tsc && vite build`）。
- Rust：`cargo test --manifest-path src-tauri/Cargo.toml --no-fail-fast`（通过 `scripts\verify.ps1 -Action test` 或 `scripts\release.ps1` 自动加载 MSVC/Rust 环境）。
- 测试夹具：`build/s1-samples/` 由 `tools/generate-fixtures.ps1` 用本机 FFmpeg 生成；缺失时部分 Rust 测试会失败，先运行该脚本（可重建，测试后可按需清理 `build\`）。
- 当前基线（2026-12-15，v0.2.2）：前端 12 个文件 / 66 项全过；Rust 252 通过 / 2 失败 / 7 忽略。2 项失败固定为 `licensing::tests::licensing_python_cng_interop_tamper_device_and_expiry` 与 `licensing::tests::licensing_loopback_account_activation_and_refund_roundtrip`（硬编码 `%LOCALAPPDATA%\Programs\Python\Python312\python.exe`，本机无该路径）；若出现其他失败（包括 `model_download` 依赖回环/curl 的偶发网络失败），先重跑该用例确认，发布前必须清零非已知失败。7 项 `ignored` 需要真实 FFmpeg/Python/长耗时环境。
- 每次功能/修复提交都应同步更新 `README.md` 里的测试口径与版本号（若变更）。
- 测试完成后不要留下 `build\`、日志或一次性脚本在仓库内；仓库内不写构建产物。

## 发版规程

### 什么时候升版本号

- **日常 debug / 开发迭代不动版本号**；只有准备更新「稳定版」时才发版。
- 稳定版版本号遵循 SemVer（`MAJOR.MINOR.PATCH`）：
  - 有新功能、用户可感知的行为/流程改进 → 升 **MINOR**（如 `0.2.0` → `0.3.0`）；
  - 只有缺陷修复或纯文案/细节修正 → 升 **PATCH**（如 `0.2.0` → `0.2.1`）；
  - 同一批既有功能又有修复 → 按 **MINOR** 升；
  - `MAJOR` 暂不使用（除非用户明确要求）。
- 版本号必须同步四处：`package.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json`（三处为准），并同步锁文件 `package-lock.json`（前两处 `version`）与 `src-tauri/Cargo.lock` 的 `sfx-tools` 包版本、`README.md` 的「当前版本」。
- `CHANGELOG.md` 必须新增 `## [X.Y.Z] - YYYY-MM-DD` 小节（最新在上），写清新增/优化/修复与验证要点；历史表格保留在下方作为归档。
- 不发布没有 CHANGELOG 条目的版本。

### 发布顺序（测试 → 构建 → 校验 → 备份 → 更新稳定版 → 回报）

推荐直接使用 `scripts/release.ps1`（详见 `Get-Help ./scripts/release.ps1 -Full`）：

1. **升版本与文档**：运行 `powershell -ExecutionPolicy Bypass -File .\scripts\release.ps1 -Version X.Y.Z`（脚本会校验并同步版本文件；`CHANGELOG.md` 必须已存在 `[X.Y.Z]` 小节），或手工按上节改齐后再运行脚本（不带 `-Version`）。
2. **测试**：脚本依次执行前端 `npm test`、`npm run build`（含 tsc）与低优先级 `cargo test --no-fail-fast`；Rust 只允许上述 2 个已知 licensing 环境失败，其余任何失败（含编译错误、网络用例偶发失败）都必须中止发版并修复/重跑。
3. **构建**：低优先级执行 `npm.cmd run tauri -- build --no-bundle`（固定 Rust 工具链 + 自动探测 MSVC，清理 FFmpeg 环境变量），产物为 `src-tauri\target\release\sfx-tools.exe`。
4. **校验**：必须同时满足：
   - 构建日志（stdout/stderr）包含 `Finished release profile` 与 `Built application at:`，且退出码为 0；
   - 产物 `FileVersion` / `ProductVersion` 等于 `X.Y.Z`；
   - 记录产物字节数、修改时间、SHA256；
   - 二进制可检索到关键逻辑标识（至少 `storage.json`、`D:\Apps\sfxtools`、`waveform_preheat`、`catalog_drag_processed`）；若产物修改时间早于本次构建开始时间（cargo 判定无需重编）要明确记录。
5. **备份**：覆盖稳定版前，把现有 `D:\Apps\sfxtools\app\SFX Tools.exe` 复制为 `SFX Tools.exe.<YYYYMMDD-HHMM>.bak`（同目录只保留最近一份备份）。**若稳定版 exe 正在运行或无法覆盖，绝不结束用户进程**：中止更新并如实回报，待用户关闭后重跑（脚本支持 `-SkipTests` 复用已通过的测试）。
6. **更新稳定版**：覆盖 `D:\Apps\sfxtools\app\` 的 `SFX Tools.exe`、`README.md`、`sfx-tools.ico`、`SHA256SUMS.txt`（格式 `<sha256小写>  SFX Tools.exe`，LF 换行，兼容 `sha256sum -c`）；核对桌面「SFX Tools」快捷方式指向该 exe、工作目录 `D:\Apps\sfxtools\app`、图标 `D:\Ai-Files\Repos\sfx-tools\assets\icons\app.ico`（若目标变化则更新快捷方式）；复制后复核稳定版 SHA256 与版本。权威快捷方式清单在 `D:\Ai-Files\Tools\DesktopShortcuts\shortcuts.json`（SFX Tools 条目 target 指向 `D:\Apps\sfxtools\app\SFX Tools.exe`）。
7. **Git（仅当可用且获授权）**：仓库存在 `.git` 且用户授权时，在发布提交中提交本次改动并打标签 `vX.Y.Z`（脚本 `-GitCommit`）；没有 `.git` 时跳过并在回报中写明，**不要 `git init`**。
8. **回报**：列出本轮改动、测试结果（前端/Rust 计数，已知失败与处理）、release 产物的路径/版本/大小/修改时间/SHA256、稳定版与备份文件名、快捷方式状态、旧数据/旧目录清理情况、未验证的实机交互项与遗留风险。

### 回滚

- 退出新版后，用稳定版目录内的 `SFX Tools.exe.<YYYYMMDD-HHMM>.bak` 覆盖回 `SFX Tools.exe`。旧安装目录 `D:\Ai-Files\Tools\Exe\07-SFX Tools（音效管理）\sfx-tools-v0.1.60\` 已于 2026-12-15 清理，不能再作为回滚入口。
- 旧 AppData、旧 exe 目录与旧备份已于 2026-12-15 清理；新版写入 `D:\Apps\sfxtools\` 的新数据不会自动回流旧库（旧库已不在）。
