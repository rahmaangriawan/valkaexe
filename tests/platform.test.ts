import { describe, expect, test } from "bun:test";
import { darwinPlatform, parseLsofOwner, parseLsofPorts, parsePsStats } from "../src/platform/darwin";
import {
  collectDescendantPids,
  computeWinTreeStats,
  expandEnvVars,
  parseEndpointPort,
  parseNetstatListeners,
  parseRegQueryValue,
  parseTasklistCsvName,
  win32Platform,
} from "../src/platform/win32";

describe("platform/win32 pure parsers", () => {
  test("parseEndpointPort handles IPv4 and IPv6 endpoints", () => {
    expect(parseEndpointPort("127.0.0.1:4100")).toBe(4100);
    expect(parseEndpointPort("0.0.0.0:7777")).toBe(7777);
    expect(parseEndpointPort("[::1]:5173")).toBe(5173);
    expect(parseEndpointPort("[::]:8080")).toBe(8080);
    expect(parseEndpointPort("invalid")).toBeNull();
    expect(parseEndpointPort("127.0.0.1:99999")).toBeNull();
  });

  test("parseNetstatListeners handles English and localized Windows output", () => {
    const sample = [
      "Active Connections",
      "  Proto  Local Address          Foreign Address        State           PID",
      "  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1120",
      "  TCP    127.0.0.1:4100         0.0.0.0:0              ABHÖREN         4520",
      "  TCP    127.0.0.1:4100         127.0.0.1:59123        ESTABLISHED     4520",
      "  TCP    [::1]:5173             [::]:0                 LISTENING       8812",
    ].join("\r\n");

    expect(parseNetstatListeners(sample)).toEqual([
      { port: 135, pid: 1120 },
      { port: 4100, pid: 4520 },
      { port: 5173, pid: 8812 },
    ]);
  });

  test("parseTasklistCsvName extracts process image name", () => {
    expect(parseTasklistCsvName('"node.exe","4520","Console","1","45,120 K"')).toBe("node.exe");
    expect(parseTasklistCsvName("INFO: No tasks are running which match the specified criteria.")).toBeNull();
  });

  test("expandEnvVars expands case-insensitive Windows variables", () => {
    const out = expandEnvVars("%USERPROFILE%\\.bun\\bin;%LocalAppData%\\Programs;%MISSING%", {
      USERPROFILE: "C:\\Users\\Budi",
      LOCALAPPDATA: "C:\\Users\\Budi\\AppData\\Local",
    });
    expect(out).toBe("C:\\Users\\Budi\\.bun\\bin;C:\\Users\\Budi\\AppData\\Local\\Programs;%MISSING%");
  });

  test("parseRegQueryValue extracts REG_SZ and REG_EXPAND_SZ", () => {
    const out = [
      "HKEY_CURRENT_USER\\Environment",
      "    Path    REG_EXPAND_SZ    %USERPROFILE%\\.bun\\bin;C:\\Tools",
      "    TEMP    REG_SZ    C:\\Temp",
    ].join("\r\n");
    expect(parseRegQueryValue(out, "Path")).toBe("%USERPROFILE%\\.bun\\bin;C:\\Tools");
    expect(parseRegQueryValue(out, "TEMP")).toBe("C:\\Temp");
    expect(parseRegQueryValue(out, "Missing")).toBeNull();
  });

  test("collectDescendantPids walks multi-level process tree", () => {
    const procs = [
      { ProcessId: 100, ParentProcessId: 1 },
      { ProcessId: 200, ParentProcessId: 100 },
      { ProcessId: 300, ParentProcessId: 200 },
      { ProcessId: 999, ParentProcessId: 1 },
    ];
    expect([...collectDescendantPids(procs, 100)].sort((a, b) => a - b)).toEqual([100, 200, 300]);
    expect(collectDescendantPids(procs, 555).size).toBe(0);
  });

  test("computeWinTreeStats aggregates RAM and CPU% delta over process tree", () => {
    const procs = [
      { ProcessId: 10, ParentProcessId: 1, WorkingSetSize: 10 * 1024 * 1024, KernelModeTime: 1_000_000, UserModeTime: 2_000_000 },
      { ProcessId: 20, ParentProcessId: 10, WorkingSetSize: 20 * 1024 * 1024, KernelModeTime: 2_000_000, UserModeTime: 5_000_000 },
    ];
    const prev = new Map<number, number>([
      [10, 1_000_000],
      [20, 2_000_000],
    ]);
    // 1000ms elapsed = 10_000_000 ticks; total delta = (3M - 1M) + (7M - 2M) = 7M ticks = 70%
    const { usage } = computeWinTreeStats(procs, [10], prev, 1000);
    const u = usage.get(10)!;
    expect(u.mem).toBeCloseTo(30, 3);
    expect(u.cpu).toBeCloseTo(70, 3);
  });

  test("isCompiled matches both POSIX /$bunfs and Windows B:/~BUN", () => {
    expect(darwinPlatform.isCompiled("/$bunfs/root")).toBe(true);
    expect(darwinPlatform.isCompiled("/Users/dev/palka/src")).toBe(false);
    expect(win32Platform.isCompiled("B:/~BUN/root")).toBe(true);
    expect(win32Platform.isCompiled("B:\\~BUN\\root")).toBe(true);
    expect(win32Platform.isCompiled("C:\\Projects\\palka\\src")).toBe(false);
  });

  test("cloudflaredAssetName selects platform assets", () => {
    expect(darwinPlatform.cloudflaredAssetName("arm64")).toBe("cloudflared-darwin-arm64.tgz");
    expect(darwinPlatform.cloudflaredAssetName("x64")).toBe("cloudflared-darwin-amd64.tgz");
    expect(win32Platform.cloudflaredAssetName("x64")).toBe("cloudflared-windows-amd64.exe");
    expect(win32Platform.cloudflaredAssetName("ia32")).toBe("cloudflared-windows-386.exe");
  });
});

describe("platform/darwin pure parsers", () => {
  test("parseLsofOwner & parseLsofPorts & parsePsStats", () => {
    expect(parseLsofOwner("p1234\ncnode\n")).toBe("node (pid 1234)");
    expect(parseLsofPorts("p123\nn*:4100\nn127.0.0.1:4101\nn*:4100\n")).toEqual([4100, 4101]);
    const stats = parsePsStats("  500  12.5  20480\n  500   2.5  10240\n");
    expect(stats.get(500)?.cpu).toBeCloseTo(15, 2);
    expect(stats.get(500)?.mem).toBeCloseTo(30, 2);
  });
});
