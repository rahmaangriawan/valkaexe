# Reverse-Engineering Evidence Ledger (Palka 0.2.6)

Target archive: `Palka-0.2.6.tar.gz` (`23,661,776` bytes, SHA-256 `506c0d57c255c449d2c6a32a3c76b68f6178567aed162fa8c6cfc7ab80ee8371`)  
Extracted bundle: `/private/var/folders/_k/dcx56_vs303c2f2f22drhfhc0000gn/T/opencode/palka-rea/x/Palka.app`  
REA CLI used: `rea-agents@6.5.0`

## 1. REA Evidence IDs

| Operation | Subject | SHA-256 | Evidence ID |
|---|---|---|---|
| `inspect_artifact` | `Palka.app` (10 entries, 9 edges) | `b1ae461724c255c46ff5bf577a089e6406c25472aeb47b34e90a52a38a76690e` | `ev_aa32281ca99949a38bfe9ab0dc18dcc8a531259e4e2c50266a84ff10eee5ca06` |
| `inspect_plist` | `Palka.app/Contents/Info.plist` | `157f63cf670a04481f9579e3e6c7e449c6d24c3c9ce70eb7085ab550bfe7c4a7` | `ev_99dd132c48445c10532ab961f5d3ab8167eff14a2fcb86e4f6c92584d9285ed0` |
| `inspect_macho` | `Contents/MacOS/Palka` (arm64) | `157f63cf670a04481f9579e3e6c7e449c6d24c3c9ce70eb7085ab550bfe7c4a7` | `ev_bf5f153d298572f73e8830673b31850a55dfde429eb269e461f1f9f3511719f3` |
| `inspect_macho` | `Contents/MacOS/palka-daemon` (arm64) | `c2d77f68dfeab14c2ea4a85cc6e1aeb4ade7a95447132f1c6b33467543890a6d` | `ev_c2fe41c5538dd972007c21ce00881d76f58ba6f3bce08a073b83a5cf895a443a` |
| `inspect_macho` | Embedded `cpufeatures-zbas87en.node` | `e235c2b0f551d54420042b83b953bad3763d2c97c92684ec7cfb57ab86cd3d25` | `ev_f044c56b7a1042c5b70a39aa1ef8f84731a4cfcf2f944ba1c3ade8f382dcdacb` |
| `demangle_swift` | 1,087 `5Palka*` symbols in `Palka` | `157f63cf670a04481f9579e3e6c7e449c6d24c3c9ce70eb7085ab550bfe7c4a7` | `ev_9c45e0448d37eb4afa366e3a7249308c592e74bde54119c2b95bd56a1fc8242f` (+ 7 sibling batch IDs) |
| `analyze_javascript_application` | Extracted `__BUN` JS/HTML/CSS/SVG tree (`1,272,355` text bytes, `346,192` AST nodes, `231` findings) | `ffd2105e5a62031f7bab65c0b4123fb05aee1096bc0049167a2369c3f615b2b8` | `ev_d698dc0fefe7668f6e85bd4114be5779992c8a433d875a2f98d716b9abbee92b` |
| `inspect_analysis_view` (summary) | Summary projection of JS Application Graph | `ffd2105e5a62031f7bab65c0b4123fb05aee1096bc0049167a2369c3f615b2b8` | `ev_78485fff2950997e5f40a196660dfaaafb6e75efa98f3dccd9c4591a30a6d292` |

## 2. Directly Observed Artifacts & Recovered Sources

### 2.1 `palka-daemon` (`__BUN/__bun` section, offset `60751872`, size `3,010,227` bytes)
Inspecting `palka-daemon` with `otool -l` and parsing the Bun standalone trailer (`---- Bun! ----`) exposed 6 embedded entries:
1. `/$bunfs/root/palka-daemon` (`630,894` bytes JS + `768,541` bytes Bun `SerializedSourceMap` with `102` source entries)
2. `/$bunfs/root/chunk-e1ckz9c5.js` (`641,013` bytes JS + `680,326` bytes Bun `SerializedSourceMap` with `14` source entries)
3. `/$bunfs/root/index-y0dtdgar.html` (`448` bytes)
4. `/$bunfs/root/chunk-c1r4n954.css` (`226,564` bytes, including 2 embedded Geist `@font-face` WOFF2 blocks + minified CSS)
5. `/$bunfs/root/cpufeatures-zbas87en.node` (`61,616` bytes Mach-O addon from `ssh2`'s optional `cpu-features` dependency)
6. `/$bunfs/root/favicon-b807r467.svg` (`255` bytes)

Decompressing the per-file Zstandard (`0x28b52ffd`) `sourcesContent` frames in both `.extra1` sourcemaps recovered all **33** original first-party TypeScript/TSX modules verbatim:
- Entrypoint & CLI: `src/main.ts`, `src/cli.ts`
- Shared: `src/shared/i18n.ts`, `src/shared/messages.ts`, `src/shared/announcement.ts`
- Server (`25` files): `access.ts`, `autostart.ts`, `cfdns.ts`, `cloudflared.ts`, `deploy.ts`, `detect.ts`, `gatepage.ts`, `gateway.ts`, `index.ts`, `migrate.ts`, `notfound.ts`, `paths.ts`, `ports.ts`, `procs.ts`, `publicfiles.ts`, `registry.ts`, `release-pubkey.ts`, `remote.ts`, `secrets.ts`, `servers.ts`, `shellenv.ts`, `stats.ts`, `tunnel.ts`, `uninstall.ts`, `updater.ts`
- Web UI (`3` TS/TSX files + HTML/CSS/SVG): `src/web/main.tsx`, `src/web/i18n.ts`, `src/web/locales/id.ts`, `index.html`, `styles.css`, `favicon.svg`

### 2.2 `Palka` (Swift AppKit + WebKit shell, `349,456` bytes)
From `inspect_macho`, `demangle_swift`, `nm`, and `strings`:
- Linked Apple frameworks: `AppKit`, `WebKit`, `Foundation`, `CoreFoundation`, `CoreGraphics`, `CFNetwork`.
- Demangled Swift types and methods: `Palka.Shell`, `Palka.DashboardWindow`, `Palka.StatusMenu`, `Palka.Daemon`, `Palka.Command`, `Palka.AppInfo`, `Palka.Usage`, `Palka.Share`, `Palka.UpdateStatus`, `Palka.UpdateManifest`, `Palka.UpdateLater`, `Palka.UpdateInstall`.
- Observed behavior & strings: `StatusMenu` polls `/api/apps` and `/api/update`, renders door-open/door-closed icon (`doorOpen`/`doorClosed`), provides per-app Start/Stop/Restart/Open/Share actions, `Install command line tool`, `Start/Stop Daemon`, and `Quit`. `DashboardWindow` hosts `WKWebView` pointing to `http://localhost:7777` (fallback offline HTML page in `en`/`id` when daemon is down, auto-reloading when online).

## 3. Limitations & Unknowns

- **No Hopper / Ghidra / IDA attached**: Native arm64 machine-code bodies of `Palka` (Swift) were not decompiled to pseudocode. Exact Swift animation timings, window dimensions, and menu pixel offsets inside `Palka` are inferred/reconstructed in `shell/windows/Palka.Tray` from demangled method signatures, strings, and daemon API contracts rather than decompiled Swift bodies.
- **No live Windows execution on this host**: This investigation and build ran on macOS arm64. Runtime behavior on Windows 10/11 x64 (`dotnet publish` for `Palka.Tray`, WebView2 rendering, `netstat`/`Get-CimInstance` sampling, Job Object cleanup, `install.ps1`, Credential Manager / DPAPI fallback) is verified statically and via cross-compilation (`bun build --compile --target=bun-windows-x64`), and must still pass the Windows-host test checklist in `README.md`.
- **REA JS Graph coverage**: `analyze_javascript_application` reported `coverage.application.status = "partial"` and `coverage.semantic.status = "partial"` (AST node ceiling hit on bundled `react-dom` / `ssh2` code); full first-party module semantics were directly read from the recovered `src/` TypeScript files.
