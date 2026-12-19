param([ValidateSet('check','test','build','dev')][string]$Action='check')
$ErrorActionPreference='Stop'
# 脚本位于 scripts\，仓库根为其上一级；后续 npm/cargo 命令与产物路径都以仓库根为准。
$RepoRoot=Split-Path -Parent $PSScriptRoot
$env:CARGO_HOME='D:/Ai-Files/Tools/BuildEnv/sfx-tools-rust/cargo'
$env:RUSTUP_HOME='D:/Ai-Files/Tools/BuildEnv/sfx-tools-rust/rustup'
$env:PATH="$env:CARGO_HOME/bin;$env:PATH"
$env:RUSTUP_TOOLCHAIN='1.99.1-x86_64-pc-windows-msvc'
$env:RUSTUP_AUTO_INSTALL='0'
# VS 的 MSVC 环境：优先用 vswhere 定位，失败后按顺序检查两台机器的已知路径。
$vcvars=$null
$vswhere="${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
if(Test-Path $vswhere){
    $install=(& $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath | Select-Object -First 1)
    if($install){
        $candidate=Join-Path $install 'VC/Auxiliary/Build/vcvars64.bat'
        if(Test-Path $candidate){$vcvars=$candidate}
    }
}
if(!$vcvars){
    foreach($candidate in @(
        'D:/Ai-Files/Tools/BuildEnv/vs2022-cpp/VC/Auxiliary/Build/vcvars64.bat',
        'C:/Program Files (x86)/Microsoft Visual Studio/2022/BuildTools/VC/Auxiliary/Build/vcvars64.bat'
    )){
        if(Test-Path $candidate){$vcvars=$candidate;break}
    }
}
if(!$vcvars){throw '未找到 MSVC vcvars64.bat（需要 VS 2022 Build Tools 的 C++ 组件）。'}
cmd /c "call `"$vcvars`" >nul 2>&1 & set" | ForEach-Object { if($_ -match '^([A-Za-z_][A-Za-z0-9_]*)=(.*)$'){ Set-Item -Path "env:$($Matches[1])" -Value $Matches[2] } }
if(-not (Get-Command cl.exe -ErrorAction SilentlyContinue)){throw '加载 MSVC 环境后仍找不到 cl.exe。'}
if(-not (Get-Command link.exe -ErrorAction SilentlyContinue)){throw '加载 MSVC 环境后仍找不到 link.exe。'}
Set-Location $RepoRoot
$rustc="$env:CARGO_HOME/bin/rustc.exe"
$cargo="$env:CARGO_HOME/bin/cargo.exe"
if(!(Test-Path $rustc) -or !(Test-Path $cargo)){throw 'Rust安装未完成。'}
$version=& $rustc --version --verbose 2>&1
if($LASTEXITCODE -ne 0){throw "Rust工具链尚不可用：$version"}
if(($version -notcontains 'release: 1.99.1') -or ($version -notcontains 'host: x86_64-pc-windows-msvc')){
    throw "工具链与固定版本不一致，停止构建：$version"
}
& $cargo --version
if($LASTEXITCODE -ne 0){throw 'Cargo不可用'}
# licensing 互操作测试要真实 Python 3.12：沿用外部已设的 SFX_PYTHON312，否则用 py 启动器/标准安装位置探测。
if(-not $env:SFX_PYTHON312){
    $pythonCandidates=@()
    $launcher=Get-Command py.exe -ErrorAction SilentlyContinue
    if($launcher){
        $resolved=& $launcher.Source -3.12 -c "import sys;print(sys.executable)" 2>$null
        if($LASTEXITCODE -eq 0 -and $resolved){$pythonCandidates+=$resolved}
    }
    $pythonCandidates+=@(
        (Join-Path $env:LOCALAPPDATA 'Programs/Python/Python312/python.exe'),
        (Join-Path $env:ProgramFiles 'Python312/python.exe')
    )
    foreach($candidate in $pythonCandidates){if($candidate -and (Test-Path $candidate)){$env:SFX_PYTHON312=$candidate;break}}
}
if($env:SFX_PYTHON312){Write-Host "Python 3.12: $env:SFX_PYTHON312"}else{Write-Warning '未探测到 Python 3.12，licensing 两项互操作测试会失败；可用 SFX_PYTHON312 指定 python.exe。'}
if($Action -eq 'check'){
    npm run build
    if($LASTEXITCODE -ne 0){throw 'Frontend build failed'}
    & $cargo check --manifest-path src-tauri/Cargo.toml
}elseif($Action -eq 'test'){
    & $cargo test --manifest-path src-tauri/Cargo.toml
}elseif($Action -eq 'build'){
    # 人类已授权：只结束核对为本工程EXE的进程，其他应用不在范围内。
    $workbenchExe=[IO.Path]::GetFullPath((Join-Path $RepoRoot 'src-tauri/target/debug/sfx-tools.exe'))
    Get-Process sfx-tools -ErrorAction SilentlyContinue | Where-Object {[string]::Equals($_.Path,$workbenchExe,[StringComparison]::OrdinalIgnoreCase)} | Stop-Process -Force -ErrorAction Stop
    $runtimeFfmpeg=Get-Command ffmpeg -ErrorAction SilentlyContinue
    if($runtimeFfmpeg){$env:SW_FFMPEG_PATH=$runtimeFfmpeg.Source}
    npm run tauri -- build --debug --no-bundle
}else{
    npm run tauri -- dev
}
if($LASTEXITCODE -ne 0){throw "Validation failed: $LASTEXITCODE"}
