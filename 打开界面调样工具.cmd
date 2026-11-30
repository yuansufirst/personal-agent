@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Relay Studio - 界面调样工具
echo 正在打开 Relay Studio...
echo 浏览器地址：http://127.0.0.1:3100/ui-studio.html
echo 使用结束后，关闭这个窗口即可停止服务。
echo.
where node.exe >nul 2>&1
if errorlevel 1 goto missing_node
where npm.cmd >nul 2>&1
if errorlevel 1 goto missing_npm
if not exist "node_modules\vite\bin\vite.js" goto missing_dependencies
call npm.cmd run studio
set "STUDIO_EXIT_CODE=%ERRORLEVEL%"
echo.
echo Relay Studio 已停止。如未成功打开，请查看上面的错误信息。
pause
exit /b %STUDIO_EXIT_CODE%

:missing_node
echo 未找到 Node.js。请安装 Node.js，或安装后重新打开此窗口。
goto startup_failed

:missing_npm
echo 未找到 npm。请检查 Node.js 安装后重新打开此窗口。
goto startup_failed

:missing_dependencies
echo 缺少项目依赖，请先在此目录执行 npm install。
goto startup_failed

:startup_failed
echo.
pause
exit /b 1
