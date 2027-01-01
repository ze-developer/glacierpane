@echo off
rem Builds the packager on Windows if it is missing (rebuild in any case: build.cmd --fresh).
rem This is rarely necessary: "just windows" on Linux brings the finished exe along.
rem Needs Rust (rustup) and the Microsoft C++ Build Tools.
rem Result: packager\bin\windows-x86_64\packager_<version>_windows.exe
setlocal
cd /d "%~dp0"
for /f "tokens=2 delims== " %%v in ('findstr /b "version" Cargo.toml') do if not defined VERSION set "VERSION=%%~v"
set "TARGET=%~dp0bin\windows-x86_64\packager_%VERSION%_windows.exe"
if exist "%TARGET%" if not "%~1"=="--fresh" goto done

where cargo >nul 2>nul || set "PATH=%PATH%;%USERPROFILE%\.cargo\bin"
where cargo >nul 2>nul || (
  echo Rust is missing. Install it with: winget install Rustlang.Rustup
  pause
  exit /b 1
)
rem Build folder in the project folder, as with the packager.
set "CARGO_TARGET_DIR=%~dp0..\target\windows\build"
echo Building packager %VERSION% ...
cargo build --quiet --release --manifest-path Cargo.toml || goto error
if not exist "%~dp0bin\windows-x86_64" mkdir "%~dp0bin\windows-x86_64"
copy /y "%CARGO_TARGET_DIR%\release\glacierpane-packager.exe" "%TARGET%" >nul || goto error
:done
echo %TARGET%
pause
exit /b 0
:error
echo The build failed.
pause
exit /b 1
