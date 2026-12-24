@echo off
rem Lyra Tauri dev 启动器：自带 cargo PATH 注入，不依赖启动方进程的环境快照。
rem 用法：双击、或任意终端里执行 dev.cmd（日志可选重定向到 dev.log）。
set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
cd /d "%~dp0"
npm run dev %*