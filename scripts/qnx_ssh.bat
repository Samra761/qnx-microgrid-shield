@echo off
rem  qnx_ssh.bat - open a shell (or run a command) on the QEMU target
rem  Usage:  scripts\qnx_ssh.bat                      interactive shell
rem          scripts\qnx_ssh.bat cat /dev/microgrid   one command
setlocal
if "%QNX_SSH_HOST%"=="" set "QNX_SSH_HOST=localhost"
if "%QNX_SSH_PORT%"=="" set "QNX_SSH_PORT=2222"
if not defined QNX_SSH_COMPAT set "QNX_SSH_COMPAT=-o MACs=hmac-sha2-256 -o Ciphers=aes256-ctr"
if "%QNX_SSH_KEY%"=="" if exist "%USERPROFILE%\.ssh\qnx_vm" set "QNX_SSH_KEY=%USERPROFILE%\.ssh\qnx_vm"
set "OPTS=-t -o StrictHostKeyChecking=no -o UserKnownHostsFile=NUL -o LogLevel=ERROR %QNX_SSH_COMPAT%"
if not "%QNX_SSH_KEY%"=="" set "OPTS=%OPTS% -i "%QNX_SSH_KEY%""
ssh %OPTS% -p %QNX_SSH_PORT% root@%QNX_SSH_HOST% %*
endlocal
