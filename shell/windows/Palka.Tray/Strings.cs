using System.Globalization;

namespace Palka.Tray;

internal static class Strings
{
    public static bool IsId =>
        CultureInfo.CurrentUICulture.TwoLetterISOLanguageName.Equals("id", StringComparison.OrdinalIgnoreCase);

    public static string T(string en, string id) => IsId ? id : en;

    public static string OpenDashboard => T("Open Dashboard", "Buka Dashboard");
    public static string NoApps => T("No apps registered yet", "Belum ada app terdaftar");
    public static string StartAll => T("Start all apps", "Jalankan semua app");
    public static string StopAll => T("Stop all apps", "Hentikan semua app");
    public static string Start => T("Start", "Jalankan");
    public static string Stop => T("Stop", "Hentikan");
    public static string Restart => T("Restart", "Restart");
    public static string OpenBrowser => T("Open in browser", "Buka di browser");
    public static string ShareOnline => T("Share online", "Bagikan online");
    public static string UnshareOnline => T("Stop sharing", "Hentikan share");
    public static string CopyOnlineUrl => T("Copy online URL", "Salin URL online");
    public static string PreparingOnlineUrl => T("Preparing online URL…", "Menyiapkan URL online…");
    public static string InstallCli => T("Install command line tool…", "Pasang perintah palka…");
    public static string StartDaemon => T("Start Daemon", "Nyalakan Daemon");
    public static string StopDaemon => T("Stop Daemon…", "Hentikan Daemon…");
    public static string DaemonRunning => T("Daemon running", "Daemon berjalan");
    public static string DaemonStopped => T("Daemon not running", "Daemon tidak jalan");
    public static string StartingDaemon => T("Starting the daemon…", "Menyalakan daemon…");
    public static string Quit => T("Quit Palka", "Keluar dari Palka");
    public static string Reload => T("Reload", "Muat ulang");
    public static string UpdateAvailable(string ver) => T($"Update available: Palka {ver}", $"Update tersedia: Palka {ver}");
    public static string UpdateWaiting(string ver) => T($"Update waiting: Palka {ver}", $"Update menunggu: Palka {ver}");
    public static string UpdatingPalka => T("Updating Palka…", "Memperbarui Palka…");
    public static string StopDaemonConfirmTitle => T("Stop the Palka daemon?", "Hentikan daemon Palka?");
    public static string StopDaemonConfirmBody => T(
        "The dashboard and menu go offline until you start the daemon again. Running apps will stop.",
        "Dashboard dan menu offline sampai daemon dijalankan lagi. App yang sedang jalan akan berhenti.");
    public static string DaemonFailedTitle => T("Palka could not start its daemon", "Palka gagal menyalakan daemon");
    public static string CliInstalledTitle => T("Command line tool installed", "Perintah palka terpasang");
    public static string CliInstalledBody(string dir) => T(
        $"palka now runs from {dir}. Open a new terminal to use it.",
        $"palka sekarang bisa dijalankan dari {dir}. Buka terminal baru untuk memakainya.");
    public static string CliFailedTitle => T("Could not install the command line tool", "Gagal memasang perintah palka");
    public static string OfflineHeading => T("The Palka daemon is not running", "Daemon Palka tidak jalan");
    public static string OfflineBody => T(
        "Start it from the Palka icon in the system tray. This page reloads by itself when the daemon is back.",
        "Jalankan dari ikon Palka di system tray. Halaman ini terbuka sendiri begitu daemon jalan lagi.");
}
