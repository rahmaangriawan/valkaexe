import { darwinPlatform } from "./darwin";
import { win32Platform } from "./win32";
import type { PlatformAdapter } from "./types";

export type { AutostartInfo, PlatformAdapter, ProcUsage, SpawnOptions } from "./types";
export { darwinPlatform } from "./darwin";
export { win32Platform } from "./win32";

export const platform: PlatformAdapter = process.platform === "win32" ? win32Platform : darwinPlatform;
