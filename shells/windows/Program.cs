using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace TedcubWindowsShell
{
    internal static class NativeMethods
    {
        [DllImport("user32.dll")]
        internal static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        internal static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        internal static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("shcore.dll")]
        internal static extern int SetProcessDpiAwareness(int awareness);

        [DllImport("dwmapi.dll")]
        internal static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        internal static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll")]
        internal static extern bool SetInformationJobObject(IntPtr hJob, int infoType, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll")]
        internal static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll")]
        internal static extern bool CloseHandle(IntPtr hObject);

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        internal static IntPtr CreateKillOnCloseJob()
        {
            IntPtr hJob = CreateJobObject(IntPtr.Zero, null);
            if (hJob == IntPtr.Zero) return IntPtr.Zero;
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            int length = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            IntPtr ptr = Marshal.AllocHGlobal(length);
            try
            {
                Marshal.StructureToPtr(info, ptr, false);
                // JobObjectExtendedLimitInformation = 9
                if (!SetInformationJobObject(hJob, 9, ptr, (uint)length))
                {
                    CloseHandle(hJob);
                    return IntPtr.Zero;
                }
            }
            finally
            {
                Marshal.FreeHGlobal(ptr);
            }
            return hJob;
        }

        internal const int DWMWA_USE_IMMERSIVE_DARK_MODE_BEFORE_20H1 = 19;
        internal const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;

        internal static void EnableDpiAwareness()
        {
            try
            {
                // PROCESS_PER_MONITOR_DPI_AWARE = 2
                SetProcessDpiAwareness(2);
            }
            catch
            {
                try { SetProcessDPIAware(); } catch { }
            }
        }

        internal static void ApplyTitlebarTheme(IntPtr hwnd, bool dark)
        {
            if (hwnd == IntPtr.Zero) return;
            int val = dark ? 1 : 0;
            try
            {
                if (DwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, ref val, sizeof(int)) != 0)
                {
                    DwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE_BEFORE_20H1, ref val, sizeof(int));
                }
            }
            catch
            {
                // Older Windows versions ignore DWM dark titlebar
            }
        }
    }

    internal sealed class TedcubMainForm : Form
    {
        private static readonly string[] ImageExtensions = new string[]
        {
            "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "heic", "heif", "tiff", "tif"
        };

        private readonly int _port;
        private readonly string _appVersion;
        private readonly string _appBuild;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();
        private readonly HttpClient _http = new HttpClient();
        private readonly WebView2 _webView = new WebView2();

        private Process _spawnedServer;
        private IntPtr _serverJobHandle = IntPtr.Zero;
        private string _appearanceMode = "system";
        private string _lastSystemAppearance = "light";
        private bool _isClosing;

        public TedcubMainForm(string appVersion, string appBuild)
        {
            _appVersion = appVersion;
            _appBuild = appBuild;
            _port = ResolvePort();
            _http.Timeout = TimeSpan.FromMilliseconds(1500);
            _json.MaxJsonLength = 16 * 1024 * 1024;

            Text = "Tedcub";
            StartPosition = FormStartPosition.CenterScreen;
            Width = 1360;
            Height = 880;
            MinimumSize = new Size(920, 620);

            try
            {
                Icon exeIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (exeIcon != null)
                {
                    Icon = exeIcon;
                }
            }
            catch
            {
                // Non-fatal
            }

            _lastSystemAppearance = GetSystemAppearance();
            ApplyFormAppearance(_lastSystemAppearance);

            _webView.Dock = DockStyle.Fill;
            Controls.Add(_webView);

            SystemEvents.UserPreferenceChanged += OnSystemPreferenceChanged;
            Load += OnFormLoad;
            Shown += delegate
            {
                LogShell("Form Shown: hwnd=" + Handle + " visible=" + Visible + " state=" + WindowState);
                WindowState = FormWindowState.Normal;
                NativeMethods.ShowWindow(Handle, 5); // SW_SHOW
                NativeMethods.SetForegroundWindow(Handle);
                Activate();
            };
            Activated += OnFormActivated;
            FormClosing += OnFormClosing;
        }

        private static int ResolvePort()
        {
            string raw = Environment.GetEnvironmentVariable("PORT");
            int parsed;
            if (!string.IsNullOrWhiteSpace(raw) && int.TryParse(raw.Trim(), out parsed) && parsed > 0 && parsed < 65536)
            {
                return parsed;
            }
            return 3789;
        }

        private string TargetAppUrl
        {
            get
            {
                string custom = Environment.GetEnvironmentVariable("TEDCUB_APP_URL");
                if (!string.IsNullOrWhiteSpace(custom)) return custom.Trim();
                return "http://127.0.0.1:" + _port + "/";
            }
        }

        private string HealthUrl
        {
            get { return "http://127.0.0.1:" + _port + "/api/health"; }
        }

        private static string GetSystemAppearance()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"))
                {
                    if (key != null)
                    {
                        object val = key.GetValue("AppsUseLightTheme");
                        if (val is int && (int)val == 0)
                        {
                            return "dark";
                        }
                    }
                }
            }
            catch
            {
                // Fallback to light
            }
            return "light";
        }

        private void ApplyFormAppearance(string resolvedAppearance)
        {
            bool dark = string.Equals(resolvedAppearance, "dark", StringComparison.OrdinalIgnoreCase);
            BackColor = dark ? Color.FromArgb(20, 22, 27) : Color.FromArgb(245, 246, 248);
            if (IsHandleCreated)
            {
                NativeMethods.ApplyTitlebarTheme(Handle, dark);
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            string effective = _appearanceMode == "system" ? GetSystemAppearance() : _appearanceMode;
            NativeMethods.ApplyTitlebarTheme(Handle, effective == "dark");
        }

        private void OnSystemPreferenceChanged(object sender, UserPreferenceChangedEventArgs e)
        {
            if (e.Category != UserPreferenceCategory.General) return;
            string current = GetSystemAppearance();
            if (current == _lastSystemAppearance) return;
            _lastSystemAppearance = current;

            BeginInvoke(new Action(delegate
            {
                if (_appearanceMode == "system")
                {
                    ApplyFormAppearance(current);
                }
                if (_webView.CoreWebView2 != null)
                {
                    string js = "(() => { if (document.documentElement) { document.documentElement.dataset.tedcubSystemAppearance = '" + current +
                        "'; } window.dispatchEvent(new CustomEvent('tedcub:system-appearance', { detail: { appearance: '" + current + "' } })); })();";
                    _webView.CoreWebView2.ExecuteScriptAsync(js);
                }
            }));
        }

        private void OnFormActivated(object sender, EventArgs e)
        {
            if (_webView.CoreWebView2 != null)
            {
                _webView.CoreWebView2.ExecuteScriptAsync("window.dispatchEvent(new CustomEvent('tedcub:window-focus'));");
            }
        }

        private static void LogShell(string line)
        {
            try
            {
                string logDir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "Tedcub",
                    "logs"
                );
                Directory.CreateDirectory(logDir);
                File.AppendAllText(
                    Path.Combine(logDir, "shell.log"),
                    DateTime.Now.ToString("HH:mm:ss.fff") + " " + line + Environment.NewLine,
                    Encoding.UTF8
                );
            }
            catch { }
        }

        private async void OnFormLoad(object sender, EventArgs e)
        {
            LogShell("OnFormLoad start: hwnd=" + Handle);
            try
            {
                string userDataDir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "Tedcub",
                    "WebView2"
                );
                Directory.CreateDirectory(userDataDir);

                CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, userDataDir);
                LogShell("WebView2 env created");
                await _webView.EnsureCoreWebView2Async(env);
                LogShell("WebView2 core ready");
                await ConfigureWebView2Async();
                ShowSplashScreen("正在启动 Tedcub 本地核心服务…", "Starting Tedcub local core server…");
                await EnsureCoreAndNavigateAsync();
                LogShell("EnsureCoreAndNavigateAsync done, url=" + TargetAppUrl);
            }
            catch (Exception ex)
            {
                LogShell("OnFormLoad exception: " + ex);
                MessageBox.Show(
                    "无法初始化 WebView2 运行时：\n" + ex.Message + "\n\n请确认已安装 Microsoft Edge WebView2 Runtime。",
                    "Tedcub 启动失败",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
            }
        }

        private async Task ConfigureWebView2Async()
        {
            CoreWebView2 core = _webView.CoreWebView2;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = true;
            core.Settings.AreDevToolsEnabled = Environment.GetEnvironmentVariable("TEDCUB_DEVTOOLS") == "1";
            core.Settings.IsZoomControlEnabled = true;
            core.Settings.IsWebMessageEnabled = true;

            core.NewWindowRequested += OnNewWindowRequested;
            core.WebMessageReceived += OnWebMessageReceived;
            core.NavigationCompleted += OnNavigationCompleted;
            try
            {
                string scriptId = await core.AddScriptToExecuteOnDocumentCreatedAsync(BuildBridgeInjectionScript());
                LogShell("WebView2 bridge preload registered: scriptId=" + scriptId);
            }
            catch (Exception ex)
            {
                LogShell("WebView2 bridge preload registration failed: " + ex);
            }
        }

        private async void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            if (_isClosing || _webView.CoreWebView2 == null) return;
            string currentUri = _webView.CoreWebView2.Source ?? "";
            if (string.IsNullOrEmpty(currentUri) || currentUri.StartsWith("about:", StringComparison.OrdinalIgnoreCase))
            {
                return;
            }
            if (!e.IsSuccess)
            {
                LogShell("NavigationCompleted failed: uri=" + currentUri + " status=" + e.WebErrorStatus);
                return;
            }
            try
            {
                string probe = await _webView.CoreWebView2.ExecuteScriptAsync("typeof window.TedcubNativeShell === 'object'");
                if (!string.Equals(probe, "true", StringComparison.OrdinalIgnoreCase))
                {
                    LogShell("TedcubNativeShell missing after NavigationCompleted (uri=" + currentUri + ", probe=" + probe + "); re-injecting bridge script");
                    await _webView.CoreWebView2.ExecuteScriptAsync(BuildBridgeInjectionScript());
                }
            }
            catch (Exception ex)
            {
                LogShell("NavigationCompleted bridge probe/re-inject failed: " + ex);
            }
        }

        private string BuildBridgeInjectionScript()
        {
            string appearance = _lastSystemAppearance;
            StringBuilder sb = new StringBuilder();
            sb.AppendLine("(() => {");
            sb.AppendLine("  try {");
            sb.AppendLine("    const applyDataset = () => {");
            sb.AppendLine("      const root = document.documentElement;");
            sb.AppendLine("      if (!root) return false;");
            sb.AppendLine("      root.dataset.tedcubShell = 'windows';");
            sb.AppendLine("      root.dataset.tedcubSystemAppearance = '" + appearance + "';");
            sb.AppendLine("      return true;");
            sb.AppendLine("    };");
            sb.AppendLine("    if (!applyDataset()) {");
            sb.AppendLine("      window.addEventListener('DOMContentLoaded', () => { applyDataset(); }, { once: true });");
            sb.AppendLine("    }");
            sb.AppendLine("    if (window.__tedcubNativeBridgeInstalled && window.TedcubNativeShell) return;");
            sb.AppendLine("    const pending = new Map();");
            sb.AppendLine("    let seq = 1;");
            sb.AppendLine("    window.__tedcubBridgeResolve = (id, ok, payload) => {");
            sb.AppendLine("      const entry = pending.get(id);");
            sb.AppendLine("      if (!entry) return;");
            sb.AppendLine("      pending.delete(id);");
            sb.AppendLine("      if (ok) entry.resolve(payload);");
            sb.AppendLine("      else entry.reject(new Error(String(payload || 'Native shell call failed')));");
            sb.AppendLine("    };");
            sb.AppendLine("    const invoke = (method, args = {}) => new Promise((resolve, reject) => {");
            sb.AppendLine("      const id = seq++;");
            sb.AppendLine("      pending.set(id, { resolve, reject });");
            sb.AppendLine("      window.chrome.webview.postMessage({ id, method, args });");
            sb.AppendLine("    });");
            sb.AppendLine("    window.TedcubNativeShell = {");
            sb.AppendLine("      getShellInfo: () => invoke('getShellInfo'),");
            sb.AppendLine("      pickDirectory: (prompt) => invoke('pickDirectory', { prompt: prompt || '' }),");
            sb.AppendLine("      pickLocalPaths: (prompt) => invoke('pickLocalPaths', { prompt: prompt || '' }),");
            sb.AppendLine("      checkOsPermissions: () => invoke('checkOsPermissions'),");
            sb.AppendLine("      requestFolderPermissions: () => invoke('requestFolderPermissions'),");
            sb.AppendLine("      openPermissionAssistant: (pane) => invoke('openPermissionAssistant', { pane: pane || 'full_disk_access' }),");
            sb.AppendLine("      guideFullDiskAccess: () => invoke('guideFullDiskAccess'),");
            sb.AppendLine("      installToApplications: (relaunch) => invoke('installToApplications', { relaunch: Boolean(relaunch) }),");
            sb.AppendLine("      openSystemPrivacy: (pane) => invoke('openSystemPrivacy', { pane }),");
            sb.AppendLine("      revealInFileManager: (targetPath) => invoke('revealInFileManager', { targetPath }),");
            sb.AppendLine("      revealAppBundle: () => invoke('revealAppBundle'),");
            sb.AppendLine("      getSystemAppearance: () => invoke('getSystemAppearance'),");
            sb.AppendLine("      setAppearance: (mode) => invoke('setAppearance', { mode: mode || 'system' }),");
            sb.AppendLine("    };");
            sb.AppendLine("    window.__tedcubNativeBridgeInstalled = true;");
            // Native file drop bridge using WebView2 postMessageWithAdditionalObjects
            sb.AppendLine("    window.addEventListener('dragover', (ev) => {");
            sb.AppendLine("      if (ev.dataTransfer && ev.dataTransfer.types && Array.from(ev.dataTransfer.types).includes('Files')) {");
            sb.AppendLine("        window.dispatchEvent(new CustomEvent('tedcub:native-drag-state', { detail: { active: true } }));");
            sb.AppendLine("      }");
            sb.AppendLine("    }, true);");
            sb.AppendLine("    window.addEventListener('dragleave', (ev) => {");
            sb.AppendLine("      if (ev.clientX <= 0 || ev.clientY <= 0 || ev.clientX >= window.innerWidth || ev.clientY >= window.innerHeight) {");
            sb.AppendLine("        window.dispatchEvent(new CustomEvent('tedcub:native-drag-state', { detail: { active: false } }));");
            sb.AppendLine("      }");
            sb.AppendLine("    }, true);");
            sb.AppendLine("    window.addEventListener('drop', (ev) => {");
            sb.AppendLine("      window.dispatchEvent(new CustomEvent('tedcub:native-drag-state', { detail: { active: false } }));");
            sb.AppendLine("      const files = ev.dataTransfer && ev.dataTransfer.files ? Array.from(ev.dataTransfer.files) : [];");
            sb.AppendLine("      if (files.length > 0 && window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessageWithAdditionalObjects === 'function') {");
            sb.AppendLine("        ev.preventDefault();");
            sb.AppendLine("        ev.stopImmediatePropagation();");
            sb.AppendLine("        window.chrome.webview.postMessageWithAdditionalObjects({ type: 'native-file-drop' }, files);");
            sb.AppendLine("      }");
            sb.AppendLine("    }, true);");
            sb.AppendLine("  } catch (err) {");
            sb.AppendLine("    try {");
            sb.AppendLine("      if (window.chrome && window.chrome.webview) {");
            sb.AppendLine("        window.chrome.webview.postMessage({ type: 'bridge-error', message: String(err && err.stack ? err.stack : err) });");
            sb.AppendLine("      }");
            sb.AppendLine("    } catch (_) {}");
            sb.AppendLine("  }");
            sb.AppendLine("})();");
            return sb.ToString();
        }

        private void OnNewWindowRequested(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            string uri = e.Uri ?? "";
            bool isLocal = uri.StartsWith("http://127.0.0.1:", StringComparison.OrdinalIgnoreCase) ||
                           uri.StartsWith("http://localhost:", StringComparison.OrdinalIgnoreCase);
            if (!isLocal && (uri.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
                             uri.StartsWith("https://", StringComparison.OrdinalIgnoreCase)))
            {
                e.Handled = true;
                try
                {
                    Process.Start(new ProcessStartInfo(uri) { UseShellExecute = true });
                }
                catch
                {
                    // Ignore
                }
            }
        }

        private void ShowSplashScreen(string titleZh, string titleEn, string errorDetail = null)
        {
            bool dark = _lastSystemAppearance == "dark";
            string bg = dark ? "#14161b" : "#f5f6f8";
            string fg = dark ? "#e5e7eb" : "#111827";
            string sub = dark ? "#9ca3af" : "#6b7280";
            string errHtml = string.IsNullOrEmpty(errorDetail)
                ? ""
                : "<pre style='margin-top:16px;padding:12px 16px;border-radius:10px;background:" +
                  (dark ? "#1f2430" : "#eef0f4") + ";color:" + (dark ? "#fca5a5" : "#b91c1c") +
                  ";font-size:12px;max-width:600px;white-space:pre-wrap;text-align:left;'>" +
                  WebUtility.HtmlEncode(errorDetail) + "</pre>";

            string html = "<!doctype html><html><head><meta charset='utf-8'><style>" +
                "body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;" +
                "font-family:'Segoe UI',system-ui,sans-serif;background:" + bg + ";color:" + fg + ";}" +
                ".box{text-align:center;padding:24px;}" +
                ".dot{width:40px;height:40px;margin:0 auto 16px;border-radius:12px;background:linear-gradient(135deg,#10b981,#0ea5e9);" +
                "box-shadow:0 8px 24px rgba(14,165,233,0.28);}" +
                "h2{margin:0 0 6px;font-size:16px;font-weight:600;}" +
                "p{margin:0;font-size:13px;color:" + sub + ";}" +
                "</style></head><body><div class='box'><div class='dot'></div>" +
                "<h2>" + WebUtility.HtmlEncode(titleZh) + "</h2>" +
                "<p>" + WebUtility.HtmlEncode(titleEn) + "</p>" +
                errHtml + "</div></body></html>";

            _webView.NavigateToString(html);
        }

        private async Task EnsureCoreAndNavigateAsync()
        {
            if (await IsCoreHealthyAsync())
            {
                _webView.CoreWebView2.Navigate(TargetAppUrl);
                return;
            }

            string spawnError;
            if (!TrySpawnLocalCoreServer(out spawnError))
            {
                ShowSplashScreen(
                    "无法启动 Tedcub 本地核心服务",
                    "Failed to launch Tedcub local core server",
                    spawnError
                );
                return;
            }

            for (int i = 0; i < 60; i++)
            {
                if (_isClosing) return;
                if (await IsCoreHealthyAsync())
                {
                    _webView.CoreWebView2.Navigate(TargetAppUrl);
                    return;
                }
                if (_spawnedServer != null && _spawnedServer.HasExited)
                {
                    string logPath = GetCoreLogPath();
                    string tail = ReadFileTail(logPath, 1200);
                    ShowSplashScreen(
                        "Tedcub 核心服务提前退出 (code=" + _spawnedServer.ExitCode + ")",
                        "Tedcub core server exited unexpectedly",
                        string.IsNullOrEmpty(tail) ? ("日志路径：" + logPath) : tail
                    );
                    return;
                }
                await Task.Delay(250);
            }

            ShowSplashScreen(
                "等待 Tedcub 本地核心服务超时",
                "Timed out waiting for http://127.0.0.1:" + _port,
                "请检查日志文件：" + GetCoreLogPath()
            );
        }

        private async Task<bool> IsCoreHealthyAsync()
        {
            try
            {
                using (HttpResponseMessage resp = await _http.GetAsync(HealthUrl))
                {
                    return resp.IsSuccessStatusCode;
                }
            }
            catch
            {
                return false;
            }
        }

        private static string GetCoreLogPath()
        {
            string logDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Tedcub",
                "logs"
            );
            Directory.CreateDirectory(logDir);
            return Path.Combine(logDir, "core.log");
        }

        private static string ReadFileTail(string filePath, int maxChars)
        {
            try
            {
                if (!File.Exists(filePath)) return "";
                string text = File.ReadAllText(filePath, Encoding.UTF8);
                if (text.Length <= maxChars) return text;
                return text.Substring(text.Length - maxChars);
            }
            catch
            {
                return "";
            }
        }

        private static bool HasServerEntry(string dir)
        {
            if (string.IsNullOrEmpty(dir)) return false;
            return File.Exists(Path.Combine(dir, "packages", "server", "dist", "server.mjs")) ||
                   File.Exists(Path.Combine(dir, "packages", "server", "src", "index.ts"));
        }

        private static string FindPrototypeRoot()
        {
            string envRoot = Environment.GetEnvironmentVariable("TEDCUB_PROTOTYPE_DIR");
            if (!string.IsNullOrWhiteSpace(envRoot) && HasServerEntry(envRoot.Trim()))
            {
                return Path.GetFullPath(envRoot.Trim());
            }

            string exeDir = AppDomain.CurrentDomain.BaseDirectory;
            string[] candidates = new string[]
            {
                Path.Combine(exeDir, "app"),
                exeDir,
                Path.GetFullPath(Path.Combine(exeDir, "..")),
                Path.GetFullPath(Path.Combine(exeDir, "..", "..")),
                Path.GetFullPath(Path.Combine(exeDir, "..", "..", ".."))
            };

            foreach (string c in candidates)
            {
                if (HasServerEntry(c)) return c;
            }
            return null;
        }

        private static string FindNodeBinary()
        {
            string envNode = Environment.GetEnvironmentVariable("TEDCUB_NODE_BIN");
            if (!string.IsNullOrWhiteSpace(envNode) && File.Exists(envNode.Trim()))
            {
                return envNode.Trim();
            }

            string exeDir = AppDomain.CurrentDomain.BaseDirectory;
            string bundled = Path.Combine(exeDir, "runtime", "node.exe");
            if (File.Exists(bundled)) return bundled;

            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string rawDir in pathEnv.Split(';'))
            {
                string dir = rawDir.Trim();
                if (string.IsNullOrEmpty(dir)) continue;
                try
                {
                    string candidate = Path.Combine(dir, "node.exe");
                    if (File.Exists(candidate)) return candidate;
                }
                catch { }
            }

            string[] fallbacks = new string[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".volta", "bin", "node.exe")
            };
            foreach (string fb in fallbacks)
            {
                if (!string.IsNullOrEmpty(fb) && File.Exists(fb)) return fb;
            }
            return null;
        }

        private bool TrySpawnLocalCoreServer(out string errorMessage)
        {
            errorMessage = null;
            string root = FindPrototypeRoot();
            if (string.IsNullOrEmpty(root))
            {
                errorMessage = "未找到 Tedcub 核心服务文件（packages\\server\\dist\\server.mjs）。请先运行 npm run build:server 与 npm run build:web。";
                return false;
            }

            string nodeBin = FindNodeBinary();
            if (string.IsNullOrEmpty(nodeBin))
            {
                errorMessage = "未检测到 Node.js 22+（node.exe）。请先安装 Node.js 22 或更高版本并确保已加入 PATH。";
                return false;
            }

            string serverDist = Path.Combine(root, "packages", "server", "dist", "server.mjs");
            string tsxCli = Path.Combine(root, "node_modules", "tsx", "dist", "cli.mjs");
            string serverSrc = Path.Combine(root, "packages", "server", "src", "index.ts");

            string args;
            if (File.Exists(serverDist))
            {
                args = "\"" + serverDist + "\"";
            }
            else if (File.Exists(tsxCli) && File.Exists(serverSrc))
            {
                args = "\"" + tsxCli + "\" \"" + serverSrc + "\"";
            }
            else
            {
                errorMessage = "未找到可用的服务入口文件。";
                return false;
            }

            string logPath = GetCoreLogPath();
            string appDataDir = Environment.GetEnvironmentVariable("TEDCUB_DATA_DIR");
            if (string.IsNullOrWhiteSpace(appDataDir))
            {
                appDataDir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
                    "Tedcub",
                    "data"
                );
            }
            Directory.CreateDirectory(appDataDir);

            try
            {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = nodeBin;
                psi.Arguments = args;
                psi.WorkingDirectory = root;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                psi.StandardOutputEncoding = Encoding.UTF8;
                psi.StandardErrorEncoding = Encoding.UTF8;

                psi.EnvironmentVariables["PORT"] = _port.ToString();
                psi.EnvironmentVariables["TEDCUB_DATA_DIR"] = appDataDir;
                if (string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("TEDCUB_USER_DOCUMENTS_DIR")))
                {
                    string docsDir = Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments);
                    if (!string.IsNullOrWhiteSpace(docsDir))
                    {
                        psi.EnvironmentVariables["TEDCUB_USER_DOCUMENTS_DIR"] = docsDir;
                    }
                }

                Process proc = new Process();
                proc.StartInfo = psi;
                proc.EnableRaisingEvents = true;

                object logLock = new object();
                File.WriteAllText(logPath, "[Tedcub Windows Shell] Starting core server at " + DateTime.Now.ToString("s") + Environment.NewLine, Encoding.UTF8);

                proc.OutputDataReceived += delegate(object s, DataReceivedEventArgs ev)
                {
                    if (ev.Data == null) return;
                    lock (logLock)
                    {
                        try { File.AppendAllText(logPath, ev.Data + Environment.NewLine, Encoding.UTF8); } catch { }
                    }
                };
                proc.ErrorDataReceived += delegate(object s, DataReceivedEventArgs ev)
                {
                    if (ev.Data == null) return;
                    lock (logLock)
                    {
                        try { File.AppendAllText(logPath, "[stderr] " + ev.Data + Environment.NewLine, Encoding.UTF8); } catch { }
                    }
                };

                proc.Start();
                try
                {
                    _serverJobHandle = NativeMethods.CreateKillOnCloseJob();
                    if (_serverJobHandle != IntPtr.Zero)
                    {
                        NativeMethods.AssignProcessToJobObject(_serverJobHandle, proc.Handle);
                    }
                }
                catch
                {
                    // Fallback to taskkill on FormClosing
                }
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                _spawnedServer = proc;
                return true;
            }
            catch (Exception ex)
            {
                errorMessage = "启动 Node.js 服务失败：" + ex.Message;
                return false;
            }
        }

        private void OnWebMessageReceived(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            Dictionary<string, object> msg = null;
            try
            {
                msg = _json.Deserialize<Dictionary<string, object>>(e.WebMessageAsJson);
            }
            catch
            {
                return;
            }
            if (msg == null) return;

            // Handle native file drop with WebView2 AdditionalObjects
            object typeObj;
            if (msg.TryGetValue("type", out typeObj))
            {
                string msgType = Convert.ToString(typeObj);
                if (string.Equals(msgType, "native-file-drop", StringComparison.Ordinal))
                {
                    HandleNativeFileDrop(e.AdditionalObjects);
                    return;
                }
                if (string.Equals(msgType, "bridge-error", StringComparison.Ordinal))
                {
                    object errMsgObj;
                    string errMsg = msg.TryGetValue("message", out errMsgObj) ? Convert.ToString(errMsgObj) : "unknown";
                    LogShell("WebView2 bridge script error: " + errMsg);
                    return;
                }
            }

            if (!msg.ContainsKey("id") || !msg.ContainsKey("method")) return;
            int id = Convert.ToInt32(msg["id"]);
            string method = Convert.ToString(msg["method"]) ?? "";
            Dictionary<string, object> args = msg.ContainsKey("args") && msg["args"] is Dictionary<string, object>
                ? (Dictionary<string, object>)msg["args"]
                : new Dictionary<string, object>();

            HandleBridgeInvoke(id, method, args);
        }

        private void HandleNativeFileDrop(IReadOnlyList<object> additionalObjects)
        {
            if (additionalObjects == null || additionalObjects.Count == 0) return;
            List<string> paths = new List<string>();
            foreach (object obj in additionalObjects)
            {
                CoreWebView2File file = obj as CoreWebView2File;
                if (file != null && !string.IsNullOrEmpty(file.Path))
                {
                    paths.Add(file.Path);
                }
            }
            List<Dictionary<string, object>> items = BuildLocalPathItems(paths, 12);
            if (items.Count == 0 || _webView.CoreWebView2 == null) return;

            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["items"] = items;
            string payloadJson = _json.Serialize(payload);
            _webView.CoreWebView2.ExecuteScriptAsync(
                "window.dispatchEvent(new CustomEvent('tedcub:native-file-drop', { detail: " + payloadJson + " }));"
            );
        }

        private void HandleBridgeInvoke(int id, string method, Dictionary<string, object> args)
        {
            try
            {
                switch (method)
                {
                    case "getShellInfo":
                    {
                        Dictionary<string, object> info = new Dictionary<string, object>();
                        info["platform"] = "windows";
                        info["isNativeDesktop"] = true;
                        info["framelessTitlebar"] = false;
                        info["appVersion"] = _appVersion;
                        info["appBuild"] = _appBuild;
                        info["appPath"] = Application.ExecutablePath;
                        ResolveBridge(id, true, info);
                        return;
                    }
                    case "pickDirectory":
                    {
                        string prompt = GetStringArg(args, "prompt");
                        using (FolderBrowserDialog dlg = new FolderBrowserDialog())
                        {
                            dlg.Description = string.IsNullOrEmpty(prompt) ? "选择工作目录" : prompt;
                            dlg.ShowNewFolderButton = true;
                            DialogResult res = dlg.ShowDialog(this);
                            ResolveBridge(id, true, res == DialogResult.OK ? dlg.SelectedPath : null);
                        }
                        return;
                    }
                    case "pickLocalPaths":
                    {
                        string prompt = GetStringArg(args, "prompt");
                        using (OpenFileDialog dlg = new OpenFileDialog())
                        {
                            dlg.Title = string.IsNullOrEmpty(prompt) ? "选择本地文件" : prompt;
                            dlg.Multiselect = true;
                            dlg.CheckFileExists = true;
                            dlg.Filter = "所有文件 (*.*)|*.*";
                            DialogResult res = dlg.ShowDialog(this);
                            if (res == DialogResult.OK && dlg.FileNames != null && dlg.FileNames.Length > 0)
                            {
                                ResolveBridge(id, true, BuildLocalPathItems(dlg.FileNames, 12));
                            }
                            else
                            {
                                ResolveBridge(id, true, new List<object>());
                            }
                        }
                        return;
                    }
                    case "checkOsPermissions":
                    case "requestFolderPermissions":
                    {
                        ResolveBridge(id, true, new List<object>());
                        return;
                    }
                    case "openPermissionAssistant":
                    case "guideFullDiskAccess":
                    {
                        Dictionary<string, object> res = new Dictionary<string, object>();
                        res["openedSettings"] = false;
                        res["revealedApp"] = false;
                        res["appPath"] = Application.ExecutablePath;
                        ResolveBridge(id, true, res);
                        return;
                    }
                    case "installToApplications":
                    {
                        Dictionary<string, object> res = new Dictionary<string, object>();
                        res["ok"] = false;
                        res["targetPath"] = Application.ExecutablePath;
                        res["relaunched"] = false;
                        res["error"] = "Windows 版本为绿色便携桌面程序，无需安装到 macOS 应用程序目录。";
                        ResolveBridge(id, true, res);
                        return;
                    }
                    case "openSystemPrivacy":
                    {
                        ResolveBridge(id, false, false);
                        return;
                    }
                    case "revealInFileManager":
                    {
                        string targetPath = GetStringArg(args, "targetPath");
                        bool ok = RevealPathInExplorer(targetPath);
                        ResolveBridge(id, true, ok);
                        return;
                    }
                    case "revealAppBundle":
                    {
                        bool ok = RevealPathInExplorer(Application.ExecutablePath);
                        ResolveBridge(id, true, ok);
                        return;
                    }
                    case "getSystemAppearance":
                    {
                        string current = GetSystemAppearance();
                        _lastSystemAppearance = current;
                        ResolveBridge(id, true, current);
                        return;
                    }
                    case "setAppearance":
                    {
                        string mode = GetStringArg(args, "mode");
                        if (mode != "light" && mode != "dark") mode = "system";
                        _appearanceMode = mode;
                        string resolved = mode == "system" ? GetSystemAppearance() : mode;
                        ApplyFormAppearance(resolved);
                        ResolveBridge(id, true, resolved);
                        return;
                    }
                    default:
                    {
                        ResolveBridge(id, false, "Unsupported bridge method: " + method);
                        return;
                    }
                }
            }
            catch (Exception ex)
            {
                LogShell("Bridge invoke failed [" + method + "]: " + ex);
                ResolveBridge(id, false, ex.Message);
            }
        }

        private void ResolveBridge(int id, bool ok, object payload)
        {
            if (_webView.CoreWebView2 == null) return;
            string payloadJson = _json.Serialize(payload);
            string js = "window.__tedcubBridgeResolve(" + id + "," + (ok ? "true" : "false") + "," + payloadJson + ");";
            _webView.CoreWebView2.ExecuteScriptAsync(js);
        }

        private static string GetStringArg(Dictionary<string, object> args, string key)
        {
            object val;
            if (args != null && args.TryGetValue(key, out val) && val != null)
            {
                return Convert.ToString(val);
            }
            return "";
        }

        private static bool RevealPathInExplorer(string targetPath)
        {
            if (string.IsNullOrWhiteSpace(targetPath)) return false;
            try
            {
                string full = Path.GetFullPath(targetPath.Trim());
                if (Directory.Exists(full))
                {
                    Process.Start("explorer.exe", "\"" + full + "\"");
                    return true;
                }
                if (File.Exists(full))
                {
                    Process.Start("explorer.exe", "/select,\"" + full + "\"");
                    return true;
                }
                string parent = Path.GetDirectoryName(full);
                if (!string.IsNullOrEmpty(parent) && Directory.Exists(parent))
                {
                    Process.Start("explorer.exe", "\"" + parent + "\"");
                    return true;
                }
                return false;
            }
            catch
            {
                return false;
            }
        }

        private static bool IsImageExt(string ext)
        {
            foreach (string e in ImageExtensions)
            {
                if (string.Equals(e, ext, StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        }

        private static string InferMimeType(string ext, bool isDir)
        {
            if (isDir) return "inode/directory";
            switch (ext.ToLowerInvariant())
            {
                case "png": return "image/png";
                case "jpg":
                case "jpeg": return "image/jpeg";
                case "gif": return "image/gif";
                case "webp": return "image/webp";
                case "bmp": return "image/bmp";
                case "ico": return "image/x-icon";
                case "svg": return "image/svg+xml";
                case "pdf": return "application/pdf";
                case "md":
                case "markdown": return "text/markdown";
                case "txt":
                case "log": return "text/plain";
                case "json": return "application/json";
                case "mp4": return "video/mp4";
                case "mov": return "video/quicktime";
                case "mp3": return "audio/mpeg";
                case "m4a": return "audio/mp4";
                case "wav": return "audio/wav";
                default: return "application/octet-stream";
            }
        }

        private static List<Dictionary<string, object>> BuildLocalPathItems(IEnumerable<string> rawPaths, int limit)
        {
            List<Dictionary<string, object>> items = new List<Dictionary<string, object>>();
            HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            foreach (string raw in rawPaths)
            {
                if (string.IsNullOrWhiteSpace(raw)) continue;
                string full;
                try { full = Path.GetFullPath(raw.Trim()); }
                catch { continue; }

                if (seen.Contains(full)) continue;
                bool isDir = Directory.Exists(full);
                bool isFile = !isDir && File.Exists(full);
                if (!isDir && !isFile) continue;

                seen.Add(full);
                string ext = isDir ? "" : Path.GetExtension(full).TrimStart('.').ToLowerInvariant();
                string kind = isDir ? "folder" : (IsImageExt(ext) ? "image" : "file");
                long size = 0;
                if (isFile)
                {
                    try { size = new FileInfo(full).Length; } catch { size = 0; }
                }
                string name = Path.GetFileName(full.TrimEnd('\\', '/'));
                if (string.IsNullOrEmpty(name)) name = full;

                Dictionary<string, object> item = new Dictionary<string, object>();
                item["path"] = full;
                item["name"] = name;
                item["kind"] = kind;
                item["size"] = size;
                item["mimeType"] = InferMimeType(ext, isDir);
                items.Add(item);

                if (items.Count >= limit) break;
            }
            return items;
        }

        private void OnFormClosing(object sender, FormClosingEventArgs e)
        {
            _isClosing = true;
            SystemEvents.UserPreferenceChanged -= OnSystemPreferenceChanged;
            TerminateSpawnedServer();
        }

        private void TerminateSpawnedServer()
        {
            Process proc = _spawnedServer;
            _spawnedServer = null;
            if (_serverJobHandle != IntPtr.Zero)
            {
                try { NativeMethods.CloseHandle(_serverJobHandle); } catch { }
                _serverJobHandle = IntPtr.Zero;
            }
            if (proc == null) return;
            try
            {
                if (!proc.HasExited)
                {
                    ProcessStartInfo psi = new ProcessStartInfo("taskkill", "/PID " + proc.Id + " /T /F");
                    psi.CreateNoWindow = true;
                    psi.UseShellExecute = false;
                    using (Process tk = Process.Start(psi))
                    {
                        if (tk != null) tk.WaitForExit(3000);
                    }
                }
            }
            catch
            {
                try { if (!proc.HasExited) proc.Kill(); } catch { }
            }
            finally
            {
                try { proc.Dispose(); } catch { }
            }
        }
    }

    internal static class Program
    {
        private const string AppVersion = "__TEDCUB_VERSION__";
        private const string AppBuild = "__TEDCUB_BUILD__";

        [STAThread]
        private static void Main()
        {
            NativeMethods.EnableDpiAwareness();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new TedcubMainForm(AppVersion, AppBuild));
        }
    }
}
