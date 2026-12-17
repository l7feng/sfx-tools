@echo off
setlocal EnableExtensions
set "CARGO_HOME=D:\Ai-Files\Tools\BuildEnv\sfx-tools-rust\cargo"
set "RUSTUP_HOME=D:\Ai-Files\Tools\BuildEnv\sfx-tools-rust\rustup"
set "PATH=%CARGO_HOME%\bin;%PATH%"

rem Locate vcvars64.bat: vswhere first, then the known portable/registered paths.
set "VCVARS="
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%VSWHERE%" goto :try_candidates
set "VSWHERE_TMP=%TEMP%\sfx-tools-vswhere.txt"
if exist "%VSWHERE_TMP%" del /q "%VSWHERE_TMP%" >nul 2>&1
"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath > "%VSWHERE_TMP%" 2>nul
set "VSINSTALL="
if exist "%VSWHERE_TMP%" set /p VSINSTALL=<"%VSWHERE_TMP%"
if exist "%VSWHERE_TMP%" del /q "%VSWHERE_TMP%" >nul 2>&1
if not defined VSINSTALL goto :try_candidates
call :use_candidate "%VSINSTALL%\VC\Auxiliary\Build\vcvars64.bat"
if defined VCVARS goto :got_vcvars

:try_candidates
call :use_candidate "D:\Ai-Files\Tools\BuildEnv\vs2022-cpp\VC\Auxiliary\Build\vcvars64.bat"
if defined VCVARS goto :got_vcvars
call :use_candidate "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat"
if defined VCVARS goto :got_vcvars
echo [start-dev] ERROR: vcvars64.bat not found. Looked via vswhere and these paths:
echo   D:\Ai-Files\Tools\BuildEnv\vs2022-cpp\VC\Auxiliary\Build\vcvars64.bat
echo   C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat
goto :fail

:use_candidate
if defined VCVARS goto :eof
if not exist "%~1" goto :eof
set "VCVARS=%~1"
goto :eof

:got_vcvars
call "%VCVARS%" >nul
if errorlevel 1 goto :vcvars_failed
where cl.exe >nul 2>&1
if errorlevel 1 goto :no_cl
where link.exe >nul 2>&1
if errorlevel 1 goto :no_link
where rustc.exe >nul 2>&1
if errorlevel 1 goto :no_rustc

cd /d "%~dp0.."
if /i "%~1"=="--check" goto :env_check

title SFX Tools - dev (source)
call npm run tauri dev
if errorlevel 1 goto :dev_failed
exit /b 0

:dev_failed
echo [start-dev] dev exited with an error. Review the messages above.
pause
exit /b 1

:env_check
echo [start-dev] MSVC: %VCVARS%
where cl.exe
where link.exe
rustc --version
cargo -V
exit /b 0

:vcvars_failed
echo [start-dev] ERROR: failed to load MSVC environment from %VCVARS%
goto :fail

:no_cl
echo [start-dev] ERROR: cl.exe is not available after loading MSVC environment.
goto :fail

:no_link
echo [start-dev] ERROR: link.exe is not available after loading MSVC environment.
goto :fail

:no_rustc
echo [start-dev] ERROR: rustc.exe not found under %CARGO_HOME%\bin.
goto :fail

:fail
if /i not "%~1"=="--check" pause
exit /b 1
