# Palka for Windows (Valka)

> **One door. Every app.** — Windows 10/11 (x64) port of **Palka 0.2.6** featuring a native C# WinForms + WebView2 system tray app (`Palka.exe`), local project/tunnel daemon (`palka-daemon.exe`), and CLI (`palka`).

Reconstructed from shipped macOS release artifacts (`Palka-0.2.6.tar.gz`) using [REA](https://www.npmjs.com/package/rea-agents) (`rea-agents@6.5.0`) and refactored behind a cross-platform `src/platform/` abstraction (`win32` + `darwin`). See [docs/RE-EVIDENCE.md](docs/RE-EVIDENCE.md) for reverse-engineering traceability.

---

## Install on Windows 10 / 11

**No administrator rights, no Bun, and no .NET SDK required.**  
The Windows release package is self-contained (`.NET 8` runtime bundled into `Palka.exe` + compiled `palka-daemon.exe`), verifies its own SHA-256 checksum, installs per-user into `%LOCALAPPDATA%\Programs\Palka`, adds `palka` to User `PATH`, creates a **Start Menu** shortcut, registers login startup, and launches the tray app.

> **Requirement:** Windows 10 or Windows 11 (x64) with [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/) (pre-installed on Windows 11 and updated Windows 10 systems).

### 1. Windows PowerShell (Recommended)

Open **Terminal / PowerShell** and run:

```powershell
irm https://github.com/rahmaangriawan/valkaexe/releases/latest/download/get.ps1 | iex
```

### 2. Git Bash / MSYS2 / WSL on Windows

```sh
curl -fsSL https://github.com/rahmaangriawan/valkaexe/releases/latest/download/install.sh | sh
```

### 3. Command Prompt (`cmd.exe`)

```cmd
powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://github.com/rahmaangriawan/valkaexe/releases/latest/download/get.ps1 | iex"
```

### 4. Manual ZIP Install

1. Download `Palka-windows-x64.zip` from the [latest GitHub Release](https://github.com/rahmaangriawan/valkaexe/releases/latest).
2. Extract the archive and run:
   ```powershell
   .\install.ps1
   ```

<details>
<summary>Optional: Custom domain / short URL redirect</summary>

If you want a vanity URL such as `https://palka.example.com/install.sh` or `https://palka.example.com/install.ps1`, configure a Cloudflare Worker or static redirect pointing to:

- `https://github.com/rahmaangriawan/valkaexe/releases/latest/download/install.sh`
- `https://github.com/rahmaangriawan/valkaexe/releases/latest/download/get.ps1`

</details>

---

## Uninstall on Windows

Keep app configuration/data (`--keep-data` is the default):

```powershell
palka uninstall --keep-data
```

Or remove everything including `%APPDATA%\Palka`:

```powershell
palka uninstall --yes --purge
```

---

## CLI Quick Reference

Open a new terminal after installing so the updated User `PATH` takes effect:

```text
palka list                         List registered apps and status
palka add [folder]                 Register a project folder (default: current folder)
palka scan <folder> --import       Discover and import projects under a folder
palka start|stop|restart <app>     Start, stop, or restart an app
palka logs <app>                   Stream logs
palka open <app>                   Open app in your browser
palka share <app> [--qr]           Create an online preview via Cloudflare Tunnel
palka unshare <app>                Stop the online preview
palka deploy <app> --yes           Build and upload a configured deploy target
palka ui                           Open the web dashboard
```

---

## Architecture

- **`src/platform/`** — OS abstraction layer (`PlatformAdapter`):
  - `darwin.ts`: macOS implementation (`lsof`, `ps`, `launchctl`, `osascript`, `security`, `tar`, `open`).
  - `win32.ts`: Windows 10/11 implementation:
    - Port & owner detection via `netstat -ano -p TCP` + `tasklist` (with `Get-NetTCPConnection` fallback) + process-tree mapping via `Win32_Process`.
    - Process spawning via `cmd.exe /d /s /c` + Win32 Job Object (`kernel32.dll` via `bun:ffi`, `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) and `taskkill /PID ... /T /F`.
    - CPU & RAM sampling via `Win32_Process` (`KernelModeTime` + `UserModeTime` deltas and `WorkingSetSize`) across descendant processes.
    - User/System `PATH` discovery from Windows Registry (`HKLM` + `HKCU`) with `%VAR%` expansion.
    - Secrets via `Bun.secrets` (Windows Credential Manager) with Windows DPAPI (`ProtectedData`, `CurrentUser`) fallback.
    - Per-user autostart via `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`.
    - Native folder picker (`FolderBrowserDialog`), Explorer, Windows Terminal (`wt.exe` / `cmd.exe`), editors (`code`, `cursor`, `zed`, `windsurf`), `cloudflared-windows-amd64.exe` download + SHA-256 verification, self-update staging helper (`apply-*.ps1`), and Windows uninstall.
- **`shell/windows/Palka.Tray/`** — C# `.NET 8` (`net8.0-windows`) WinForms + **WebView2** tray application (`Palka.exe`):
  - Single-instance mutex and window focus activation.
  - Managed `palka-daemon.exe` launcher with KeepAlive watchdog.
  - Dynamic tray icon (door open/closed) + bilingual (`en` / `id`) tray menu.
  - Embedded dark WebView2 dashboard with offline fallback HTML and auto-reload.
- **`scripts/`** — Cross-compile (`build-win.ts`), Windows self-contained builder (`build-win.ps1`), live Windows smoke test (`smoke-win.ps1`), local installer/uninstaller (`install.ps1`, `uninstall.ps1`), and zero-config GitHub Release installers (`install-from-github.ps1`, `install.sh`).
- **`.github/workflows/build-windows.yml`** — Builds and tests on `windows-latest`, runs `smoke-win.ps1`, packages `Palka-windows-x64.zip` + `.sha256`, stamps `rahmaangriawan/valkaexe` into `get.ps1` / `install.sh`, and publishes the GitHub Release.

---

## Development & Building from Source

```bash
bun install --ignore-scripts
bun run typecheck
bun test
```

### Cross-compile `palka-daemon.exe` from macOS / Linux

```bash
bun run build:win
# Outputs dist/win-x64/palka-daemon.exe + palka.cmd + install.ps1
```

### Full Windows Build (`palka-daemon.exe` + `Palka.exe` + ZIP) on Windows 10 / 11

Requires [Bun](https://bun.sh) and [.NET 8 SDK](https://dotnet.microsoft.com/download/dotnet/8.0):

```powershell
.\scripts\build-win.ps1 -SelfContained
```
