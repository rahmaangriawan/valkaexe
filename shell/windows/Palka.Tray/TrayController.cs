using System.Diagnostics;
using System.Drawing.Drawing2D;

namespace Palka.Tray;

internal sealed class TrayController : ApplicationContext
{
    private readonly DaemonClient _daemon;
    private readonly DashboardForm _window;
    private readonly NotifyIcon _tray;
    private readonly ContextMenuStrip _menu;
    private readonly Icon _iconOpen;
    private readonly Icon _iconClosed;

    public TrayController(DaemonClient daemon, DashboardForm window, Icon? appIcon)
    {
        _daemon = daemon;
        _window = window;

        _iconOpen = DrawDoorIcon(open: true) ?? appIcon ?? SystemIcons.Application;
        _iconClosed = DrawDoorIcon(open: false) ?? appIcon ?? SystemIcons.Application;

        _menu = new ContextMenuStrip
        {
            ShowImageMargin = true,
            Renderer = new DarkMenuRenderer(),
            ForeColor = Color.FromArgb(238, 240, 239),
            BackColor = Color.FromArgb(24, 28, 26),
        };
        _menu.Opening += (_, _) => RebuildMenu();

        _tray = new NotifyIcon
        {
            Icon = _iconClosed,
            Text = "Palka — One door. Every app.",
            Visible = true,
            ContextMenuStrip = _menu,
        };
        _tray.DoubleClick += (_, _) => _window.ShowAndFocus();
        _tray.MouseUp += (_, e) =>
        {
            if (e.Button == MouseButtons.Left) _window.ShowAndFocus();
        };

        _daemon.StateChanged += () =>
        {
            if (_window.IsDisposed) return;
            _window.BeginInvoke(UpdateTrayIcon);
        };
        UpdateTrayIcon();
    }

    private void UpdateTrayIcon()
    {
        var anyRunning = _daemon.IsOnline && _daemon.Apps.Any(a => a.Status is "running" or "starting");
        _tray.Icon = anyRunning ? _iconOpen : _iconClosed;
        var runningCount = _daemon.Apps.Count(a => a.Status == "running");
        _tray.Text = _daemon.IsOnline
            ? (runningCount > 0 ? $"Palka ({runningCount} running)" : "Palka — Online")
            : $"Palka — {Strings.DaemonStopped}";
    }

    private void RebuildMenu()
    {
        _menu.Items.Clear();

        var statusHeader = new ToolStripMenuItem(_daemon.IsOnline ? Strings.DaemonRunning : Strings.DaemonStopped)
        {
            Enabled = false,
        };
        _menu.Items.Add(statusHeader);

        var openDash = new ToolStripMenuItem(Strings.OpenDashboard);
        openDash.Font = new Font(openDash.Font, FontStyle.Bold);
        openDash.Click += (_, _) => _window.ShowAndFocus();
        _menu.Items.Add(openDash);
        _menu.Items.Add(new ToolStripSeparator());

        if (_daemon.IsOnline)
        {
            if (_daemon.Apps.Count == 0)
            {
                _menu.Items.Add(new ToolStripMenuItem(Strings.NoApps) { Enabled = false });
            }
            else
            {
                foreach (var app in _daemon.Apps)
                {
                    var item = new ToolStripMenuItem($"{app.Name}  :{app.Port}")
                    {
                        Image = DrawStatusDot(app.Status, app.Share?.Status == "online"),
                    };

                    var isRunning = app.Status is "running" or "starting";
                    if (isRunning)
                    {
                        var openUrl = new ToolStripMenuItem(Strings.OpenBrowser);
                        openUrl.Click += (_, _) => OpenUrl(app.LocalUrl ?? $"http://localhost:{app.Port}");
                        item.DropDownItems.Add(openUrl);

                        var stop = new ToolStripMenuItem(Strings.Stop);
                        stop.Click += (_, _) => _ = _daemon.PostActionAsync($"/api/apps/{app.Id}/stop");
                        item.DropDownItems.Add(stop);

                        var restart = new ToolStripMenuItem(Strings.Restart);
                        restart.Click += (_, _) => _ = _daemon.PostActionAsync($"/api/apps/{app.Id}/restart");
                        item.DropDownItems.Add(restart);

                        item.DropDownItems.Add(new ToolStripSeparator());

                        if (app.Share is { Status: "online" })
                        {
                            var copyShare = new ToolStripMenuItem(Strings.CopyOnlineUrl);
                            copyShare.Click += (_, _) =>
                            {
                                var link = app.Share.Link ?? app.Share.Url;
                                if (!string.IsNullOrEmpty(link)) Clipboard.SetText(link);
                            };
                            item.DropDownItems.Add(copyShare);

                            var unshare = new ToolStripMenuItem(Strings.UnshareOnline);
                            unshare.Click += (_, _) => _ = _daemon.PostActionAsync($"/api/apps/{app.Id}/unshare");
                            item.DropDownItems.Add(unshare);
                        }
                        else if (app.Share is { Status: "starting" })
                        {
                            item.DropDownItems.Add(new ToolStripMenuItem(Strings.PreparingOnlineUrl) { Enabled = false });
                        }
                        else
                        {
                            var share = new ToolStripMenuItem(Strings.ShareOnline);
                            share.Click += (_, _) => _ = _daemon.PostActionAsync($"/api/apps/{app.Id}/share");
                            item.DropDownItems.Add(share);
                        }
                    }
                    else
                    {
                        var start = new ToolStripMenuItem(Strings.Start);
                        start.Click += (_, _) => _ = _daemon.PostActionAsync($"/api/apps/{app.Id}/start");
                        item.DropDownItems.Add(start);
                    }

                    _menu.Items.Add(item);
                }

                _menu.Items.Add(new ToolStripSeparator());
                var startAll = new ToolStripMenuItem(Strings.StartAll);
                startAll.Click += (_, _) => _ = _daemon.PostActionAsync("/api/bulk", new { action = "start" });
                _menu.Items.Add(startAll);

                var stopAll = new ToolStripMenuItem(Strings.StopAll);
                stopAll.Click += (_, _) => _ = _daemon.PostActionAsync("/api/bulk", new { action = "stop" });
                _menu.Items.Add(stopAll);
            }
        }

        if (_daemon.Update is { } upd)
        {
            if (upd.Install is { Phase: not ("done" or "failed" or "rolledBack") })
            {
                _menu.Items.Add(new ToolStripSeparator());
                var item = new ToolStripMenuItem(Strings.UpdatingPalka) { Enabled = false };
                _menu.Items.Add(item);
            }
            else if (upd.Later is not null)
            {
                _menu.Items.Add(new ToolStripSeparator());
                var item = new ToolStripMenuItem(Strings.UpdateWaiting(upd.Later.Version));
                item.Click += (_, _) => _window.ShowAndFocus();
                _menu.Items.Add(item);
            }
            else if (upd.Available && upd.Latest is not null)
            {
                _menu.Items.Add(new ToolStripSeparator());
                var item = new ToolStripMenuItem(Strings.UpdateAvailable(upd.Latest.Version));
                item.Click += (_, _) => _window.ShowAndFocus();
                _menu.Items.Add(item);
            }
        }

        _menu.Items.Add(new ToolStripSeparator());

        var cliItem = new ToolStripMenuItem(Strings.InstallCli);
        cliItem.Click += (_, _) =>
        {
            var (ok, msg) = DaemonClient.InstallCommandLineTool();
            MessageBox.Show(
                ok ? Strings.CliInstalledBody(msg) : msg,
                ok ? Strings.CliInstalledTitle : Strings.CliFailedTitle,
                MessageBoxButtons.OK,
                ok ? MessageBoxIcon.Information : MessageBoxIcon.Error);
        };
        _menu.Items.Add(cliItem);

        if (_daemon.IsOnline)
        {
            var stopDaemon = new ToolStripMenuItem(Strings.StopDaemon);
            stopDaemon.Click += async (_, _) =>
            {
                var confirm = MessageBox.Show(
                    Strings.StopDaemonConfirmBody,
                    Strings.StopDaemonConfirmTitle,
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Question);
                if (confirm == DialogResult.Yes) await _daemon.StopDaemonAsync();
            };
            _menu.Items.Add(stopDaemon);
        }
        else
        {
            var startDaemon = new ToolStripMenuItem(Strings.StartDaemon);
            startDaemon.Click += async (_, _) =>
            {
                var (ok, err) = await _daemon.EnsureRunningAsync();
                if (!ok && err is not null)
                {
                    MessageBox.Show(err, Strings.DaemonFailedTitle, MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
                else
                {
                    _window.ReloadDashboard();
                }
            };
            _menu.Items.Add(startDaemon);
        }

        var quitItem = new ToolStripMenuItem(Strings.Quit);
        quitItem.Click += (_, _) => ExitAll();
        _menu.Items.Add(quitItem);
    }

    private void ExitAll()
    {
        _tray.Visible = false;
        _daemon.Dispose();
        _window.ForceClose();
        ExitThread();
    }

    private static void OpenUrl(string url)
    {
        try
        {
            Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
        }
        catch { }
    }

    private static Bitmap DrawStatusDot(string status, bool onlineShare)
    {
        var bmp = new Bitmap(14, 14);
        using var g = Graphics.FromImage(bmp);
        g.SmoothingMode = SmoothingMode.AntiAlias;
        var color = onlineShare
            ? Color.FromArgb(98, 203, 242)
            : status switch
            {
                "running" => Color.FromArgb(197, 240, 74),
                "starting" => Color.FromArgb(242, 180, 65),
                "crashed" => Color.FromArgb(255, 115, 102),
                _ => Color.FromArgb(120, 125, 122),
            };
        using var brush = new SolidBrush(color);
        g.FillEllipse(brush, 3, 3, 8, 8);
        return bmp;
    }

    private static Icon? DrawDoorIcon(bool open)
    {
        try
        {
            using var bmp = new Bitmap(32, 32);
            using var g = Graphics.FromImage(bmp);
            g.SmoothingMode = SmoothingMode.AntiAlias;

            // Palka #C5F04A rounded background
            using var bg = new SolidBrush(Color.FromArgb(197, 240, 74));
            using var path = RoundedRect(new Rectangle(2, 2, 28, 28), 7);
            g.FillPath(bg, path);

            // Inner door (#11150A)
            using var dark = new SolidBrush(Color.FromArgb(17, 21, 10));
            if (open)
            {
                var poly = new[]
                {
                    new PointF(11, 9),
                    new PointF(21, 6),
                    new PointF(21, 26),
                    new PointF(11, 23),
                };
                g.FillPolygon(dark, poly);
                g.FillEllipse(bg, 17, 15, 2.6f, 2.6f);
            }
            else
            {
                g.FillRectangle(dark, 10, 7, 12, 18);
                g.FillEllipse(bg, 18, 15, 2.5f, 2.5f);
            }

            return Icon.FromHandle(bmp.GetHicon());
        }
        catch
        {
            return null;
        }
    }

    private static GraphicsPath RoundedRect(Rectangle bounds, int radius)
    {
        var path = new GraphicsPath();
        int d = radius * 2;
        path.AddArc(bounds.X, bounds.Y, d, d, 180, 90);
        path.AddArc(bounds.Right - d, bounds.Y, d, d, 270, 90);
        path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
        path.AddArc(bounds.X, bounds.Bottom - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }

    private sealed class DarkMenuRenderer : ToolStripProfessionalRenderer
    {
        public DarkMenuRenderer() : base(new DarkColors()) { }
    }

    private sealed class DarkColors : ProfessionalColorTable
    {
        public override Color MenuStripGradientBegin => Color.FromArgb(24, 28, 26);
        public override Color MenuStripGradientEnd => Color.FromArgb(24, 28, 26);
        public override Color ToolStripDropDownBackground => Color.FromArgb(24, 28, 26);
        public override Color ImageMarginGradientBegin => Color.FromArgb(24, 28, 26);
        public override Color ImageMarginGradientMiddle => Color.FromArgb(24, 28, 26);
        public override Color ImageMarginGradientEnd => Color.FromArgb(24, 28, 26);
        public override Color MenuItemSelected => Color.FromArgb(42, 48, 45);
        public override Color MenuItemBorder => Color.FromArgb(58, 66, 62);
        public override Color SeparatorDark => Color.FromArgb(46, 52, 49);
    }
}
