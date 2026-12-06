# Palka (Windows Port)

Windows port of **Palka 0.2.6** ("One door. Every app.") reconstructed from shipped release artifacts (`Palka-0.2.6.tar.gz`) with REA (`rea-agents@6.5.0`) and refactored behind a cross-platform `src/platform/` abstraction.

## Architecture

- **`src/platform/`** — OS abstraction layer (`PlatformAdapter`):
  - `darwin.ts`: macOS implementation (`lsof`, `ps`, `launchctl`, `osascript`, `security`, `tar`, `open`).
  - `win32.ts`: Windows 10/11 implementation:
    - Port owner & listening port inspection via `netstat -ano -p TCP` + `tasklist` (with `Get-NetTCPConnection` fallback) + process-tree port mapping via `Win32_Process`.
    - Process spawning via `cmd.exe /d /s /c` + Win32 Job Object (`kernel32.dll` via `bun:ffi`, `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) and `taskkill /PID ... /T /F`.
    - CPU & RAM sampling via `Win32_Process` (`KernelModeTime` + `UserModeTime` deltas and `WorkingSetSize`) across each app's descendant tree.
    - User PATH discovery from Windows Registry (`HKLM` + `HKCU`) with `%VAR%` expansion.
    - Secrets via `Bun.secrets` (Windows Credential Manager) with Windows DPAPI (`ProtectedData`, `CurrentUser`) fallback.
    - Autostart via `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` (hidden tray launch or hidden `wscript.exe` wrapper for CLI-only installs).
    - Native folder picker (`FolderBrowserDialog`), Explorer, Windows Terminal (`wt.exe` / `cmd.exe`), editors (`code`, `cursor`, `zed`, `windsurf`), `cloudflared-windows-amd64.exe` download + SHA-256 verification, self-update staging helper (`apply-*.ps1`), and Windows uninstall.
- **`shell/windows/Palka.Tray/`** — C# `.NET 8` (`net8.0-windows`) WinForms + **WebView2** system tray shell (`Palka.exe`):
  - Single-instance mutex + window focus activation.
  - Managed `palka-daemon.exe` launcher with KeepAlive watchdog.
  - Dynamic tray icon (door open/closed) + bilingual (`en` / `id`) context menu for app control, bulk actions, share URL copy, CLI shim installer, and daemon start/stop.
  - Embedded dark WebView2 dashboard with offline fallback HTML page and auto-reload.
- **`scripts/`** — Cross-compile, Windows build, per-user installer (`install.ps1`, no admin required), and uninstaller (`uninstall.ps1`).

## Quick Start (Development & Testing)

```bash
bun install --ignore-scripts
bun run typecheck
bun test
```

## Building for Windows (x64)

### Cross-compile `palka-daemon.exe` from macOS/Linux
```bash
bun run build:win
# Outputs: dist/win-x64/palka-daemon.exe + palka.cmd + install.ps1
```

### Full Windows Build (`palka-daemon.exe` + `Palka.exe` + zip) on Windows 10/11
Requires [Bun](https://bun.sh) and [.NET 8 SDK](https://dotnet.microsoft.com/download/dotnet/8.0) + [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/) (preinstalled on Windows 11):

```powershell
.\scripts\build-win.ps1
```

### One-line Terminal Install on Windows (Recommended for testers — no Bun / .NET SDK needed)
Push this repo to GitHub and `.github/workflows/build-windows.yml` will automatically build and publish a GitHub Release with pre-configured one-line installers (`get.ps1` and `install.sh` baked with your repository slug — no extra env vars required):

**Windows PowerShell (standard Windows 10/11 Terminal):**
```powershell
irm https://github.com/<OWNER>/<REPO>/releases/latest/download/get.ps1 | iex
```

**Git Bash / MSYS2 / WSL on Windows:**
```sh
curl -fsSL https://github.com/<OWNER>/<REPO>/releases/latest/download/install.sh | sh
```

**Windows Command Prompt (`cmd.exe`):**
```cmd
powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://github.com/<OWNER>/<REPO>/releases/latest/download/get.ps1 | iex"
```

> Want an even shorter vanity URL like `https://palka.example.com/install.sh`? Point a Cloudflare Worker / GitHub Pages custom domain redirect to those `/releases/latest/download/get.ps1` and `/releases/latest/download/install.sh` URLs.

### Per-user Install from Local Zip / Build (No Admin)
```powershell
.\scripts\install.ps1
```
Installs into `%LOCALAPPDATA%\Programs\Palka`, adds it to User `PATH`, creates a Start Menu shortcut, and registers login startup.
