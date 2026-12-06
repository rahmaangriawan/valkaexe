using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Palka.Tray;

internal sealed class DashboardForm : Form
{
    private readonly DaemonClient _daemon;
    private readonly WebView2 _web;
    private bool _offlineShown;
    private bool _allowClose;

    public DashboardForm(DaemonClient daemon, Icon? appIcon)
    {
        _daemon = daemon;
        Text = "Palka";
        Width = 1140;
        Height = 760;
        MinimumSize = new Size(860, 560);
        BackColor = Color.FromArgb(10, 12, 11);
        StartPosition = FormStartPosition.CenterScreen;
        if (appIcon is not null) Icon = appIcon;

        _web = new WebView2
        {
            Dock = DockStyle.Fill,
            DefaultBackgroundColor = Color.FromArgb(10, 12, 11),
        };
        Controls.Add(_web);

        _daemon.StateChanged += OnDaemonStateChanged;
        Load += async (_, _) => await InitWebViewAsync();
        FormClosing += OnFormClosing;
    }

    public void ShowAndFocus()
    {
        if (!Visible) Show();
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Activate();
        BringToFront();
    }

    public void ForceClose()
    {
        _allowClose = true;
        Close();
    }

    public void ReloadDashboard()
    {
        if (_web.CoreWebView2 is null) return;
        _offlineShown = false;
        _web.CoreWebView2.Navigate(_daemon.DashboardUrl);
    }

    private void OnFormClosing(object? sender, FormClosingEventArgs e)
    {
        if (!_allowClose && e.CloseReason == CloseReason.UserClosing)
        {
            e.Cancel = true;
            Hide();
        }
    }

    private void OnDaemonStateChanged()
    {
        if (!_offlineShown || !_daemon.IsOnline || IsDisposed) return;
        if (InvokeRequired)
        {
            BeginInvoke(ReloadDashboard);
        }
        else
        {
            ReloadDashboard();
        }
    }

    private async Task InitWebViewAsync()
    {
        try
        {
            var userData = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Palka",
                "EBWebView");
            Directory.CreateDirectory(userData);
            var env = await CoreWebView2Environment.CreateAsync(userDataFolder: userData);
            await _web.EnsureCoreWebView2Async(env);

            var core = _web.CoreWebView2;
            core.Settings.IsStatusBarEnabled = false;
            core.NewWindowRequested += OnNewWindowRequested;
            core.NavigationStarting += OnNavigationStarting;
            core.NavigationCompleted += OnNavigationCompleted;

            if (_daemon.IsOnline || await _daemon.IsUpAsync())
            {
                core.Navigate(_daemon.DashboardUrl);
            }
            else
            {
                ShowOfflinePage();
            }
        }
        catch (Exception ex)
        {
            MessageBox.Show(
                $"WebView2 Runtime is required to display the Palka dashboard.\n\n{ex.Message}",
                "Palka",
                MessageBoxButtons.OK,
                MessageBoxIcon.Warning);
        }
    }

    private bool IsDashboardUri(string uriText)
    {
        if (!Uri.TryCreate(uriText, UriKind.Absolute, out var uri)) return false;
        return (uri.Host.Equals("localhost", StringComparison.OrdinalIgnoreCase) || uri.Host == "127.0.0.1")
            && uri.Port == _daemon.Port;
    }

    private void OnNewWindowRequested(object? sender, CoreWebView2NewWindowRequestedEventArgs e)
    {
        if (!IsDashboardUri(e.Uri))
        {
            e.Handled = true;
            OpenExternal(e.Uri);
        }
    }

    private void OnNavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs e)
    {
        if (e.Uri.StartsWith("data:", StringComparison.OrdinalIgnoreCase) || IsDashboardUri(e.Uri))
            return;

        if (e.Uri.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || e.Uri.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            e.Cancel = true;
            OpenExternal(e.Uri);
        }
    }

    private void OnNavigationCompleted(object? sender, CoreWebView2NavigationCompletedEventArgs e)
    {
        if (!e.IsSuccess && !_offlineShown)
        {
            ShowOfflinePage();
        }
        else if (e.IsSuccess && IsDashboardUri(_web.Source?.ToString() ?? ""))
        {
            _offlineShown = false;
        }
    }

    private void ShowOfflinePage()
    {
        if (_web.CoreWebView2 is null) return;
        _offlineShown = true;
        var html = $@"<!doctype html><html><head><meta charset=""utf-8""><style>
:root {{ color-scheme: light dark; }}
body {{ font: 13px/1.5 ""Segoe UI"", system-ui, sans-serif; display: grid; place-items: center; height: 100vh; margin: 0; color: #555; }}
@media (prefers-color-scheme: dark) {{ body {{ color: #aaa; background: #0a0c0b; }} }}
main {{ max-width: 380px; text-align: center; padding: 24px; }}
h1 {{ font-size: 15px; font-weight: 600; color: CanvasText; margin: 0 0 6px; }}
a {{ display: inline-block; margin-top: 14px; padding: 6px 14px; border-radius: 6px; border: 1px solid #8884; color: CanvasText; text-decoration: none; }}
</style></head><body><main>
<h1>{System.Net.WebUtility.HtmlEncode(Strings.OfflineHeading)}</h1>
<p>{System.Net.WebUtility.HtmlEncode(Strings.OfflineBody)}</p>
<a href=""{_daemon.DashboardUrl}"">{System.Net.WebUtility.HtmlEncode(Strings.Reload)}</a>
</main></body></html>";
        _web.CoreWebView2.NavigateToString(html);
    }

    private static void OpenExternal(string url)
    {
        try
        {
            Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
        }
        catch { }
    }

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        ApplyDarkTitleBar();
    }

    private void ApplyDarkTitleBar()
    {
        try
        {
            int useDark = 1;
            _ = DwmSetWindowAttribute(Handle, 20, ref useDark, sizeof(int));
        }
        catch { }
    }
}
