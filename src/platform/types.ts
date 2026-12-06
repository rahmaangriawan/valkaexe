import type { ChildProcess } from "node:child_process";

export interface ProcUsage {
  /** Percent of one core (same semantics as POSIX ps %cpu). */
  cpu: number;
  /** Resident / working-set memory in MB. */
  mem: number;
}

export interface SpawnOptions {
  cwd: string;
  env: Record<string, string | undefined>;
  /** On POSIX, run with login shell flag (-lc) when user PATH is not cached yet. */
  useLoginShell?: boolean;
}

export interface AutostartInfo {
  enabled: boolean;
  managed: boolean;
}

export interface AutostartAdapter {
  status(homeDir: string, daemonLabel: string): Promise<AutostartInfo>;
  setEnabled(enabled: boolean, opts: { homeDir: string; daemonLabel: string; execArgs: string[]; workDir: string; passthroughEnv: Record<string, string> }): Promise<AutostartInfo>;
  installDaemon(opts: { homeDir: string; daemonLabel: string; execArgs: string[]; workDir: string; passthroughEnv: Record<string, string> }): Promise<{ ok: boolean; error?: string }>;
  uninstallDaemon(opts: { homeDir: string; daemonLabel: string }): Promise<void>;
  isInstalled(daemonLabel: string): boolean;
  isLoaded(daemonLabel: string): Promise<boolean>;
}

export interface SecretFallback {
  set(service: string, name: string, value: string): Promise<void>;
  get(service: string, name: string): Promise<string | null>;
  remove(service: string, name: string): Promise<void>;
  purgeService(service: string): number;
}

export interface DesktopActions {
  pickFolder(prompt: string): Promise<string | null>;
  openUrl(url: string): Promise<number>;
  openFolder(path: string): Promise<number>;
  openTerminal(path: string): Promise<number>;
  openEditor(path: string, editors: string[]): Promise<boolean>;
  openTextFile(file: string): Promise<number>;
  accountName(): string | null;
}

export interface PlatformAdapter {
  readonly id: "darwin" | "win32";
  readonly delimiter: string;
  readonly dockerOwnerPattern: RegExp;

  isCompiled(metaDir: string): boolean;
  appHome(): string;
  legacyHome(): string;
  installDir(): string;
  binDir(homeDir: string): string;
  cloudflaredBinName(): string;
  cloudflaredAssetName(arch: string): string;
  osVersion(): string;

  /** Base PATH dirs when launched from launchd / Windows Service / GUI without terminal PATH. */
  daemonBasePath(): string;
  extraCloudflaredDirs(): string[];
  dockerBins(): string[];
  defaultShell(): string;
  shellArgs(command: string, hasUserPath: boolean): string[];
  readUserShellPath(basePath: string): Promise<{ path: string; shell: string }>;

  portOwner(port: number): Promise<string | null>;
  groupListenPorts(rootPid: number): Promise<number[]>;

  spawnShell(command: string, opts: SpawnOptions): ChildProcess;
  killTree(pid: number, graceMs: number): Promise<void>;
  killTreeSync(pid: number): void;
  sampleStats(rootPids: number[]): Promise<Map<number, ProcUsage>>;

  installCloudflaredBinary(data: Uint8Array, destPath: string, assetName: string): void;

  readonly secrets: SecretFallback;
  readonly autostart: AutostartAdapter;
  readonly desktop: DesktopActions;
}
