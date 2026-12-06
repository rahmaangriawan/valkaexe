using System.Diagnostics;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Palka.Tray;

internal sealed record AppUsage(
    [property: JsonPropertyName("cpu")] double Cpu,
    [property: JsonPropertyName("mem")] double Mem);

internal sealed record AppShare(
    [property: JsonPropertyName("mode")] string Mode,
    [property: JsonPropertyName("status")] string Status,
    [property: JsonPropertyName("url")] string? Url,
    [property: JsonPropertyName("link")] string? Link);

internal sealed record AppInfo(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("name")] string Name,
    [property: JsonPropertyName("port")] int Port,
    [property: JsonPropertyName("status")] string Status,
    [property: JsonPropertyName("group")] string? Group,
    [property: JsonPropertyName("localUrl")] string? LocalUrl,
    [property: JsonPropertyName("usage")] AppUsage? Usage,
    [property: JsonPropertyName("share")] AppShare? Share);

internal sealed record UpdateManifest([property: JsonPropertyName("version")] string Version);
internal sealed record UpdateLater([property: JsonPropertyName("version")] string Version);
internal sealed record UpdateInstall(
    [property: JsonPropertyName("phase")] string Phase,
    [property: JsonPropertyName("to")] string? To);

internal sealed record UpdateStatus(
    [property: JsonPropertyName("version")] string Version,
    [property: JsonPropertyName("available")] bool Available,
    [property: JsonPropertyName("latest")] UpdateManifest? Latest,
    [property: JsonPropertyName("later")] UpdateLater? Later,
    [property: JsonPropertyName("install")] UpdateInstall? Install);

internal sealed class DaemonClient : IDisposable
{
    public int Port { get; }
    public string DashboardUrl => $"http://localhost:{Port}";
    public string ApiBase => $"http://127.0.0.1:{Port}";

    public bool DesiredRunning { get; set; } = true;
    public bool IsOnline { get; private set; }
    public List<AppInfo> Apps { get; private set; } = new();
    public UpdateStatus? Update { get; private set; }

    public event Action? StateChanged;

    private readonly HttpClient _http;
    private readonly System.Threading.Timer _pollTimer;
    private DateTime _lastUpdatePoll = DateTime.MinValue;
    private int _polling;
    private int _restarting;
    private Process? _ownedProcess;

    private static readonly JsonSerializerOptions JsonOpts = new() { PropertyNameCaseInsensitive = true };

    public DaemonClient(int port)
    {
        Port = port;
        _http = new HttpClient { Timeout = TimeSpan.FromSeconds(2) };
        _pollTimer = new System.Threading.Timer(_ => _ = PollAsync(), null, 200, 2500);
    }

    public static string? ResolveDaemonExe()
    {
        var baseDir = AppContext.BaseDirectory;
        var sibling = Path.Combine(baseDir, "palka-daemon.exe");
        if (File.Exists(sibling)) return sibling;

        var local = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Programs",
            "Palka",
            "palka-daemon.exe");
        return File.Exists(local) ? local : null;
    }

    public static string DataDir =>
        Environment.GetEnvironmentVariable("PALKA_HOME")
        ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Palka");

    public async Task<bool> IsUpAsync()
    {
        try
        {
            using var res = await _http.GetAsync($"{ApiBase}/api/health");
            return res.IsSuccessStatusCode;
        }
        catch
        {
            return false;
        }
    }

    public async Task<(bool Ok, string? Error)> EnsureRunningAsync()
    {
        DesiredRunning = true;
        if (await IsUpAsync())
        {
            IsOnline = true;
            StateChanged?.Invoke();
            return (true, null);
        }

        if (Interlocked.Exchange(ref _restarting, 1) == 1)
            return (await WaitUntilUpAsync(8000), null);

        try
        {
            var exe = ResolveDaemonExe();
            if (exe is null)
                return (false, "palka-daemon.exe not found next to Palka.exe.");

            Directory.CreateDirectory(DataDir);
            var psi = new ProcessStartInfo
            {
                FileName = exe,
                Arguments = "daemon run",
                WorkingDirectory = DataDir,
                UseShellExecute = false,
                CreateNoWindow = true,
            };
            psi.Environment["PALKA_PORT"] = Port.ToString();
            psi.Environment["PALKA_MANAGED"] = "1";

            _ownedProcess = Process.Start(psi);
            var ok = await WaitUntilUpAsync(12000);
            IsOnline = ok;
            StateChanged?.Invoke();
            return ok ? (true, null) : (false, $"The daemon did not respond on port {Port}.");
        }
        catch (Exception ex)
        {
            return (false, ex.Message);
        }
        finally
        {
            Interlocked.Exchange(ref _restarting, 0);
        }
    }

    private async Task<bool> WaitUntilUpAsync(int timeoutMs)
    {
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (DateTime.UtcNow < deadline)
        {
            if (await IsUpAsync()) return true;
            await Task.Delay(250);
        }
        return false;
    }

    public async Task StopDaemonAsync()
    {
        DesiredRunning = false;
        try
        {
            if (_ownedProcess is { HasExited: false })
            {
                _ownedProcess.Kill(entireProcessTree: true);
                _ownedProcess.WaitForExit(3000);
            }
        }
        catch { }

        foreach (var proc in Process.GetProcessesByName("palka-daemon"))
        {
            try
            {
                proc.Kill(entireProcessTree: true);
                proc.WaitForExit(2000);
            }
            catch { }
        }
        IsOnline = false;
        Apps = new();
        StateChanged?.Invoke();
        await Task.CompletedTask;
    }

    public async Task PollAsync()
    {
        if (Interlocked.Exchange(ref _polling, 1) == 1) return;
        try
        {
            var wasOnline = IsOnline;
            var apps = await GetJsonAsync<List<AppInfo>>("/api/apps");
            if (apps is null)
            {
                IsOnline = false;
                if (wasOnline) StateChanged?.Invoke();
                // KeepAlive watchdog: restart daemon if user hasn't explicitly stopped it
                if (DesiredRunning && _restarting == 0)
                {
                    _ = EnsureRunningAsync();
                }
                return;
            }

            IsOnline = true;
            Apps = apps;

            if ((DateTime.UtcNow - _lastUpdatePoll).TotalSeconds >= 20)
            {
                _lastUpdatePoll = DateTime.UtcNow;
                var upd = await GetJsonAsync<UpdateStatus>("/api/update");
                if (upd is not null) Update = upd;
            }
            StateChanged?.Invoke();
        }
        finally
        {
            Interlocked.Exchange(ref _polling, 0);
        }
    }

    private async Task<T?> GetJsonAsync<T>(string path)
    {
        try
        {
            using var res = await _http.GetAsync($"{ApiBase}{path}");
            if (!res.IsSuccessStatusCode) return default;
            var json = await res.Content.ReadAsStringAsync();
            return JsonSerializer.Deserialize<T>(json, JsonOpts);
        }
        catch
        {
            return default;
        }
    }

    public async Task<bool> PostActionAsync(string path, object? payload = null)
    {
        try
        {
            var body = payload is null ? "{}" : JsonSerializer.Serialize(payload);
            using var req = new HttpRequestMessage(HttpMethod.Post, $"{ApiBase}{path}");
            req.Headers.TryAddWithoutValidation("Origin", DashboardUrl);
            req.Content = new StringContent(body, Encoding.UTF8, "application/json");
            using var res = await _http.SendAsync(req);
            _ = PollAsync();
            return res.IsSuccessStatusCode;
        }
        catch
        {
            return false;
        }
    }

    public static (bool Ok, string Message) InstallCommandLineTool()
    {
        var daemon = ResolveDaemonExe();
        if (daemon is null)
            return (false, "palka-daemon.exe not found.");

        var dir = Path.GetDirectoryName(daemon)!;
        try
        {
            var shim = Path.Combine(dir, "palka.cmd");
            File.WriteAllText(shim, "@echo off\r\n\"%~dp0palka-daemon.exe\" %*\r\n", Encoding.ASCII);

            var current = Environment.GetEnvironmentVariable("Path", EnvironmentVariableTarget.User) ?? "";
            var parts = current.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).ToList();
            if (!parts.Any(p => p.Equals(dir, StringComparison.OrdinalIgnoreCase)))
            {
                parts.Add(dir);
                Environment.SetEnvironmentVariable("Path", string.Join(";", parts), EnvironmentVariableTarget.User);
                BroadcastEnvironmentChange();
            }
            return (true, dir);
        }
        catch (Exception ex)
        {
            return (false, ex.Message);
        }
    }

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
    private static extern IntPtr SendMessageTimeout(
        IntPtr hWnd, uint msg, UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result);

    private static void BroadcastEnvironmentChange()
    {
        try
        {
            SendMessageTimeout(new IntPtr(0xffff), 0x001A, UIntPtr.Zero, "Environment", 0x0002, 2000, out _);
        }
        catch { }
    }

    public void Dispose() => _pollTimer.Dispose();
}
