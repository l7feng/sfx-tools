# AGENTS.md — SFX Tools 协作与发版约定

本文件给后续接手的人/Agent 使用，只写现状与硬约束；面向使用者的口径见 [`README.md`](README.md)。

项目是 Windows 本地音效与音乐素材工作台：Tauri 2 + React 19 + TypeScript + Vite + Rust（SQLite/rusqlite），单文件 release（`src-tauri/tauri.conf.json` 中 `bundle.active=false`，不出安装包）。当前版本 `0.2.4`。

## 目录职责

- `src/`：React + TypeScript 前端源码（素材库、波形播放、音频工具、设置、管理窗口），产物 `dist/` 可再生、不手改。
- `src-tauri/src/`：Rust 后端源码（`storage.rs` 数据根、`catalog.rs` 目录库、`player.rs` 试听、`audio_tools.rs` 派生工具等）。
- `src-tauri/capabilities/`：Tauri 权限声明，改动需同步后端命令清单。
- `src-tauri/target/`、`src-tauri/gen/`：cargo/tauri 生成物，可再生、不手改、不进版本库。
- `test/`：前端 `node:test` 单测（`*.test.ts`，走 `npm test`）。
- `tests/`：早期验收脚本（`.mjs`、`.py`），未接入 `npm test`，只有明确需要时手工运行。
- `tools/`：辅助脚本——`generate-fixtures.ps1`（合成测试夹具）、`backup-catalog.py`、`evaluate-audio-retrieval.py`、`license-dev-service.py`（本地授权开发服务）。
- `assets/`：品牌图、`icons/`、UCS 分类表、评测样例。
- `docs/images/`：README 截图；`docs/development-log.md`：早期开发记录归档。
- `scripts/`：唯一入口脚本目录——`start-dev.cmd`、`preview.cmd`、`verify.ps1`、`release.ps1`。
- `Temp/`：本地一次性产物（`.gitignore` 忽略，只留占位 `.gitkeep`），可随时清空。
- 仓库根只放工程配置与文档（`.gitignore`、`package.json`、`package-lock.json`、`tsconfig.json`、`index.html`、`rust-toolchain.toml`、`README.md`、`CHANGELOG.md`、`AGENTS.md`、`THIRD-PARTY-NOTICES.md`），以及两个被 Rust 编译期 `include_str!` 嵌入的 Python 桥（`ai_bridge.py`、`audio_text_bridge.py`，移动会编译失败）。

## 命名

- 仓库名 / npm 包名 / crate 名均为 `sfx-tools`；构建产物 `src-tauri/target/release/sfx-tools.exe`。
- 发布产物名 `SFX Tools.exe`（`productName` 为 `SFX Tools`）；应用标识 `local.sfxtools.desktop`（沿用旧标识以承接数据迁移，不改）。
- 主分支 `main`，发版标签 `vX.Y.Z`。
- 版本号不写进目录名与文件名，由三处版本声明与 tag 承载。

## 分支与提交信息

- trunk-based：改动直接提交到 `main`，不长期开分支；一次提交只含一个完整目的，可单独回滚。
- 提交信息用中文，现状写法为 `<type>: <主题>`（如 `chore: 根目录收口…`）或 `<版本号>: <主题>`（如 `0.2.3: 数据根迁到 D:\Apps\sfxtools`）；格式化/搬文件不与功能混提。
- 远端为 `origin` → `https://github.com/l7feng/sfx-tools.git`。**未获用户授权不 push、不改写历史、不 force push**。
- 仓库目录 `D:\Ai-Files\Repos\sfx-tools` 在 Work 与 Home(7Feng) 两端经 Syncthing 同步：不要两端并行改同一文件。

## 开发与运行

- 开发启动：`scripts\start-dev.cmd`（加载 MSVC 环境后跑 `npm run tauri dev`，Vite 在 `127.0.0.1:5173`）；`scripts\start-dev.cmd --check` 只校验 `cl.exe`/`link.exe`/`rustc`/`cargo`，不启动应用。
- 浏览器预览：`scripts\preview.cmd` 或 `npm run dev`（`http://127.0.0.1:5173/`，素材库页面加 `?catalog`）；浏览器里没有 Tauri 原生命令，素材库/波形/拖出只能在原生窗口验证。
- 环境要求：Node.js 22+（`npm test` 依赖 `--experimental-strip-types`）、Rust `1.99.1-x86_64-pc-windows-msvc`（见 `rust-toolchain.toml`）、MSVC C++ 生成工具与 Windows SDK、WebView2 Runtime。
- 工具链路径不硬编码到业务代码：`scripts/verify.ps1` 与 `scripts/release.ps1` 内置 `CARGO_HOME=D:\Ai-Files\Tools\BuildEnv\sfx-tools-rust\cargo`、`RUSTUP_HOME=...\rustup`、`RUSTUP_AUTO_INSTALL=0`，并按 `vswhere` → `D:\Ai-Files\Tools\BuildEnv\vs2022-cpp` → `C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools` 的顺序找 `vcvars64.bat`；`verify.ps1` 会校验 `rustc` 为 `release: 1.99.1` / `host: x86_64-pc-windows-msvc`。
- 可选外部依赖：FFmpeg（`SOUND_WORKBENCH_FFMPEG` 指定）、Python 3.12（授权开发服务与 AI 桥）、本地 ONNX 模型（CLAP 语义检索/音频-文本）。缺失时对应功能在界面提示不可用，不阻塞基础功能。
- 测试用 Python 3.12：`cargo test` 的授权互操作测试需要真实 `python.exe`，由环境变量 `SFX_PYTHON312` 指定；未设置时 `scripts/verify.ps1` 与 `scripts/release.ps1` 依次用 `py.exe -3.12`、`%LOCALAPPDATA%\Programs\Python\Python312\python.exe`、`%ProgramFiles%\Python312\python.exe` 探测并写回该变量，探测不到时测试直接失败（不跳过）；直接跑 `cargo test` 时需自行设置 `SFX_PYTHON312`。源码里不写任何机器绝对路径。
- 同机协作纪律：用户可能正在使用同一台机器——**不启动 GUI、不抢前台/鼠标键盘、不结束用户正在运行的 SFX Tools 进程**；构建与测试用低优先级（`Start-Process -PriorityClass Idle` 或等价方式）；必须目视确认的项写进回报待办。
- 同一份素材库同时只允许一个实例（启动锁）；稳定版与 debug 版共用该锁。

## 构建与打包

- release 单文件：`npm run tauri -- build --no-bundle`，产物 `src-tauri\target\release\sfx-tools.exe`；`bundle.active=false`，不产出安装包。
- debug：`powershell -ExecutionPolicy Bypass -File .\scripts\verify.ps1 -Action build`，产物 `src-tauri\target\debug\sfx-tools.exe`。
- 构建前清掉 `SW_FFMPEG_PATH` / `SOUND_WORKBENCH_FFMPEG`，避免把开发机 FFmpeg 路径打进产物。
- 产物校验必须同时满足：构建日志含 `Finished release profile` 与 `Built application at:` 且退出码 0；`FileVersion`/`ProductVersion` 等于目标版本；记录字节数、修改时间、SHA256；二进制可检索到关键标识（至少 `storage.json`、`D:\Apps\sfxtools`、`waveform_preheat`、`catalog_drag_processed`）。若产物修改时间早于本次构建开始时间，需在回报中写明（cargo 判定无需重编）。
- 现行发布位置 `D:\Apps\sfxtools\app\`：`SFX Tools.exe`、`README.md`、`sfx-tools.ico`、`SHA256SUMS.txt`；`D:\Ai-Files\Tools\Exe` 仅作旧版归档，不再作为打包出口或回滚入口。
- `SHA256SUMS.txt` 格式 `<sha256小写>  SFX Tools.exe`，LF 换行，兼容 `sha256sum -c`。
- 桌面只有一个「SFX Tools」快捷方式，指向 `D:\Apps\sfxtools\app\SFX Tools.exe`（工作目录 `D:\Apps\sfxtools\app`、图标 `D:\Ai-Files\Repos\sfx-tools\assets\icons\app.ico`）；权威清单在 `D:\Ai-Files\Tools\DesktopShortcuts\shortcuts.json`。

## 版本与发版

- SemVer（`MAJOR.MINOR.PATCH`）：日常开发/调试不动版本号，只有更新稳定版才发版；新功能或用户可感知的行为改进升 MINOR，纯修复/文案升 PATCH，两者都有按 MINOR，`MAJOR` 暂不使用。
- 版本同步点：`package.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json`（三处为准），并同步 `package-lock.json`、`src-tauri/Cargo.lock` 的 `sfx-tools` 包版本、`README.md` 的「当前版本」、本文件首段版本号。
- `CHANGELOG.md`：顶部维护 `## [未发布] - YYYY-MM-DD`，小节用「新增 / 优化 / 修复 / 整理」；发版改为 `## [x.y.z] - YYYY-MM-DD`，最新在上。不发布没有 CHANGELOG 条目的版本。
- 发布顺序（测试 → 构建 → 校验 → 备份 → 更新稳定版 → 回报）：`powershell -ExecutionPolicy Bypass -File .\scripts\release.ps1 -Version X.Y.Z`；脚本支持 `-SkipTests`（复用已通过的测试）、`-SkipDeploy`（只构建校验）、`-GitCommit`（提交并打 `vX.Y.Z` 标签）。
- 备份：覆盖前把现有 `D:\Apps\sfxtools\app\SFX Tools.exe` 复制为 `SFX Tools.exe.<YYYYMMDD-HHMM>.bak`，同目录只留最近一份。
- 稳定版 exe 正在运行或无法覆盖时**绝不结束用户进程**：中止更新并如实回报，待用户关闭后重跑。
- 回滚：用该 `.bak` 覆盖回 `SFX Tools.exe`。

## 运行数据落点

- 运行数据根固定为 `D:\Apps\sfxtools\`，五子目录含义不变：`app\`（程序本体，只读）、`data\`（`storage.json`、WebView2 布局、日志、授权、备份）、`library\`（`catalog.sqlite`）、`waveforms\`（波形/频谱缓存，可再生）、`clips\`（音频工具结果、叠层渲染、拖拽临时片段）。
- 引导配置固定 `D:\Apps\sfxtools\data\storage.json`（即使改了 data 路径也从这里读）。
- 自定义 `data / library / waveforms / clips` 路径保存后**下次启动生效**，不自动搬数据；路径不可用时回退默认并提示。
- 路径常量单点集中在 `src-tauri/src/storage.rs::DEFAULT_BASE`，其余位置不重复硬编码；源码仓内不落运行数据。
- D 盘不可写时才回退 `%LOCALAPPDATA%\local.sfxtools.desktop\`，回退后仍是同一套五子目录结构。
- `data\migration-report.json` 由程序读写、设置页展示，不要删除。
- 完整备份 = 退出程序后复制整个 `D:\Apps\sfxtools\`；设置页「数据备份」产出 `VACUUM INTO` 快照 + `settings.json` + `manifest.json`。

## 禁止进仓与禁止改动

- 禁止进仓（`.gitignore` 已覆盖）：`node_modules/`、`dist/`、`build/`、`target/`、`src-tauri/gen/`、`Temp/*`、`*.log`、`*.sqlite*` / `*.db`、`*.bak` / `*.bak-*`、`.env` / `.env.*`、`*.pem` / `*.key` / `*.pfx` / `*.p12` / `*.dpapi`、`*.sync-conflict-*`、`__pycache__/`。
- 不手改：`dist/`、`src-tauri/target/`、`src-tauri/gen/`、`node_modules/`。
- 锁文件（`package-lock.json`、`src-tauri/Cargo.lock`）只在版本同步或依赖变更时改，不手工编辑。
- 一次性产物、实验脚本、临时日志放 `Temp/`，不入库、不跨机共享。
- 判据：一条路径能否进仓，看它能否由仓库内容确定性重建。

## 常用命令

- 依赖安装：`npm install`。
- 前端单测：`npm test`（`node --experimental-strip-types --test "test/*.test.ts"`），当前 12 个文件 / 66 项全过。
- 前端类型检查与构建：`npm run build`（`tsc && vite build` → `dist/`）。
- Rust 单测：`powershell -ExecutionPolicy Bypass -File .\scripts\verify.ps1 -Action test`（自动加载 MSVC + 固定 Rust 工具链）。
- check / build / dev：`.\scripts\verify.ps1 -Action check|build|dev`。
- 测试夹具：`tools\generate-fixtures.ps1` 生成 `build\s1-samples\`（需本机 FFmpeg/FFprobe），缺失时部分 Rust 测试会失败。
- 发版：`.\scripts\release.ps1 -Version X.Y.Z`（详见 `Get-Help .\scripts\release.ps1 -Full`）。
- Rust 失败基线：255 通过 / 0 失败 / 7 忽略。两项 `licensing` 互操作测试通过 `SFX_PYTHON312`（或脚本自动探测）拿到真实 Python 3.12，机器上没有 3.12 时这 2 项会直接失败而不是跳过，按上文补齐解释器路径即可；`model_download` 依赖回环/curl 的用例偶发网络失败，先重跑确认；出现其他失败一律视为回归，发布前必须清零。7 项 `ignored` 需要真实 FFmpeg/Python/长耗时环境。
- 收尾：测试后清掉 `build\`、日志与一次性脚本，仓库内不留构建产物。
