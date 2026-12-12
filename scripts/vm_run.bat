@echo off
rem ===================================================================
rem  vm_run.bat - boot the mkqnximage QEMU image with QEMU for Windows
rem
rem  Uses QEMU user-mode networking and forwards host TCP 2222 to the
rem  guest's sshd (22), so everything works as  ssh -p 2222 root@localhost
rem  without bridges, TAP adapters or admin rights.
rem
rem  Usage:  scripts\vm_run.bat  [VM folder, default E:\qnx-vm]
rem  Quit :  Ctrl+A then X in this window (or close it)
rem
rem  Env overrides: QEMU, QEMU_CPU (default max), QEMU_SMP (2), QEMU_MEM (2G),
rem                 QEMU_ACCEL (default: try WHPX, fall back to TCG)
rem ===================================================================
setlocal
set "VMDIR=%~1"
if "%VMDIR%"=="" set "VMDIR=E:\qnx-vm"

if "%QEMU%"=="" (
    where qemu-system-x86_64 >NUL 2>&1 && set "QEMU=qemu-system-x86_64"
)
if "%QEMU%"=="" if exist "C:\Program Files\qemu\qemu-system-x86_64.exe" set "QEMU=C:\Program Files\qemu\qemu-system-x86_64.exe"
if "%QEMU%"=="" (
    echo [!] QEMU not found. Install it from https://qemu.weilnetz.de/w64/ (or run: winget search qemu)
    exit /b 1
)

if "%QEMU_CPU%"==""   set "QEMU_CPU=max"
if "%QEMU_SMP%"==""   set "QEMU_SMP=2"
if "%QEMU_MEM%"==""   set "QEMU_MEM=2G"
if "%QEMU_ACCEL%"=="" set "QEMU_ACCEL=-accel whpx,kernel-irqchip=off -accel tcg"

pushd "%VMDIR%\output" 2>NUL || (
    echo [!] %VMDIR%\output not found - run scripts\vm_build.bat first
    exit /b 1
)

set "DISK="
if exist disk-qemu.vmdk set "DISK=file=disk-qemu.vmdk,if=ide,id=drv0"
if "%DISK%"=="" if exist disk-qemu set "DISK=file=disk-qemu,format=raw,if=ide,id=drv0"
if "%DISK%"=="" (
    echo [!] No disk-qemu image in %CD%. Contents:
    dir /b
    popd
    exit /b 1
)
if not exist ifs.bin (
    echo [!] ifs.bin not found in %CD%. Contents:
    dir /b
    popd
    exit /b 1
)

echo [*] Booting QNX 8.0 x86_64 (%QEMU_SMP% vCPU, %QEMU_MEM%) - SSH: ssh -p 2222 root@localhost
"%QEMU%" %QEMU_ACCEL% -cpu %QEMU_CPU% -smp %QEMU_SMP% -m %QEMU_MEM% ^
    -kernel ifs.bin ^
    -drive %DISK% ^
    -netdev user,id=net0,hostfwd=tcp:127.0.0.1:2222-:22 ^
    -device virtio-net-pci,netdev=net0 ^
    -object rng-builtin,id=rng0 -device virtio-rng-pci,rng=rng0 ^
    -nographic -serial mon:stdio

popd
endlocal
