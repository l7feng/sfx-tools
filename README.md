# SFX Tools（音效与音乐素材工作台）

> 面向音效与音乐素材的 Windows 本地工作台：按原路径索引本地素材，提供搜索筛选、波形试听与片段拖出、标签/收藏/播放列表、BPM/调性估算、音频工具与收藏导出；不搬移、不改写源音频。

当前版本：`0.2.4`（以 `package.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json` 三处为准） · 技术栈：Tauri 2 + React 19 + TypeScript + Rust · 数据全部保存在本机 SQLite，无需额外数据库服务。

![SFX Tools 主界面](docs/images/main-window.png)

## 功能特性

### 素材库与检索

- **音效库 / 音乐库双库**：以「原路径引用」方式登记本地文件夹，不移动、不改写源音频；支持把文件夹拖入窗口、原生选择文件夹或粘贴路径导入。
- **目录与维护**：左侧原路径目录树、常用路径置顶与颜色标记、重扫（自动清理确认已消失的记录）、失联重定位、隐藏不可用素材。
- **音频格式**：WAV、AIFF（AIF）、FLAC、MP3、M4A（AAC）。
- **搜索**：关键词匹配文件名、路径与库内标签；可开关「跨语言」（本地静态中/英/日/韩词表，输一种语言同时命中其他写法）与「含元数据」（把 WAV/BWF 的 `bext`/`iXML` 文本纳入检索，需在 0.1.21 之前建立的旧库重扫一次补齐索引）。
- **筛选与排序**：格式、名称/时长/采样率升降序；音乐库额外提供「曲风 / 情绪 / 用途场景 / 乐器 / 人声 / BPM / 调性 / 时长」维度筛选（多选取交集，预置值可在设置里编辑），以及音乐库专属的 BPM、调性列。

### 列表、标签与定位

- **可配置列表**：默认列序为 `# / 收藏 / 波形 / 文件名 / 分类 / 时长 / …`（收藏列排在波形列之前）；列显示/隐藏、拖拽表头调整顺序、箭头微调、列宽调整与布局持久化均可在列设置中完成，也可直接拖动表头重排。
- **旧列布局迁移**：升级后，如果本地保存的列序仍是旧版默认列序（波形在收藏前），会一次性迁移到新默认列序；用户自定义过的列序、列宽和隐藏列保持不变，重复加载不会反复改写。
- **标签列**：5 库内自定义标签列（「标签」）默认隐藏，可在列设置中勾选显示；兼容旧存档升级（已开启过的保持开启，否则默认隐藏）。
- **列内标签与元数据**：自定义标签、分类、收藏与分组、播放列表、试听历史（最近 100 条）保存在本机 SQLite；标签只写入素材库，不改写音频文件元数据。WAV/BWF 的 `bext`（描述、制作者、参考号、日期时间、timeReference）与 `iXML`（PROJECT/SCENE/TAKE/TAPE/NOTE 及 `SW_` 私有字段）可在详情面板读写，写回采用同目录临时文件 + 回读校验 + 原子替换，仅替换 `bext`/`iXML`，其余 chunk 原样复制。
- **在资源管理器中定位**：工具栏「打开位置」、Alt+Enter、素材右键菜单、详情面板「在资源管理器中显示」及文件夹右键菜单均走同一条路径定位逻辑（`reveal_path`）——优先调用 Windows Shell（`SHOpenFolderAndSelectItems`）在资源管理器中打开文件夹并选中目标（文件或文件夹），复用已打开的窗口并滚动到目标，失败时回退到 `explorer.exe /select,"<完整路径>"`。任务抽屉「打开目录」与设置页「打开缓存目录 / 备份文件夹」只打开目录本身（`open_folder`）。

### 播放、波形与片段拖出

- **真实波形**：列表小波形 + 底部完整波形（全长峰值，可按声道分轨显示 L/R；设置里可选「简化小波形」以加快列表渲染）；波形视图支持峰值、峰值+RMS、频谱图、频谱+波形、按频率着色。列表小波形与底部波形优先读取 `D:\Apps\sfxtools\waveforms\` 持久缓存；前台最多 3 路并行解码，启动后后台预热音效库前 60 条、素材库翻页前预热当前页，后台预热在前台请求到来时主动让路；详情底部小波形复用简化缓存。
- **试听与选区**：列表小波形点击从该位置试听；当前素材正在播放或暂停时再次点击同一行小波形即停止，点击其他行小波形切换试听；底部完整波形单击定位播放头（播放中即时跳转，暂停时定位并保持暂停；停止或播完后单击先定位并标为「已暂停」，再按播放/空格从该位置开始；停止/结束后直接播放从头部开始），Space 播放/暂停，支持循环、进度定位、音量调节（默认 80%，旧偏好通过一次性标记 `volumeMigratedTo80` 迁移到 80%，不直接改 WebView 存储字节）；变速与音量滑杆可 Ctrl+左击复位。在完整波形上左键拖选片段，两端手柄可调整或交换；框选后单击波形其他区域取消选区并定位播放头；「试听当前选区」「导出当前选区」在波形右键菜单中，导出当前选区 WAV 不覆盖同名文件。
- **3B 选区拖出**：普通左键拖选建立选区；在选区内按住 Ctrl 并用左键拖拽，可直接拖出后台预渲染的选区临时片段 WAV（存 `clips\clip-drag-v1`，24 小时过期清理；不弹窗、不是原文件；拖入 DAW 后不能回扩到选区外）。
- **拖出到 DAW**：列表行（支持多选）、选区临时片段、底部音频工具「处理结果」均可直接拖出；从 Pro Tools 等外部程序切回时的第一次点击由低级鼠标钩子提前激活窗口，避免「第一下只能激活、拖不出素材」。单选激活素材时列表行拖出的是对应处理结果，多选或其他素材仍拖原文件。
- **底部音频工具**：反转、单声道分离、距离、效果器、叠层、变速；统一「处理结果」通道把反转 / 单声道分离 / 距离 / 效果器 / 变速的产物记入激活态，结果条或设置面板直接提供「拖到 DAW」，不弹导出窗口、不改原文件、不覆盖同名。反转点击后波形立即按反转时间轴镜像显示（再次点击取消）；单声道分离可在结果条切换左/右声道；距离/效果器/变速按面板设置生成后直接拖出；叠层仍走独立渲染/导出。

### 收藏、播放列表与收藏导出

- **收藏与分组**：收藏可分组（侧栏收藏页按「全部收藏 / 未分组 / 分组」浏览）；播放列表可新建、加入与筛选；试听历史保留最近 100 条。
- **导出到文件夹 / 更新导出**：收藏页顶部提供「导出到文件夹」（首次选择目标文件夹）与之后的「更新导出」增量更新，「更换文件夹…」切换目标。每个收藏范围分别记住目标文件夹与导出清单。
- **导出范围与口径**：范围是当前收藏范围（全部收藏 / 未分组 / 某个分组）下的全部素材，与分页、临时搜索、格式或时长筛选无关；**只增不删**——不会删除目标文件夹里已有的文件，已移出收藏范围的旧导出只统计不清理。
- **增量判定**：以「源文件大小+修改时间与上次清单一致」且「目标副本大小+修改时间仍等于上次导出结果」为依据：
  1. 清单无记录 → 新增；
  2. 记录的文件在目标处缺失 → 按记录名补回；
  3. 目标仍是上次写出的完整副本 → 源未变则跳过，源已变化则原子替换我们自己的副本；
  4. 目标位置被其他文件/文件夹占用，或副本被外部改动 → 不覆盖，自动另存为 `名称 (2)`、`名称 (3)`… 并更新清单。
- **导出前校验**：源素材状态不可用或源文件大小/修改时间与库记录不一致时跳过该条并给出说明；写入过程中先写临时文件再落盘，失败不留下半成品。

### 音乐库与管理工具

- **BPM / 调性估算**：导入音乐库后后台排队估算（自写 FFT + 自相关 + Krumhansl 模板，无第三方模型依赖）；无稳定拍点返回「—」不硬凑，调性为候选并提示人工复核；人工填写的 `BPM:` / `调性:` 标签优先于算法结果。历史素材可在「管理 › 库维护」补齐分析。
- **管理窗口**：`UCS 分类建议`（推断 CatID 与子类，逐条确认后写入标签，不改名）、`重复素材`（SHA256 字节相同或波形与时长一致的重复项，只合并目录记录，不动源文件）、`叠层编排`（单次最多 12 层，渲染 48kHz/双声道/PCM16 WAV）、`库维护`、`批量导出与转换`（原文件副本导出、SoXR 重采样、atempo 保调变速，依赖本机 FFmpeg，输出 PCM24 WAV，默认不覆盖同名文件）、`音频信息`、外部程序入口（`UCS Namer`、`Audio Dedup`，首次启动可配置路径或自动查找，SFX Tools 只负责定位/启动）。
- **设置与备份**：深/浅色主题与强调色、波形配色、启动页、目录树行高、布局记忆；输出设备与试听行为；搜索默认开关与音乐筛选模板；「存储与缓存」页按 `D:\Apps\sfxtools\` 五子目录（`app / data / library / waveforms / clips`）展示并允许随时更改 `data / library / waveforms / clips` 路径（选择路径 / 重置为默认 / 打开当前目录，保存后下次启动生效）；波形图缓存开关、分组统计、清空与预生成（缓存上限按变体分配：简化小波形 16,384 条/128 MB、完整列表波形 1,024 条/64 MB、底部完整波形 512 条/128 MB、频谱/RMS 分析 256 条/128 MB，均可由开关关闭）；临时文件清理（只清白名单可再生产物）；数据备份（`VACUUM INTO` 一致性快照 + SHA256 + `integrity_check` + manifest + `settings.json` 界面设置快照）。

## 界面截图

> 截图使用为文档生成的合成演示素材库并在隔离数据目录下拍摄（1440×940 默认窗口、深色主题），不包含真实用户素材。主界面见顶部。

| 搜索与筛选 | 波形选区 |
| --- | --- |
| ![跨语言搜索](docs/images/search-cross-language.png) 打开「跨语言」后搜索 `rain`，命中中文命名的「轻柔雨声 / 雨滴近景」 | ![波形选区](docs/images/waveform-selection.png) 完整波形上拖选片段，弹出片段栏与 Ctrl+左键拖出临时 WAV 提示 |
| **列设置** | **标签列** |
| ![列设置](docs/images/column-settings.png) 列显示/隐藏、上下微调与恢复默认；「标签」列默认关闭，可在此开启 | ![标签列](docs/images/tags-column.png) 开启「标签」列后，列表直接显示每条素材的库内标签 |
| **收藏与导出** | **音乐库** |
| ![收藏与导出](docs/images/favorites-export.png) 收藏分组筛选与「导出到文件夹 / 更新导出」条，示例完成一次增量导出（新增 8） | ![音乐库](docs/images/music-library.png) 音乐库的 BPM/调性列、维度筛选条与音乐标签详情 |
| **设置** | **管理窗口** |
| ![设置](docs/images/settings.png) 设置窗口：显示与布局 / 音频试听 / 音效库 / 音乐库 / 存储与缓存 / 数据备份 / 模块开关 / 账号 / 关于 | ![管理窗口](docs/images/tools-overview.png) 「管理」窗口：库工具、制作转换与扩展外部程序入口 |

## 使用方式

### 稳定版（免安装单文件）

- 可执行文件：`D:\Apps\sfxtools\app\SFX Tools.exe`（Tauri release/no-bundle，非安装包）
- 桌面快捷方式：`SFX Tools（稳定版）`，目标为上述 exe，工作目录为 `D:\Apps\sfxtools\app`
- 同目录 `SHA256SUMS.txt` 记录校验值；更新前的旧 exe 备份为 `SFX Tools.exe.<YYYYMMDD-HHMM>.bak`（只保留最近一份）
- 存储按 `D:\Apps\sfxtools\` 五子目录布局（见下方「数据存放」）；首次启动会把旧版 `%LOCALAPPDATA%\local.sfxtools.desktop\` 的素材库、界面布局（WebView2）、缓存与日志复制过来。旧数据、旧安装目录与 `D:\My-Software\Tools\SFX Tools` 联接已于 2026-12-15 按用户确认清理，不再保留回滚副本；`data\migration-report.json` 保留用于设置页展示迁移记录。
- 首次启动会弹出「先配一次，之后一键就用」窗口，可为 `UCS Namer`、`Audio Dedup` 两个外部程序选择路径；可点「稍后再说」跳过，之后在「管理 › 扩展配置」重开。外部程序不是运行所必需的。

### 开发模式

- `scripts/start-dev.cmd --check`：只加载环境并检查 `cl.exe`、`link.exe`、`rustc.exe`、`cargo`，不启动应用。
- `scripts/start-dev.cmd`：加载 MSVC 环境并执行 `npm run tauri dev`，启动 Vite（`127.0.0.1:5173`）与原生调试窗口。
- `scripts/preview.cmd`（或 `npm run dev`）：仅启动 Vite 浏览器预览，打开 `http://127.0.0.1:5173/`（素材库页面为 `?catalog`）。浏览器里没有 Tauri 原生命令，素材库、波形、播放与拖出等能力需在原生窗口中使用。
- 调试产物位于 `src-tauri/target/debug/sfx-tools.exe`，可用 `scripts/verify.ps1 -Action build` 构建。
- 本机同一时间只允许一个 SFX Tools 实例打开同一份素材库（启动锁），旧版本仍在运行时会提示先关闭。

## 开发与构建

### 环境要求

- Windows 10/11 x64，已安装 WebView2 Runtime（Windows 11 通常自带）。
- Node.js 22+ 与 npm（本机验证环境：Node v22.23.5、npm 10.9.9；`npm test` 依赖 Node 的 `--experimental-strip-types`）。
- Rust `1.99.1`（`x86_64-pc-windows-msvc`，见 `rust-toolchain.toml`）。
- MSVC C++ 生成工具与 Windows SDK（VS 2022 Build Tools 或 Visual Studio，需提供 `cl.exe`、`link.exe`）。
- 可选外部依赖：FFmpeg（批量转换/保调变速/部分 Python 桥）、Python 3.12（本地授权开发服务与 AI 桥）、本地 ONNX 模型（CLAP 语义检索/音频-文本）。

本机的 `scripts/start-dev.cmd` 与 `scripts/verify.ps1` 内置了便携工具链路径：`CARGO_HOME=D:\Ai-Files\Tools\BuildEnv\sfx-tools-rust\cargo`、`RUSTUP_HOME=D:\Ai-Files\Tools\BuildEnv\sfx-tools-rust\rustup`，并按 `vswhere` → `D:\Ai-Files\Tools\BuildEnv\vs2022-cpp` → `C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools` 的顺序寻找 `vcvars64.bat`；`scripts/verify.ps1` 还会严格校验 `rustc` 为 `release: 1.99.1` / `host: x86_64-pc-windows-msvc` 并禁用自动安装。**换到其他机器时**请把 Rust 工具链装到对应位置并修改脚本中的路径，或自行加载 MSVC 环境后直接使用下方的 npm / tauri 命令。

### 常用命令

| 命令 | 作用 |
| --- | --- |
| `npm install` | 安装前端依赖 |
| `npm test` | 运行 `test/*.test.ts` 前端单测（`node --experimental-strip-types --test`） |
| `npm run build` | `tsc && vite build`，类型检查并构建前端到 `dist/` |
| `npm run tauri dev` 或 `scripts/start-dev.cmd` | 启动开发模式原生窗口 |
| `npm run tauri -- build --no-bundle` | 构建 release 单文件 `src-tauri/target/release/sfx-tools.exe`（不生成安装包） |
| `powershell -ExecutionPolicy Bypass -File ./scripts/verify.ps1 -Action check` | `npm run build` + `cargo check` |
| `powershell -ExecutionPolicy Bypass -File ./scripts/verify.ps1 -Action test` | `cargo test` |
| `powershell -ExecutionPolicy Bypass -File ./scripts/verify.ps1 -Action build` | 构建 debug/no-bundle（构建前只结束路径匹配的本工程 debug exe） |
| `powershell -ExecutionPolicy Bypass -File ./scripts/release.ps1 -Version X.Y.Z` | 按发版规程：同步版本号 → 前端/Rust 测试 → 低优先级 release 构建 → 校验日志/版本/SHA256/关键标识 → 备份旧稳定版 → 更新 `D:\Apps\sfxtools\app` 与快捷方式校验 → 回报（`-SkipTests` 可复用已通过测试，`-SkipDeploy` 只构建校验，`-GitCommit` 在有 `.git` 时提交并打 `vX.Y.Z` 标签；详见脚本帮助） |
| `powershell -ExecutionPolicy Bypass -File ./scripts/verify.ps1 -Action dev` | 启动开发模式 |

### 测试说明

- 前端单测位于 `test/*.test.ts`，覆盖列布局与默认列序迁移、收藏导出状态/文案、搜索范围、目录树点击与筛选、偏好与音量迁移、统一处理结果通道/声道收敛、波形数据反转预览、失联补救与任务中心状态、`closest` 判空兼容等；当前 12 个文件、66 项用例。
- Rust 单测位于 `src-tauri/src/*.rs`（`#[cfg(test)]` 模块），用 `scripts/verify.ps1 -Action test`、`scripts/release.ps1` 或 `cargo test` 运行；当前 **255 通过 / 0 失败 / 7 忽略**。2 项 `licensing` Python 互操作测试需要真实 Python 3.12 解释器：由环境变量 `SFX_PYTHON312` 指向 `python.exe`，`scripts/verify.ps1` / `scripts/release.ps1` 未设置时会用 `py.exe -3.12` 与标准安装位置自动探测；直接跑 `cargo test` 前请自行设置该变量，否则这 2 项失败（不会跳过）。另有个别 `model_download` 回环用例依赖本机 curl，网络抖动时偶发失败，重跑即可。`cargo test` 前如缺少 `build\s1-samples\` 合成夹具，先运行 `tools/generate-fixtures.ps1`（需要本机 FFmpeg/FFprobe）。
- `tests/` 下是迁移前的历史验收脚本（`.mjs`、`.py`），未接入 `npm test`；`tools/` 下是辅助工具（合成样本生成、目录库备份、语义评测脚手架、本地授权开发服务）。

### 版本记录

- 发布规则与顺序见 [`AGENTS.md`](AGENTS.md)「版本与发版」；发布脚本为 [`scripts/release.ps1`](scripts/release.ps1)（日常 debug 不动版本号；稳定版新功能升 MINOR、修复升 PATCH；同步 `package.json` / `src-tauri/Cargo.toml` / `src-tauri/tauri.conf.json` 并写 CHANGELOG；有 `.git` 且获授权时提交并打 `vX.Y.Z` 标签，推送需额外授权）。
- 逐版变更见 [`CHANGELOG.md`](CHANGELOG.md)（0.2.0 起为版本次节 + 历史版本表）。
- 旧版 README（原本的仓库首页与早期开发阶段记录）原样归档在 [`docs/development-log.md`](docs/development-log.md)。

## 数据存放

应用标识为 `local.sfxtools.desktop`（沿用旧标识以便迁移）。默认根目录为 `D:\Apps\sfxtools\`，按五个子目录分工；**不再把运行数据写在 `%LOCALAPPDATA%` 下**（只有 D 盘不可写时才临时回退到 `%LOCALAPPDATA%\local.sfxtools.desktop\`，回退后仍是同样的五子目录结构）。

| 路径 | 说明 |
| --- | --- |
| `app\` | 程序本体：`SFX Tools.exe`、`README.md`、`sfx-tools.ico`、`SHA256SUMS.txt`（路径随 exe 所在目录，设置页只读展示） |
| `data\storage.json` | 引导配置：缓存开关、`data / library / waveforms / clips` 自定义路径、备份目录；固定在默认根的 `data\` 下，即使改了 data 路径也仍从这里读取 |
| `data\webview\EBWebView\` | WebView2 用户数据（界面布局、列宽、偏好等 localStorage） |
| `data\logs\crash.log` | 崩溃/错误日志，超过 1 MB 滚动为 `crash.log.1` |
| `data\backup\` | 数据备份输出目录；每次备份是独立子目录（`catalog.sqlite` 一致性快照、`settings.json`、`manifest.json`、`README.txt`），可在后备配置中自定义 |
| `data\licensing-v1\`、`extapp\`、`dedup\` | 本地账号/授权数据、外部程序（UCS Namer）路径记忆、Audio Dedup 工作目录与路径记忆 |
| `data\audio-index-v1\`、`audio-text-v1\`、`semantic-vector-v1\`、`semantic\`、`model-registry-v1\`、`model-downloads-v1\`、`library-maintenance-v1\` | 声学特征索引、音频-文本桥缓存、CLAP 语义向量索引、模型登记/下载缓存、库维护临时文件 |
| `library\catalog.sqlite` | 主数据库（内嵌 SQLite，WAL 模式）：`assets`、`user_metadata`（收藏/分组/标签）、`playlists` / `playlist_items`、`play_history`、`catalog_directories`、`pinned_paths`、`jobs`、`asset_libraries`、`asset_fingerprints`、`favorite_exports` / `favorite_export_items` 等；同目录有 `catalog.instance.lock`、`startup.lock` 与 WAL/SHM 文件 |
| `waveforms\` | 波形与频谱缓存：`waveforms-v1`（列表波形）、`waveforms-mini-v1`（简化小波形）、`full-wave-v1`（完整波形）、`visual-analysis-v1`（高级频谱/RMS）；可再生，可随时清空 |
| `clips\` | 片段导出默认目录与可再生临时产物：`audio-tools-v1`（音频工具结果）、`layer-renders-v1`（叠层渲染结果）、`clip-drag-v1`（拖拽选区临时片段，24 小时过期清理）；导出/拖拽的「选择文件夹」默认从这里打开，仍可另选别处 |

前端界面偏好在 WebView2 localStorage 中：`sound-workbench-layout-v1`（列宽/列序/隐藏列/面板尺寸）、`sound-workbench-preferences-v1`（各类偏好与一次性迁移标记）、`sfx-tools-theme-v1`（主题与强调色）。

### 路径自定义与生效

- 设置 →「存储与缓存」展示五子目录的标签、路径、占用与是否自定义；`app` 只读，其余四类各有「选择路径 / 重置为默认 / 打开当前目录」。
- 保存后写入 `data\storage.json`，**下次启动生效**；界面会标出「下次启动生效」并同时显示当前仍在使用的旧路径。已保存的自定义路径若不可用（如离线盘），启动时自动回退默认目录并在设置页提示。
- 修改路径只改配置，**不会自动搬走旧目录里的数据**；需要保留的内容请在退出程序后自行复制到新目录（素材库、授权、WebView 布局）。
- 目录校验：必须是绝对路径、不含 `..`、无符号链接、可写，且四类目录不能与 `app` 或彼此相同/互相包含。缓存/临时清理只动白名单目录里的普通文件，不递归、不碰 `catalog.sqlite` 与用户导出成品。

### 旧版数据迁移（复制迁移；旧位置已于 2026-12-15 清理）

- 首次以新版启动时（`--storage-migrate-headless` 可只做引导+迁移后退出，不显示窗口），若目标不存在则从旧位置**复制**：
  - `%LOCALAPPDATA%\local.sfxtools.desktop\catalog.sqlite` → `library\catalog.sqlite`：优先 `VACUUM INTO`（含 WAL 中未检查点的内容），失败回退为复制主库+WAL/SHM 后合并；通过 `integrity_check` 才落盘，绝不覆盖已有目标库；
  - `EBWebView\` → `data\webview\EBWebView\`；`licensing-v1`、`backup`、`audio-text-v1`、索引目录等 → `data\` 对应子目录；
  - `waveforms-v1` / `waveforms-mini-v1` / `full-wave-v1` / `visual-analysis-v1` → `waveforms\`；
  - `audio-tools-v1` / `layer-renders-v1` / `clip-drag-v1` → `clips\`；
  - `%APPDATA%\sfx-tools\{crash.log, dedup, extapp}` → `data\logs\`、`data\dedup\`、`data\extapp\`；
  - 旧版自定义过缓存根时，缓存从其自定义目录复制；旧版 `settings-cache.json` 的 `enabled / custom_root / backup_root` 作为首次种子写入配置。
- 每个文件只补目标缺失项，已存在的一律跳过；复制先写临时名再改名。旧文件一律不删除、不改名。迁移结果写入 `data\migration-report.json` 并在设置页展示；全部成功即有警告才会标记完成，之后启动不再重复扫描旧目录。
- 若旧版实例仍在运行（旧 `startup.lock` 被占用），新版会提示先关闭旧版，避免新旧两套库各自写入。迁移失败会阻止启动并提示，不会静默新建空库。
- 回滚：2026-12-15 起旧版目录、旧数据与旧备份已清理，不能再靠运行旧版 exe 回滚；需要回退时以退出程序后复制的整个 `D:\Apps\sfxtools\` 备份或重新构建此前版本为准。注意新版运行期间写入新库的改动不会自动回流旧库。

> 备份/迁移建议：退出程序后复制整个 `D:\Apps\sfxtools\` 即可；也可使用设置页「数据备份」。素材库只保存文件路径引用，换机器/移动素材后需要重新添加路径或使用失联重定位。

## 目录结构

```text
sfx-tools/
├─ src/                          # React + TypeScript 前端
│  ├─ catalog.tsx                # 素材库主界面：列表、搜索、筛选、收藏页、工具栏
│  ├─ workbench-state.ts         # 列定义、默认列序、列布局清洗与迁移、选择逻辑
│  ├─ native-player.tsx          # 底部播放器、完整波形、反转预览、片段选区与拖出
│  ├─ audio-armed.ts             # 统一「处理结果」激活态（反转/分离/距离/效果器/变速）
│  ├─ processed-drag.tsx         # 统一「拖到 DAW」手柄（catalog_drag_processed）
│  ├─ waveform-data.ts           # 波形数据/反转时间轴换算等纯函数
│  ├─ asset-detail.tsx           # 右侧素材详情：收藏/分组、我的标签（库内 SQLite）、文件信息、BWF 元数据
│  ├─ favorite-export.tsx        # 收藏页「导出到文件夹 / 更新导出」条
│  ├─ favorite-export-client.ts  # 收藏导出前端状态与命令封装
│  ├─ task-center*.ts(x)         # 任务胶囊/抽屉与已结束任务持久化状态
│  ├─ dom-target.ts              # DOM 事件目标/closest 兼容判空小工具
│  ├─ column-settings.tsx        # 列设置弹窗
│  ├─ settings*.tsx              # 设置窗口与各面板
│  ├─ tools-window.tsx           # 管理窗口
│  ├─ tool-navigation.ts         # 工具注册表与搜索
│  ├─ plugins/                   # 插件工作区（只读骨架）
│  └─ ...                        # 音频工具、主题、上下文菜单、样式等
├─ src-tauri/                    # Tauri 2 / Rust 后端
│  ├─ src/main.rs                # 入口、程序化建主窗口（WebView2 目录指向 data\webview）、命令注册
│  ├─ src/storage.rs             # D:\Apps\sfxtools 五子目录布局、引导配置、旧版数据复制迁移与报告
│  ├─ src/catalog.rs             # SQLite 目录库、扫描、搜索、标签/收藏/播放列表
│  ├─ src/favorite_export.rs     # 收藏导出到文件夹（增量、冲突另存、只增不删）
│  ├─ src/desktop.rs             # 资源管理器定位/打开目录、启动提示
│  ├─ src/source_ops.rs          # 素材来源与文件操作（重定位、移动、回收等）
│  ├─ src/player.rs / full_wave.rs / visual_analysis.rs  # 试听、完整波形、频谱/RMS（优先级解码闸门、inflight 去重、后台预热）
│  ├─ src/audio_tools.rs / layer_render.rs / workbench_jobs.rs  # 派生音频工具、叠层渲染、离线任务
│  ├─ src/bwf_metadata.rs        # WAV/BWF bext/iXML 读写
│  ├─ src/bpm_key.rs             # 音乐库 BPM/调性估算
│  ├─ src/settings_ops.rs / crash_log.rs / first_click.rs  # 设置/缓存/备份、崩溃日志、首次点击激活
│  ├─ src/audio_index.rs / semantic*.rs / audio_text.rs / model_*.rs / multilingual.rs  # 声学索引、语义检索、模型与跨语言词表
│  ├─ src/extapp.rs / dedup.rs / licensing.rs / plugins/  # 外部程序、去重接入、本地授权骨架、插件
│  ├─ Cargo.toml / tauri.conf.json / capabilities/
├─ test/                         # 前端 node:test 单测（*.test.ts）
├─ tests/                        # 历史验收脚本（.mjs/.py，未接入 npm test）
├─ tools/                        # 辅助脚本：合成样本、目录库备份、语义评测、本地授权开发服务
├─ assets/                       # 品牌图、图标、UCS 表、评测样例
├─ docs/
│  ├─ images/                    # 本 README 使用的界面截图
│  └─ development-log.md         # 旧版 README 归档
├─ scripts/
│  ├─ release.ps1                # 发版脚本：版本同步 → 测试 → 低优先级 release 构建 → 校验 → 备份 → 更新稳定版
│  ├─ start-dev.cmd              # 开发启动器（探测 MSVC 环境后运行 tauri dev；源码调试手动运行，桌面快捷方式指向稳定版 exe）
│  ├─ preview.cmd                # 浏览器预览
│  └─ verify.ps1                 # check / test / build / dev 验证入口
├─ Temp/                         # 本地临时工作区（.gitignore 忽略，仅占位 .gitkeep，不入库）
├─ AGENTS.md                     # 协作约定与发版规则（含目录职责、数据路径、回滚）
├─ CHANGELOG.md                  # 逐版变更记录（0.2.0 起版本小节 + 历史表）
├─ THIRD-PARTY-NOTICES.md        # 第三方组件许可说明（工作稿）
├─ rust-toolchain.toml / tsconfig.json / index.html / package.json
└─ ai_bridge.py / audio_text_bridge.py  # Python 桥脚本（可选 AI 能力）
```

## 已知限制

- **平台与分发**：仅支持 Windows（资源管理器定位依赖 Windows Shell/`explorer.exe`）；`tauri.conf.json` 中 `bundle.active=false`，构建只产出单个 exe，不生成安装包；目标机器需要 WebView2 Runtime。
- **只读源素材**：SFX Tools 不移动、不改写源音频；自定义标签、分类、收藏、播放列表只存本机 SQLite，不写入音频文件元数据。素材库绑定本机路径，换盘或移动文件夹后需重定位/重扫。
- **内嵌元数据**：`bext`/`iXML` 读写只覆盖 RIFF/WAVE（BWF）；MP3/FLAC/AIFF/M4A 只能使用库内标签。RF64 只读，`axml`/`chna`/`cart`/`ds64` 等未知块只透传不解析。
- **外部依赖**：批量重采样/保调变速依赖本机 FFmpeg（独立进程，不随 exe 分发；支持 `SOUND_WORKBENCH_FFMPEG` 指定）；CLAP 语义检索/音频-文本推理依赖 Python 3.12、ffmpeg 与本地 ONNX 模型（默认指向开发机 `D:/Ai-Files/Tools/BuildEnv/sfx-tools-ai` 与 `build/models`，发布 exe 不携带，未配置时界面会明确提示不可用）；中文语义相关性评测尚无真实人工标注结果，不宣称检索质量指标。
- **开发中/只读模块**：`插件与制作连接`（VST3 候选扫描、AAF/OMF 只读骨架）与 `Pro Tools 导入预览` 仍为开发中，写入类命令固定返回 `WRITE_BLOCKED`；`UCS Namer` 与 `Audio Dedup` 需要另行安装，SFX Tools 只负责定位与启动。
- **账号与授权**：本地开发框架，需手动启动 `tools/license-dev-service.py`，不接真实支付、邮件与短信；基础素材管理、试听、标签与导出不依赖账号。
- **测试环境**：`cargo test` 里 2 个 `licensing` Python 互操作测试需要本机 Python 3.12，由 `SFX_PYTHON312` 指定（脚本未设置时自动探测 `py.exe -3.12` 与标准安装位置），缺失时这 2 项失败而不跳过；7 项依赖真实 FFmpeg/Python/长耗时环境的用例默认 `ignored`；`tests/` 历史脚本需手工执行；`build\s1-samples\` 夹具需由 `tools/generate-fixtures.ps1` 生成（不入库）。
- **截图数据**：README 截图基于临时生成的合成演示素材库拍摄，示例标签、收藏数量与路径（`D:\Temp\sfx-shots\...`）仅作界面展示。

## 相关文档

- [`CHANGELOG.md`](CHANGELOG.md)：逐版变更记录
- [`docs/development-log.md`](docs/development-log.md)：旧版 README 归档（早期阶段开发记录）
- [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md)：第三方组件许可说明（工作稿）
- [`tools/license-dev-service.md`](tools/license-dev-service.md)：本地授权开发服务说明
