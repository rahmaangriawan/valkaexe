/**
 * Server message catalog. Server code throws `LamError("code", params)`; the UI shows the
 * text for the viewer's locale. English is the source; add a locale by adding its key.
 */
import { LamError, registerCatalog, type Catalog, type Msg, type Params } from "./i18n";

export const messages = {
  /* request guard */
  "http.host": { en: "Host not allowed", id: "Host tidak diizinkan" },
  "http.origin": { en: "Origin not allowed", id: "Origin tidak diizinkan" },
  "http.contentType": { en: "Content-Type must be application/json", id: "Content-Type harus application/json" },
  "http.body": { en: "Invalid JSON body", id: "Body JSON tidak valid" },
  "http.unknownAction": { en: "Unknown action", id: "Aksi tidak dikenal" },
  "update.cannot": { en: "Cannot update: {error}", id: "Tidak bisa update: {error}" },

  /* apps */
  "app.notFound": { en: "App not found", id: "App tidak ditemukan" },
  "app.registered": { en: "This folder is already registered", id: "Folder ini sudah terdaftar" },
  "app.bulkAction": { en: "Action must be start or stop", id: "Aksi harus start atau stop" },
  "app.shareNotRunning": { en: "Start the app before sharing it", id: "Jalankan app dulu sebelum membagikannya" },
  "app.noEditor": { en: "No editor found ({list})", id: "Tidak menemukan editor ({list})" },
  "app.noScript": { en: "This app has no script to run", id: "App ini belum punya script untuk dijalankan" },
  "app.scriptMissing": { en: 'Script "{script}" is not in package.json', id: 'Script "{script}" tidak ada di package.json' },
  "app.portBusy": {
    en: "Port {port} is in use by {owner} outside the manager. Stop that process or change this app's port.",
    id: "Port {port} sedang dipakai oleh {owner} di luar manager. Hentikan proses itu atau ganti port app ini.",
  },
  "app.otherProcess": { en: "another process", id: "proses lain" },
  "app.dockerOwner": { en: "Docker container “{name}”", id: "container Docker “{name}”" },
  "app.crashPortBusy": {
    en: "Port {port} is already used by {owner}. This project opens port {port} on its own instead of the port Palka gave it ({assigned}), so they collide. Stop {owner}, or change the project to use $PORT (or set a Command with {ph}).",
    id: "Port {port} sudah dipakai oleh {owner}. Project ini membuka port {port} sendiri, bukan port dari Palka ({assigned}), jadi bentrok. Hentikan {owner}, atau ubah project agar memakai $PORT (atau isi Command dengan {ph}).",
  },
  "app.crashPortBusyUnknown": {
    en: "The app stopped because a port it opens is already in use. The project picks that port itself instead of the port Palka gave it ({assigned}). Check the project's port settings, or set a Command with {ph}.",
    id: "App berhenti karena port yang dibukanya sudah dipakai. Project ini memilih port itu sendiri, bukan port dari Palka ({assigned}). Cek pengaturan port di project, atau isi Command dengan {ph}.",
  },
  "app.wrongPort": {
    en: "The app is up, but it listens on {ports}, not on the port Palka gave it ({assigned}), so Palka's links can't reach it. Make the project use $PORT, or set a Command with {ph}.",
    id: "App sudah jalan, tapi mendengarkan di {ports}, bukan di port dari Palka ({assigned}), jadi link Palka tidak bisa menjangkaunya. Ubah project agar memakai $PORT, atau isi Command dengan {ph}.",
  },
  "detect.folderMissing": { en: "Folder not found: {dir}", id: "Folder tidak ditemukan: {dir}" },
  "detect.nothing": {
    en: "This folder has no package.json with scripts and no .html files",
    id: "Folder ini tidak punya package.json dengan scripts maupun file .html",
  },
  "file.read": { en: "Can't read {file}: {error}", id: "Tidak bisa membaca {file}: {error}" },
  "folder.prompt": { en: "Choose the app folder", id: "Pilih folder app" },

  /* ports */
  "port.none": { en: "No free port in range {min}–{max}", id: "Tidak ada port kosong di rentang {min}–{max}" },
  "port.invalid": { en: "Port must be a whole number between 1024 and 65535", id: "Port harus bilangan bulat antara 1024 dan 65535" },
  "port.taken": { en: 'Port {port} is already used by "{name}"', id: 'Port {port} sudah dipakai oleh "{name}"' },

  /* servers */
  "server.notFound": { en: "Server not found", id: "Server tidak ditemukan" },
  "server.inUse": { en: "Server is still used by {names}", id: "Server masih dipakai oleh {names}" },
  "server.host": { en: "Invalid host", id: "Host tidak valid" },
  "server.user": { en: "Username is required", id: "Username wajib diisi" },
  "server.port": { en: "Invalid port", id: "Port tidak valid" },
  "server.passwordRequired": { en: "Password is required", id: "Kata sandi wajib diisi" },
  "server.folderName": { en: "Invalid folder name", id: "Nama folder tidak valid" },
  "keychain.save": {
    en: process.platform === "win32" ? "Can't save the password to Credential Manager" : "Can't save the password to Keychain",
    id: process.platform === "win32" ? "Tidak bisa menyimpan kata sandi ke Credential Manager" : "Tidak bisa menyimpan kata sandi ke Keychain",
  },

  /* remote connections */
  "remote.fingerprint": {
    en: "The server's fingerprint changed (saved {expected}, now {actual}). The server may have moved, or the connection may be intercepted. Check with your host before continuing.",
    id: "Sidik jari server berubah (tersimpan {expected}, sekarang {actual}). Bisa jadi server dipindah, bisa jadi koneksi disadap. Periksa ke hosting sebelum lanjut.",
  },
  "remote.keyRead": { en: "Can't read SSH key {path}", id: "Tidak bisa membaca SSH key {path}" },
  "remote.noKey": { en: "No SSH key: set a key path or run ssh-agent", id: "Tidak ada SSH key: isi path key atau jalankan ssh-agent" },
  "remote.noPassword": { en: "No password saved for this server", id: "Kata sandi belum tersimpan untuk server ini" },
  "remote.hostNotFound": { en: "Host not found. Check the server address.", id: "Host tidak ditemukan. Periksa alamat server." },
  "remote.refused": { en: "Connection refused. Check the port and protocol.", id: "Koneksi ditolak. Periksa port dan protokol." },
  "remote.timeout": { en: "The server didn't answer (timeout).", id: "Server tidak menjawab (timeout)." },
  "remote.auth": { en: "The server rejected the username or password.", id: "Username atau kata sandi ditolak server." },
  "remote.cert": {
    en: "The server's TLS certificate isn't valid. Tick “Trust this server's certificate” if your host really uses a self-signed one.",
    id: "Sertifikat TLS server tidak valid. Centang “Percayai sertifikat server ini” bila hosting memang memakai sertifikat bawaan.",
  },
  "remote.noFtps": {
    en: "The server doesn't support FTPS. Try SFTP, or plain FTP if there's no other option.",
    id: "Server tidak mendukung FTPS. Coba SFTP, atau FTP biasa bila memang tidak ada pilihan.",
  },

  /* tunnels */
  "tunnel.noBin": {
    en:
      process.platform === "win32"
        ? "cloudflared isn't installed. Download it from Online preview, or install it with winget."
        : "cloudflared isn't installed. Download it from Online preview, or run: brew install cloudflared",
    id:
      process.platform === "win32"
        ? "cloudflared belum terpasang. Unduh dari Online preview, atau pasang lewat winget."
        : "cloudflared belum terpasang. Unduh dari Online preview, atau jalankan: brew install cloudflared",
  },
  "cloudflared.release": { en: "Can't read the latest cloudflared release from GitHub ({status})", id: "Tidak bisa membaca rilis cloudflared terbaru dari GitHub ({status})" },
  "cloudflared.noAsset": { en: "Release {version} has no {name}", id: "Rilis {version} tidak punya {name}" },
  "cloudflared.noChecksum": { en: "GitHub lists no sha256 for {name}, so it was not downloaded", id: "GitHub tidak mencantumkan sha256 untuk {name}, jadi tidak diunduh" },
  "cloudflared.tooBig": { en: "The cloudflared download is unexpectedly large", id: "Unduhan cloudflared besarnya tidak wajar" },
  "cloudflared.download": { en: "Downloading cloudflared failed ({status})", id: "Gagal mengunduh cloudflared ({status})" },
  "cloudflared.checksum": { en: "The downloaded cloudflared does not match its sha256; it was discarded", id: "cloudflared yang diunduh tidak cocok dengan sha256-nya; file dibuang" },
  "cloudflared.unpack": { en: "Can't unpack cloudflared: {error}", id: "Tidak bisa membuka cloudflared: {error}" },
  "tunnel.domain": { en: "Invalid domain. Example: yourdomain.com", id: "Domain tidak valid. Contoh: domainmu.com" },
  "tunnel.subdomain": {
    en: "Invalid subdomain. Use lowercase letters, digits and dashes, e.g. my-app",
    id: "Subdomain tidak valid. Pakai huruf kecil, angka, dan tanda minus, mis. app-saya",
  },
  "tunnel.subdomainTaken": { en: 'Subdomain "{subdomain}" is already used by "{name}"', id: 'Subdomain "{subdomain}" sudah dipakai oleh "{name}"' },
  "dns.noToken": {
    en: "This Cloudflare login has no API token for DNS. Disconnect and connect Cloudflare again, or delete the record on the Cloudflare dashboard.",
    id: "Login Cloudflare ini tidak punya token API untuk DNS. Putuskan lalu hubungkan Cloudflare lagi, atau hapus record-nya di dashboard Cloudflare.",
  },
  "dns.host": { en: 'Invalid hostname "{host}"', id: 'Hostname "{host}" tidak valid' },
  "dns.api": { en: "Cloudflare DNS: {error}", id: "DNS Cloudflare: {error}" },
  "dns.oldRecord": {
    en: "Moved to the new subdomain, but the old DNS record {host} couldn't be deleted: {error}",
    id: "Sudah pindah ke subdomain baru, tetapi record DNS lama {host} gagal dihapus: {error}",
  },
  "tunnel.connected": { en: "Cloudflare is already connected", id: "Cloudflare sudah terhubung" },
  "tunnel.stopped": { en: "cloudflared stopped: {output}", id: "cloudflared berhenti: {output}" },
  "tunnel.dns": { en: "Couldn't create DNS for {host}: {output}", id: "Gagal membuat DNS {host}: {output}" },
  "tunnel.list": { en: "Couldn't read the tunnel list: {output}", id: "Gagal membaca daftar tunnel: {output}" },
  "tunnel.create": { en: "Couldn't create the tunnel: {output}", id: "Gagal membuat tunnel: {output}" },
  "tunnel.missing": { en: "Tunnel was created but isn't in the Cloudflare account", id: "Tunnel dibuat tetapi tidak ditemukan di akun Cloudflare" },
  "tunnel.noCreds": {
    en: 'Tunnel "{name}" exists in the Cloudflare account, but its credentials aren\'t on this computer. Delete it with "cloudflared tunnel delete {name}" and try again.',
    id: 'Tunnel "{name}" sudah ada di akun Cloudflare tetapi kredensialnya tidak ada di komputer ini. Hapus dengan "cloudflared tunnel delete {name}" lalu coba lagi.',
  },

  /* deploy: setup */
  "deploy.pickServer": { en: "Pick a server first", id: "Pilih server dulu" },
  "deploy.pickSubfolder": { en: "Pick a destination subfolder, for example public_html", id: "Pilih subfolder tujuan, misalnya public_html" },
  "deploy.siteUrl": { en: "Invalid site address", id: "Alamat situs tidak valid" },
  "deploy.targetMissing": { en: "Deploy target not found", id: "Tujuan deploy tidak ditemukan" },
  "deploy.serverGone": {
    en: "The server for this target was deleted. Pick another server in the target settings.",
    id: "Server untuk tujuan ini sudah dihapus. Pilih server lain di pengaturan tujuan.",
  },
  "deploy.busy": { en: "Another deploy for this app is running", id: "Deploy lain untuk app ini sedang berjalan" },
  "deploy.busyTarget": { en: "A deploy to this target is already running", id: "Deploy ke tujuan ini sedang berjalan" },
  "deploy.unknownAction": { en: "Unknown deploy action", id: "Aksi deploy tidak dikenal" },
  "deploy.snapshotMissing": {
    en: "This version's snapshot is no longer on this computer. Only the last 3 deploys per target are kept.",
    id: "Snapshot versi ini sudah tidak ada di komputer ini. Hanya 3 deploy terakhir per tujuan yang disimpan.",
  },

  /* deploy: build support */
  "deploy.next": {
    en: "This Next.js app runs in server mode, so it needs Node.js on the host. FTP deploys are for static sites only: add output: 'export' to next.config, or use a host that runs Node.",
    id: "Next.js ini berjalan dalam mode server, jadi butuh Node.js di hosting. Deploy via FTP hanya untuk situs statis: tambahkan output: 'export' di next.config, atau pakai hosting yang menjalankan Node.",
  },
  "deploy.remix": {
    en: "Remix always needs a Node.js server, so it can't be deployed as static files over FTP.",
    id: "Remix selalu butuh server Node.js, jadi tidak bisa dideploy sebagai berkas statis lewat FTP.",
  },
  "deploy.astro": {
    en: "This Astro app uses server mode (SSR). Set output to 'static' to deploy over FTP.",
    id: "Astro ini memakai mode server (SSR). Ubah output ke 'static' untuk deploy via FTP.",
  },
  "deploy.sveltekit": {
    en: "SvelteKit needs @sveltejs/adapter-static so the build is static files.",
    id: "SvelteKit butuh @sveltejs/adapter-static agar hasil build berupa berkas statis.",
  },
  "deploy.noBuild": {
    en: "There's no build script in package.json. Set the build script and its output folder in the target settings.",
    id: "Tidak ada script build di package.json. Atur script build dan folder hasilnya di pengaturan tujuan.",
  },
  "deploy.buildSpawn": { en: "Build couldn't start: {error}", id: "Build gagal dijalankan: {error}" },
  "deploy.buildFailed": { en: "Build failed (exit {code})", id: "Build gagal (exit {code})" },
  "deploy.buildFailedOut": { en: "Build failed (exit {code}): {output}", id: "Build gagal (exit {code}): {output}" },
  "deploy.noOutput": {
    en: "Build folder {dir}/ doesn't exist. Run the build first or check the output folder.",
    id: "Folder hasil build {dir}/ tidak ada. Jalankan build dulu atau periksa folder output.",
  },
  "deploy.emptyOutput": { en: "Folder {dir}/ is empty, nothing to deploy.", id: "Folder {dir}/ kosong, tidak ada yang bisa dideploy." },
  "deploy.rootFolder": {
    en: "Destination {dir} is the root of the hosting account. Pick a subfolder such as public_html so other files in the account aren't overwritten.",
    id: "Folder tujuan {dir} adalah akar akun hosting. Pilih subfolder seperti public_html, supaya berkas lain di akun tidak tertimpa.",
  },

  /* deploy: plan warnings */
  "warn.basePath": {
    en: "The site lives in subfolder {path}/, but the build loads files from the root ({ref}). Pages may be blank. Set base: '{path}/' in the build config and rebuild.",
    id: "Situs ada di subfolder {path}/, tapi hasil build memanggil berkas dari akar ({ref}). Halaman bisa kosong. Atur base: '{path}/' di konfigurasi build lalu build ulang.",
  },
  "warn.noIndex": {
    en: "There's no index.html at the folder root. Visitors may see a file listing or a 403 page.",
    id: "Tidak ada index.html di akar folder. Pengunjung mungkin melihat daftar berkas atau halaman 403.",
  },
  "warn.restoreDb": {
    en: "Only files are restored. Database changes on the server (migrations, new tables) stay as they are.",
    id: "Yang dikembalikan hanya file. Perubahan database di server (migrasi, tabel baru) tetap seperti sekarang.",
  },
  "warn.plainFtp": {
    en: "Plain FTP sends the password unencrypted. Use SFTP or FTPS if your host supports it.",
    id: "FTP biasa mengirim kata sandi tanpa enkripsi. Pakai SFTP atau FTPS bila hosting mendukung.",
  },

  /* deploy: secret findings */
  "finding.stripe": { en: "Stripe live key (sk_live_)", id: "Kunci Stripe live (sk_live_)" },
  "finding.aws": { en: "AWS access key (AKIA…)", id: "Access key AWS (AKIA…)" },
  "finding.pem": { en: "Private key (PEM)", id: "Private key (PEM)" },
  "finding.github": { en: "GitHub token (ghp_)", id: "Token GitHub (ghp_)" },
  "finding.slack": { en: "Slack token (xox…)", id: "Token Slack (xox…)" },
  "finding.supabase": { en: "Supabase service_role key", id: "Kunci Supabase service_role" },
  "finding.envLeak": { en: "Non-public .env value in the build", id: "Nilai .env non-publik ikut ter-build" },

  /* deploy: run */
  "deploy.planExpired": { en: "The preview expired. Open the preview again.", id: "Pratinjau sudah kedaluwarsa. Buka pratinjau lagi." },
  "deploy.planOld": {
    en: "The preview is more than 10 minutes old. Open it again to get the latest file list.",
    id: "Pratinjau sudah lebih dari 10 menit. Buka pratinjau lagi supaya daftar berkas terbaru.",
  },
  "deploy.secrets": {
    en: "The build contains secrets or blocked files. Fix them, then open the preview again.",
    id: "Hasil build berisi rahasia atau berkas terlarang. Perbaiki dulu, lalu buka pratinjau lagi.",
  },
  "deploy.ackPublic": { en: "Confirm the public variables whose names look like secrets first", id: "Konfirmasi dulu variabel publik yang namanya mirip rahasia" },
  "deploy.ackOverwrite": { en: "Confirm first that the destination folder may be overwritten", id: "Konfirmasi dulu bahwa folder tujuan boleh ditimpa" },
  "deploy.ackType": { en: "Type the folder name “{name}” to continue", id: "Ketik nama folder “{name}” untuk melanjutkan" },
  "deploy.changed": {
    en: "The build folder changed since the preview. Open the preview again.",
    id: "Isi folder build berubah sejak pratinjau. Buka pratinjau lagi.",
  },

  /* deploy: verify */
  "verify.http": { en: "The site answered HTTP {status}", id: "Situs menjawab HTTP {status}" },
  "verify.asset": { en: "The page opens, but {ref} answered {status}", id: "Halaman terbuka, tapi {ref} menjawab {status}" },
  "verify.assetFailed": { en: "The page opens, but {ref} failed to load", id: "Halaman terbuka, tapi {ref} gagal dimuat" },
  "verify.differs": {
    en: "The page opens, but its content differs from the build (host/CDN cache?)",
    id: "Halaman terbuka, tapi isinya beda dengan build (cache hosting/CDN?)",
  },
  "verify.unreachable": { en: "The site can't be reached: {error}", id: "Situs tidak bisa dibuka: {error}" },

  /* *.localhost gateway pages (HTML) */
  "gateway.unknown": { en: "Unknown app", id: "App tidak dikenal" },
  "gateway.unknownBody": { en: "No app is registered for <code>{host}</code>.", id: "Tidak ada app terdaftar untuk <code>{host}</code>." },
  "gateway.down": { en: "{name} isn't running", id: "{name} belum jalan" },
  "gateway.downBody": { en: "Start this app from the dashboard, then reload.", id: "Jalankan app ini dulu dari dashboard, lalu muat ulang." },
  "gateway.noResponse": { en: "{name} isn't responding", id: "{name} tidak merespons" },
  "gateway.noResponseBody": {
    en: "The app stopped or is restarting. Try reloading in a moment.",
    id: "App berhenti atau sedang restart. Coba muat ulang sebentar lagi.",
  },
  "gateway.open": { en: "Open Palka", id: "Buka Palka" },
  "gateway.hostBlocked": { en: "{name} refused this address", id: "{name} menolak alamat ini" },
  "gateway.hostBlockedBody": {
    en: "The app answered <code>{status}</code> because it only accepts its own address (<code>localhost:{port}</code>) and blocks other host names, including <code>{host}</code>. This check is in the project's code, not in Palka. Open the app at <code>localhost:{port}</code>, or add <code>{host}</code> to the project's allowed hosts.",
    id: "App membalas <code>{status}</code> karena hanya menerima alamatnya sendiri (<code>localhost:{port}</code>) dan memblokir nama host lain, termasuk <code>{host}</code>. Pengecekan ini ada di kode project, bukan di Palka. Buka app di <code>localhost:{port}</code>, atau tambahkan <code>{host}</code> ke daftar host yang diizinkan project.",
  },
  "gateway.hostBlockedOpen": { en: "Open localhost:{port}", id: "Buka localhost:{port}" },
  "gateway.hostBlockedLog": {
    en: "The app rejected {host} (HTTP {status}): it only allows localhost:{port}. Use http://localhost:{port}, or add {host} to the project's allowed hosts.",
    id: "App menolak {host} (HTTP {status}): hanya mengizinkan localhost:{port}. Pakai http://localhost:{port}, atau tambahkan {host} ke daftar host yang diizinkan project.",
  },

  /* static site 404 (HTML) */
  "static.notFound": { en: "Page not found", id: "Halaman tidak ditemukan" },
  "static.notFoundBody": {
    en: "There's no page at this address. Check the link, or ask the person who shared it.",
    id: "Tidak ada halaman di alamat ini. Cek lagi link-nya, atau tanya orang yang membagikannya.",
  },
  "static.home": { en: "Go to the home page", id: "Ke halaman utama" },
  "static.noIndex": {
    en: "{name} has no index.html, so its main address shows nothing.",
    id: "{name} tidak punya index.html, jadi alamat utamanya kosong.",
  },
  "static.missing": { en: "There's no file at <code>{path}</code>.", id: "Tidak ada file di <code>{path}</code>." },
  "static.pages": { en: "Pages in this site:", id: "Halaman di site ini:" },
  "static.noPages": { en: "This folder has no HTML pages yet.", id: "Folder ini belum punya halaman HTML." },
  "static.addIndex": {
    en: "Visitors on a share link only see “Page not found” here. Add an index.html if the site needs a home page.",
    id: "Pengunjung link share hanya melihat “Halaman tidak ditemukan” di sini. Tambahkan index.html kalau site butuh halaman utama.",
  },

  /* protected share: pages visitors see (HTML) and errors */
  "share.protectedBy": { en: "Protected by", id: "Dilindungi oleh" },
  "share.trouble": { en: "Having trouble?", id: "Ada kendala?" },
  "share.contact": { en: "Contact", id: "Hubungi" },
  "share.preview": { en: "Preview", id: "Preview" },
  "share.closed": { en: "This preview is closed", id: "Preview ini sudah ditutup" },
  "share.closedBody": {
    en: "The sender has turned this preview off. Ask the person who shared it for a new link.",
    id: "Pengirim sudah menutup preview ini. Minta link baru ke orang yang membagikannya.",
  },
  "share.expired": { en: "This link has ended", id: "Link ini sudah berakhir" },
  "share.expiredBody": {
    en: "The link has expired. Ask the person who shared it for a new one.",
    id: "Masa berlaku link sudah habis. Minta link baru ke orang yang membagikannya.",
  },
  "share.private": { en: "This preview is private", id: "Preview ini privat" },
  "share.privateBody": {
    en: "This page only opens with an invite link. If you should have access, ask the person who shared it for the link.",
    id: "Halaman ini hanya bisa dibuka lewat link undangan. Kalau Anda seharusnya punya akses, minta link ke orang yang membagikannya.",
  },
  "share.revoked": { en: "This link no longer works", id: "Link ini tidak berlaku lagi" },
  "share.revokedBody": {
    en: "The sender has revoked access through this link. If you still need the preview, ask for a new link.",
    id: "Pengirim sudah mencabut akses lewat link ini. Kalau Anda masih perlu melihat preview, minta link baru.",
  },
  "share.down": { en: "This preview is offline", id: "Preview sedang tidak aktif" },
  "share.downBody": {
    en: "The preview server on the sender's computer is off. Try again in a moment, or let the sender know.",
    id: "Server preview di komputer pengirim sedang mati. Coba lagi beberapa saat lagi, atau kabari pengirim.",
  },
  "share.reload": { en: "Reload", id: "Muat ulang" },
  "share.pwTitle": { en: "Enter password", id: "Masukkan password" },
  "share.pwBy": {
    en: "Shared by {name}. The sender gives you the password separately.",
    id: "Dibagikan oleh {name}. Password dikirim terpisah oleh pengirim.",
  },
  "share.pwBody": { en: "The sender gives you the password separately.", id: "Password dikirim terpisah oleh pengirim." },
  "share.pwField": { en: "Password", id: "Password" },
  "share.pwShow": { en: "Show password", id: "Tampilkan password" },
  "share.pwHide": { en: "Hide password", id: "Sembunyikan password" },
  "share.pwSubmit": { en: "Open preview", id: "Buka preview" },
  "share.pwWrong": { en: "Wrong password. Check it again, or ask the sender.", id: "Password salah. Periksa lagi, atau tanyakan ke pengirim." },
  "share.pwLocked": {
    en: "Too many wrong tries. For safety, try again in {min} min.",
    id: "Terlalu banyak percobaan salah. Demi keamanan, coba lagi dalam {min} menit.",
  },
  "share.validUntil": { en: "Link valid until {date}.", id: "Link berlaku sampai {date}." },
  "share.lang": { en: "Gate page language must be id or en", id: "Bahasa halaman gerbang harus id atau en" },
  "share.proxyDown": {
    en: "Palka's share gate is off (port {port} is in use), so this app can't be shared safely. Restart Palka.",
    id: "Gerbang share Palka mati (port {port} sedang dipakai), jadi app ini tidak bisa dibagikan dengan aman. Restart Palka.",
  },
  "share.password": { en: "Use a password of at least 4 characters", id: "Gunakan password minimal 4 karakter" },
  "share.duration": { en: "Duration must be 24h, 7d or none", id: "Durasi harus 24h, 7d, atau none" },
} satisfies Catalog;

export type MsgCode = keyof typeof messages;

registerCatalog(messages);

/** Typed constructors, so a misspelled code is a type error. */
export const E = (code: MsgCode, params?: Params) => new LamError(code, params);
export const M = (code: MsgCode, params?: Params): Msg => ({ code, params });
