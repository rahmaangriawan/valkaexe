import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const outDir = resolve(process.env.PALKA_OUT_DIR || join(root, "dist", "win-x64"));
mkdirSync(outDir, { recursive: true });

const daemonOut = join(outDir, "palka-daemon.exe");
// Build on local OS temp first so cross-filesystem mounts (e.g. macFUSE NTFS) stay fast.
const stageDir = mkdtempSync(join(tmpdir(), "palka-win-build-"));
const stagedExe = join(stageDir, "palka-daemon.exe");

console.log(`Building palka-daemon.exe → ${daemonOut}`);

try {
  const build = Bun.spawnSync(
    [
      "bun",
      "build",
      "--compile",
      "--minify",
      "--target=bun-windows-x64",
      "--external",
      "cpu-features",
      "--outfile",
      stagedExe,
      join(root, "src", "main.ts"),
    ],
    { cwd: root, stdout: "inherit", stderr: "inherit" },
  );

  if (build.exitCode !== 0) {
    console.error("Failed to build palka-daemon.exe");
    process.exit(build.exitCode ?? 1);
  }

  copyFileSync(stagedExe, daemonOut);
} finally {
  rmSync(stageDir, { recursive: true, force: true });
}

const cmdShim = join(outDir, "palka.cmd");
writeFileSync(cmdShim, '@echo off\r\n"%~dp0palka-daemon.exe" %*\r\n', "ascii");

const sha = createHash("sha256").update(readFileSync(daemonOut)).digest("hex");
console.log(`✓ palka-daemon.exe (${sha.slice(0, 16)}…)`);

if (Bun.which("dotnet")) {
  console.log("Publishing Palka.Tray (Palka.exe)…");
  const pub = Bun.spawnSync(
    [
      "dotnet",
      "publish",
      join(root, "shell", "windows", "Palka.Tray", "Palka.Tray.csproj"),
      "-c",
      "Release",
      "-r",
      "win-x64",
      "--no-self-contained",
      "-p:PublishSingleFile=true",
      "-o",
      outDir,
    ],
    { cwd: root, stdout: "inherit", stderr: "inherit" },
  );
  if (pub.exitCode !== 0) {
    console.error("dotnet publish failed");
    process.exit(pub.exitCode ?? 1);
  }
  console.log(`✓ Palka.exe published to ${outDir}`);
} else {
  console.log("Note: dotnet SDK not installed on this host; run scripts/build-win.ps1 on Windows to build Palka.exe.");
}

if (existsSync(join(root, "scripts", "install.ps1"))) {
  writeFileSync(join(outDir, "install.ps1"), readFileSync(join(root, "scripts", "install.ps1")));
}
if (existsSync(join(root, "scripts", "uninstall.ps1"))) {
  writeFileSync(join(outDir, "uninstall.ps1"), readFileSync(join(root, "scripts", "uninstall.ps1")));
}
