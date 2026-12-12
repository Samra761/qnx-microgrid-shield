@echo off
rem ===================================================================
rem  deploy.bat - copy the three QNX binaries to the QEMU target
rem  Usage:  scripts\deploy.bat            (after "make")
rem  Env  :  QNX_SSH_HOST (localhost)  QNX_SSH_PORT (2222)  QNX_SSH_KEY
rem ===================================================================
setlocal
cd /d "%~dp0.."
if "%QNX_SSH_HOST%"=="" set "QNX_SSH_HOST=localhost"
if "%QNX_SSH_PORT%"=="" set "QNX_SSH_PORT=2222"
if not defined QNX_SSH_COMPAT set "QNX_SSH_COMPAT=-o MACs=hmac-sha2-256 -o Ciphers=aes256-ctr"
if "%QNX_SSH_KEY%"=="" if exist "%USERPROFILE%\.ssh\qnx_vm" set "QNX_SSH_KEY=%USERPROFILE%\.ssh\qnx_vm"

set "OPTS=-o StrictHostKeyChecking=no -o UserKnownHostsFile=NUL -o LogLevel=ERROR %QNX_SSH_COMPAT%"
if not "%QNX_SSH_KEY%"=="" set "OPTS=%OPTS% -i "%QNX_SSH_KEY%""

for %%B in (grid_resmgr protection_relay fault_sim) do (
    if not exist bin\%%B (
        echo [!] bin\%%B missing - run "make" first
        exit /b 1
    )
)

ssh %OPTS% -p %QNX_SSH_PORT% root@%QNX_SSH_HOST% "mkdir -p mg" || exit /b 1
scp %OPTS% -P %QNX_SSH_PORT% bin\grid_resmgr bin\protection_relay bin\fault_sim scripts\run_demo.sh root@%QNX_SSH_HOST%:mg/ || exit /b 1
ssh %OPTS% -p %QNX_SSH_PORT% root@%QNX_SSH_HOST% "chmod 755 mg/grid_resmgr mg/protection_relay mg/fault_sim mg/run_demo.sh && ls -l mg" || exit /b 1
echo [OK] Deployed to root@%QNX_SSH_HOST%:~/mg
endlocal
