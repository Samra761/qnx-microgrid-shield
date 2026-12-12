@echo off
rem ===================================================================
rem  vm_build.bat - generate the QNX SDP 8.0 x86_64 QEMU target image
rem  Usage (cmd.exe):  scripts\vm_build.bat  [VM folder, default E:\qnx-vm]
rem ===================================================================
setlocal
if "%QNX_HOST%"=="" call E:\qnx800\qnxsdp-env.bat
if "%QNX_HOST%"=="" (
    echo [!] QNX environment not set. Check E:\qnx800\qnxsdp-env.bat
    exit /b 1
)

set "VMDIR=%~1"
if "%VMDIR%"=="" set "VMDIR=E:\qnx-vm"
set "KEY=%USERPROFILE%\.ssh\qnx_vm"

where mkqnximage >NUL 2>&1 || (
    echo [!] mkqnximage not found on PATH. Install "QNX Image Builder" ^(com.qnx.qnx800.host.mkqnximage^) in QNX Software Center.
    exit /b 1
)

if not exist "%USERPROFILE%\.ssh" mkdir "%USERPROFILE%\.ssh"
if not exist "%KEY%" (
    echo [*] Creating passwordless SSH key %KEY%
    ssh-keygen -t ed25519 -N "" -C qnx-microgrid-shield -f "%KEY%" || exit /b 1
)

if not exist "%VMDIR%" mkdir "%VMDIR%"
pushd "%VMDIR%"

echo [*] Building QNX 8.0 QEMU x86_64 image in %VMDIR% ...
call mkqnximage --type=qemu --arch=x86_64 --hostname=microgrid --ssh-ident="%KEY%.pub" --build
if errorlevel 1 (
    echo [!] mkqnximage failed. Try: mkqnximage --help=ssh-ident   and   mkqnximage --clean
    popd
    exit /b 1
)

echo.
echo [*] Generated files:
dir /b output
echo.
echo [OK] Next: scripts\vm_run.bat
popd
endlocal
