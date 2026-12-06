namespace Palka.Tray;

internal static class Program
{
    private const string MutexName = "Local\\PalkaTraySingleInstance";
    private const string ActivateEventName = "Local\\PalkaTrayActivateWindow";

    [STAThread]
    private static void Main(string[] args)
    {
        using var mutex = new Mutex(initiallyOwned: true, MutexName, out bool isFirst);
        using var activateSignal = new EventWaitHandle(false, EventResetMode.AutoReset, ActivateEventName);

        bool startInTray = args.Any(a => a is "--tray" or "--minimized" or "--background");

        if (!isFirst)
        {
            if (!startInTray) activateSignal.Set();
            return;
        }

        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        int port = 7777;
        if (int.TryParse(Environment.GetEnvironmentVariable("PALKA_PORT"), out var envPort) && envPort > 0)
            port = envPort;

        using var daemon = new DaemonClient(port);
        Icon? appIcon = null;
        try
        {
            appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        }
        catch { }

        var window = new DashboardForm(daemon, appIcon);
        var tray = new TrayController(daemon, window, appIcon);

        // Listen for second-instance launch to focus the dashboard window
        _ = Task.Run(() =>
        {
            while (!window.IsDisposed)
            {
                if (activateSignal.WaitOne(1000))
                {
                    try
                    {
                        window.BeginInvoke(window.ShowAndFocus);
                    }
                    catch { }
                }
            }
        });

        _ = Task.Run(async () =>
        {
            var (ok, err) = await daemon.EnsureRunningAsync();
            if (!ok && err is not null && !startInTray)
            {
                window.BeginInvoke(() => MessageBox.Show(err, Strings.DaemonFailedTitle, MessageBoxButtons.OK, MessageBoxIcon.Warning));
            }
            else if (ok)
            {
                window.BeginInvoke(window.ReloadDashboard);
            }
        });

        if (!startInTray)
            window.Show();

        Application.Run(tray);
    }
}
