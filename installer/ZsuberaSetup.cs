// Copyright 2026 The Zsubera Authors
// Zsubera 0.30.3 per-user installer (no administrator rights required).
// The installer binary is a small stub with the portable release zip (plus the
// launcher and uninstaller) appended, followed by a 32-byte footer:
// magic "ZSUBERASETUP0001" + int64 payload offset + int64 payload size.
// It extracts the payload into the chosen install directory, grants the
// AppContainer ACLs once, registers an uninstall entry and creates shortcuts.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

static class SetupCore
{
    public const string AppName = "Zsubera";
    public const string AppVersion = "0.30.3";
    public const string Publisher = "Zsubera";
    public const string Magic = "ZSUBERASETUP0001";
    public const string RegPath = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\Zsubera";

    public static string DefaultDir()
    {
        return Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            @"Programs\Zsubera");
    }

    public static string FormatSize(long bytes)
    {
        double mb = bytes / (1024.0 * 1024.0);
        return mb.ToString("0.0") + " MB";
    }

    // Read-only, seekable window over the appended zip payload inside this
    // executable. Reading directly from the Setup.exe avoids copying the whole
    // ~400 MB payload to %TEMP% before extraction (0.30.1).
    sealed class BoundedReadStream : Stream
    {
        readonly FileStream inner;
        readonly long start;
        readonly long length;
        long pos;

        public BoundedReadStream(string path, long start, long length)
        {
            this.start = start;
            this.length = length;
            inner = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        }

        public override bool CanRead { get { return true; } }
        public override bool CanSeek { get { return true; } }
        public override bool CanWrite { get { return false; } }
        public override long Length { get { return length; } }
        public override long Position
        {
            get { return pos; }
            set { pos = Math.Max(0, Math.Min(length, value)); }
        }

        public override int Read(byte[] buffer, int offset, int count)
        {
            if (pos >= length || count <= 0) return 0;
            int want = (int)Math.Min(count, length - pos);
            inner.Position = start + pos;
            int n = inner.Read(buffer, offset, want);
            pos += n;
            return n;
        }

        public override long Seek(long offset, SeekOrigin origin)
        {
            long next = pos;
            if (origin == SeekOrigin.Begin) next = offset;
            else if (origin == SeekOrigin.Current) next = pos + offset;
            else if (origin == SeekOrigin.End) next = length + offset;
            pos = Math.Max(0, Math.Min(length, next));
            return pos;
        }

        public override void Flush() { }
        public override void SetLength(long value) { throw new NotSupportedException(); }
        public override void Write(byte[] buffer, int offset, int count) { throw new NotSupportedException(); }

        protected override void Dispose(bool disposing)
        {
            if (disposing) inner.Dispose();
            base.Dispose(disposing);
        }
    }

    static void ReadExact(Stream s, byte[] buf, int count)
    {
        int got = 0;
        while (got < count)
        {
            int n = s.Read(buf, got, count - got);
            if (n <= 0) throw new EndOfStreamException("unexpected end of installer payload");
            got += n;
        }
    }

    // Locates the appended zip payload inside this executable.
    static void GetPayloadRange(out long offset, out long size)
    {
        string self = Application.ExecutablePath;
        using (FileStream fs = new FileStream(self, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            if (fs.Length < 64) throw new InvalidDataException("安装包已损坏（文件过小）。");
            fs.Seek(-32, SeekOrigin.End);
            byte[] footer = new byte[32];
            ReadExact(fs, footer, 32);
            string magic = Encoding.ASCII.GetString(footer, 0, 16);
            if (magic != Magic) throw new InvalidDataException("安装包已损坏（找不到载荷标记）。");
            offset = BitConverter.ToInt64(footer, 16);
            size = BitConverter.ToInt64(footer, 24);
            if (offset <= 0 || size <= 0 || offset + size > fs.Length)
                throw new InvalidDataException("安装包已损坏（载荷大小无效）。");
        }
    }

    static BoundedReadStream OpenPayloadStream()
    {
        long offset, size;
        GetPayloadRange(out offset, out size);
        return new BoundedReadStream(Application.ExecutablePath, offset, size);
    }

    // Waits for running Zsubera/chrome processes from targetDir to exit so
    // files are never overwritten while still locked (0.30.1; the updater
    // helper may start Setup while old child processes are still shutting down).
    static void WaitForTargetProcessesToExit(string targetDir, int timeoutMs)
    {
        string root = targetDir.TrimEnd('\\') + "\\";
        DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        string[] names = new string[] { "chrome", "Zsubera" };
        while (DateTime.UtcNow < deadline)
        {
            bool any = false;
            foreach (string name in names)
            {
                foreach (Process p in Process.GetProcessesByName(name))
                {
                    try
                    {
                        if (p.Id == Process.GetCurrentProcess().Id) continue;
                        string path = p.MainModule != null ? p.MainModule.FileName : null;
                        if (!string.IsNullOrEmpty(path) &&
                            path.StartsWith(root, StringComparison.OrdinalIgnoreCase))
                        {
                            any = true;
                            break;
                        }
                    }
                    catch { }
                    finally { try { p.Dispose(); } catch { } }
                }
                if (any) break;
            }
            if (!any) return;
            Thread.Sleep(200);
        }
    }

    static void RunHidden(string exe, string args, int timeoutMs)
    {
        try
        {
            ProcessStartInfo psi = new ProcessStartInfo(exe, args);
            psi.CreateNoWindow = true;
            psi.UseShellExecute = false;
            psi.WindowStyle = ProcessWindowStyle.Hidden;
            Process p = Process.Start(psi);
            if (p != null) p.WaitForExit(timeoutMs);
        }
        catch
        {
        }
    }

    static void CreateShortcut(string lnkPath, string target, string workDir, string icon)
    {
        Type shellType = Type.GetTypeFromProgID("WScript.Shell");
        if (shellType == null) return;
        dynamic shell = Activator.CreateInstance(shellType);
        dynamic sc = shell.CreateShortcut(lnkPath);
        sc.TargetPath = target;
        sc.WorkingDirectory = workDir;
        sc.IconLocation = icon;
        sc.Description = "Zsubera AI 浏览器";
        sc.Save();
    }

    // Extracts the bundled zip into targetDir and completes installation.
    // progress(percent, statusText) is called from the calling thread.
    // 0.30.1: reads the payload directly from Setup.exe (no temp copy), skips
    // unchanged files (same size + timestamp) on updates, skips the recursive
    // icacls pass once the inheritable ACL marker exists, and retries files
    // that are still briefly locked while old browser processes exit.
    public static void Install(string targetDir, bool createShortcuts,
                               Action<int, string> progress)
    {
        targetDir = Path.GetFullPath(targetDir.Trim());
        if (targetDir.Length <= 3 || targetDir.EndsWith(":\\"))
            throw new InvalidOperationException("安装目录无效：" + targetDir);
        if (!Directory.Exists(targetDir)) Directory.CreateDirectory(targetDir);
        WaitForTargetProcessesToExit(targetDir, 15000);

        if (progress != null) progress(2, "正在准备安装载荷…");
        long totalUncompressed = 0;
        using (BoundedReadStream payload = OpenPayloadStream())
        using (ZipArchive zip = new ZipArchive(payload, ZipArchiveMode.Read))
        {
            foreach (ZipArchiveEntry e in zip.Entries) totalUncompressed += e.Length;
        }

        if (progress != null)
            progress(10, "正在更新 " + FormatSize(totalUncompressed) + " 的程序文件（仅写入有变化的文件，首次安装约需 1 分钟）…");

        long doneBytes = 0;
        long writtenBytes = 0;
        int skippedFiles = 0;
        int lastPercent = -1;
        byte[] buf = new byte[1024 * 1024];
        using (BoundedReadStream payload = OpenPayloadStream())
        using (ZipArchive zip = new ZipArchive(payload, ZipArchiveMode.Read))
        {
            foreach (ZipArchiveEntry e in zip.Entries)
            {
                string name = e.FullName.Replace('\\', '/');
                // Strip any top-level "Zsubera-<version>-win64/" release
                // folder inside the zip so version bumps need no rebuild.
                string rel = name;
                int slash = name.IndexOf('/');
                if (slash > 0)
                {
                    string first = name.Substring(0, slash);
                    if (first.StartsWith("Zsubera-", StringComparison.OrdinalIgnoreCase) &&
                        first.EndsWith("-win64", StringComparison.OrdinalIgnoreCase))
                    {
                        rel = name.Substring(slash + 1);
                    }
                }
                rel = rel.Replace('/', Path.DirectorySeparatorChar);
                if (rel.Length == 0) continue;
                string dest = Path.GetFullPath(Path.Combine(targetDir, rel));
                string rootFull = targetDir.TrimEnd('\\') + "\\";
                if (!dest.StartsWith(rootFull, StringComparison.OrdinalIgnoreCase))
                    continue; // ignore unsafe entries
                bool isDir = name.EndsWith("/");
                if (isDir)
                {
                    Directory.CreateDirectory(dest);
                    continue;
                }
                string parent = Path.GetDirectoryName(dest);
                if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);

                // Incremental update: unchanged files (same size and 2s-granular
                // zip timestamp) are left untouched; small version updates then
                // write only the changed binaries/resources.
                try
                {
                    FileInfo existing = new FileInfo(dest);
                    if (existing.Exists && existing.Length == e.Length &&
                        Math.Abs((existing.LastWriteTimeUtc - e.LastWriteTime.UtcDateTime).TotalSeconds) <= 3.0)
                    {
                        doneBytes += e.Length;
                        skippedFiles++;
                        if (progress != null && totalUncompressed > 0)
                        {
                            int pct = 10 + (int)(80.0 * doneBytes / totalUncompressed);
                            if (pct > 90) pct = 90;
                            if (pct != lastPercent)
                            {
                                lastPercent = pct;
                                progress(pct, "正在更新程序文件（跳过未变化文件 " + FormatSize(doneBytes) + " / " + FormatSize(totalUncompressed) + "）…");
                            }
                        }
                        continue;
                    }
                }
                catch { }

                int attempts = 0;
                while (true)
                {
                    try
                    {
                        using (Stream inStream = e.Open())
                        using (FileStream outFs = new FileStream(dest, FileMode.Create, FileAccess.Write, FileShare.None))
                        {
                            int n;
                            while ((n = inStream.Read(buf, 0, buf.Length)) > 0)
                            {
                                outFs.Write(buf, 0, n);
                                doneBytes += n;
                                writtenBytes += n;
                                if (progress != null && totalUncompressed > 0)
                                {
                                    int pct = 10 + (int)(80.0 * doneBytes / totalUncompressed);
                                    if (pct > 90) pct = 90;
                                    if (pct != lastPercent)
                                    {
                                        lastPercent = pct;
                                        progress(pct, "正在更新程序文件… " + FormatSize(doneBytes) + " / " + FormatSize(totalUncompressed));
                                    }
                                }
                            }
                        }
                        break;
                    }
                    catch (IOException)
                    {
                        if (++attempts >= 8) throw;
                        Thread.Sleep(300);
                    }
                }
                try { File.SetLastWriteTimeUtc(dest, e.LastWriteTime.UtcDateTime); } catch { }
            }
        }

        // The first install granted inheritable (OI)(CI) ACLs on targetDir, so
        // new files inherit them; skip the expensive recursive icacls pass on
        // updates when the marker already exists (0.30.1).
        string aclMarker = Path.Combine(targetDir, ".zsubera-acl-ok");
        if (!File.Exists(aclMarker))
        {
            if (progress != null) progress(92, "正在配置本地沙箱运行权限…");
            RunHidden("icacls.exe",
                "\"" + targetDir + "\" /grant \"*S-1-15-2-1:(OI)(CI)(RX)\" " +
                "\"*S-1-15-2-2:(OI)(CI)(RX)\" /T /C /Q", 180000);
            try { File.WriteAllText(aclMarker, "ok"); } catch { }
        }

        if (progress != null) progress(96, "正在创建快捷方式并登记卸载信息…");
        try
        {
            using (RegistryKey key = Registry.CurrentUser.CreateSubKey(RegPath))
            {
                if (key != null)
                {
                    key.SetValue("DisplayName", "Zsubera " + AppVersion);
                    key.SetValue("DisplayVersion", AppVersion);
                    key.SetValue("Publisher", Publisher);
                    key.SetValue("InstallLocation", targetDir);
                    key.SetValue("DisplayIcon", Path.Combine(targetDir, "chrome.exe"));
                    key.SetValue("UninstallString", "\"" + Path.Combine(targetDir, "uninstall.exe") + "\"");
                    key.SetValue("NoModify", 1, RegistryValueKind.DWord);
                    key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                    key.SetValue("EstimatedSize", (int)Math.Min(int.MaxValue, totalUncompressed / 1024), RegistryValueKind.DWord);
                }
            }
        }
        catch { }

        if (createShortcuts)
        {
            string launcher = Path.Combine(targetDir, "Zsubera.exe");
            string icon = Path.Combine(targetDir, "chrome.exe") + ",0";
            try
            {
                CreateShortcut(Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
                    "Zsubera.lnk"), launcher, targetDir, icon);
            }
            catch { }
            try
            {
                CreateShortcut(Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.Programs),
                    "Zsubera.lnk"), launcher, targetDir, icon);
            }
            catch { }
        }

        if (progress != null)
        {
            string note = skippedFiles > 0 ? "（跳过未变化 " + FormatSize(Math.Max(0, doneBytes - writtenBytes)) + "）" : "";
            progress(100, "安装完成" + note);
        }
    }

}

class SetupForm : Form
{
    TextBox dirBox;
    Button browseBtn;
    CheckBox desktopChk;
    CheckBox startMenuChk;
    ProgressBar bar;
    Label statusLabel;
    Button installBtn;
    Button cancelBtn;
    CheckBox launchChk;
    Label titleLabel;
    Label descLabel;
    Label noteLabel;

    bool installing = false;
    bool installed = false;
    string installedDir = "";

    public SetupForm()
    {
        Text = "Zsubera " + SetupCore.AppVersion + " 安装程序";
        ClientSize = new Size(600, 430);
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        Font = new Font("Microsoft YaHei UI", 9f);
        BackColor = Color.FromArgb(250, 250, 248);

        titleLabel = new Label();
        titleLabel.Text = "安装 Zsubera " + SetupCore.AppVersion + "（AI 浏览器）";
        titleLabel.Font = new Font("Microsoft YaHei UI", 14f, FontStyle.Bold);
        titleLabel.SetBounds(24, 20, 550, 32);
        Controls.Add(titleLabel);

        descLabel = new Label();
        descLabel.Text = "面向个人的 AI 浏览器：工具栏常驻 Z 入口，右下角悬浮 AI 面板不挤占页面，\r\n" +
                         "支持网页读取、填写与点击（受本机安全策略与确认卡片保护）。";
        descLabel.SetBounds(24, 58, 550, 42);
        Controls.Add(descLabel);

        Label dirLabel = new Label();
        dirLabel.Text = "安装目录（建议保持默认，安装到当前用户目录，无需管理员权限）：";
        dirLabel.SetBounds(24, 112, 550, 20);
        Controls.Add(dirLabel);

        dirBox = new TextBox();
        dirBox.Text = SetupCore.DefaultDir();
        dirBox.SetBounds(24, 136, 458, 26);
        Controls.Add(dirBox);

        browseBtn = new Button();
        browseBtn.Text = "浏览…";
        browseBtn.SetBounds(490, 135, 86, 28);
        Controls.Add(browseBtn);
        browseBtn.Click += delegate
        {
            using (FolderBrowserDialog dlg = new FolderBrowserDialog())
            {
                dlg.Description = "选择 Zsubera 的安装目录";
                if (Directory.Exists(dirBox.Text)) dlg.SelectedPath = dirBox.Text;
                if (dlg.ShowDialog(this) == DialogResult.OK)
                {
                    string sel = dlg.SelectedPath;
                    if (!sel.EndsWith("Zsubera", StringComparison.OrdinalIgnoreCase))
                        sel = Path.Combine(sel, "Zsubera");
                    dirBox.Text = sel;
                }
            }
        };

        desktopChk = new CheckBox();
        desktopChk.Text = "创建桌面快捷方式";
        desktopChk.Checked = true;
        desktopChk.SetBounds(24, 176, 240, 24);
        Controls.Add(desktopChk);

        startMenuChk = new CheckBox();
        startMenuChk.Text = "创建开始菜单快捷方式";
        startMenuChk.Checked = true;
        startMenuChk.SetBounds(280, 176, 260, 24);
        Controls.Add(startMenuChk);

        noteLabel = new Label();
        noteLabel.ForeColor = Color.FromArgb(110, 110, 110);
        noteLabel.Text = "· 首次启动会打开新标签页，约 30 秒完成模型配置引导（支持 DeepSeek 等 OpenAI 兼容接口）。\r\n" +
                         "· 安装包未做代码签名，若出现 SmartScreen 提示请选择「更多信息 → 仍要运行」。\r\n" +
                         "· 卸载：Windows 设置 → 应用 → 已安装的应用 → Zsubera，或运行安装目录下的 uninstall.exe。";
        noteLabel.SetBounds(24, 214, 552, 66);
        Controls.Add(noteLabel);

        bar = new ProgressBar();
        bar.SetBounds(24, 292, 552, 20);
        bar.Minimum = 0;
        bar.Maximum = 100;
        Controls.Add(bar);

        statusLabel = new Label();
        statusLabel.Text = "准备就绪，点击「立即安装」。";
        statusLabel.AutoEllipsis = true;
        statusLabel.SetBounds(24, 318, 552, 22);
        Controls.Add(statusLabel);

        launchChk = new CheckBox();
        launchChk.Text = "安装完成后立即启动 Zsubera";
        launchChk.Checked = true;
        launchChk.Visible = false;
        launchChk.SetBounds(24, 350, 300, 24);
        Controls.Add(launchChk);

        installBtn = new Button();
        installBtn.Text = "立即安装";
        installBtn.SetBounds(384, 378, 100, 34);
        Controls.Add(installBtn);

        cancelBtn = new Button();
        cancelBtn.Text = "取消";
        cancelBtn.SetBounds(492, 378, 84, 34);
        Controls.Add(cancelBtn);

        installBtn.Click += OnInstallClick;
        cancelBtn.Click += delegate { Close(); };
    }

    void OnInstallClick(object sender, EventArgs e)
    {
        if (installed)
        {
            string launchDir = installedDir;
            bool launch = launchChk.Checked;
            Close();
            if (launch)
            {
                try
                {
                    ProcessStartInfo psi = new ProcessStartInfo(Path.Combine(launchDir, "Zsubera.exe"));
                    psi.WorkingDirectory = launchDir;
                    psi.UseShellExecute = true;
                    Process.Start(psi);
                }
                catch (Exception ex)
                {
                    MessageBox.Show(this, "启动 Zsubera 失败：" + ex.Message, "Zsubera",
                                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
                }
            }
            return;
        }
        if (installing) return;
        string target = dirBox.Text.Trim();
        if (target.Length == 0)
        {
            MessageBox.Show(this, "请填写安装目录。", "Zsubera", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        try
        {
            target = Path.GetFullPath(target);
        }
        catch
        {
            MessageBox.Show(this, "安装目录无效。", "Zsubera", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        try
        {
            Directory.CreateDirectory(target);
            string probe = Path.Combine(target, ".zsubera-write-test-" + Guid.NewGuid().ToString("N"));
            File.WriteAllText(probe, "ok");
            File.Delete(probe);
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, "无法写入安装目录：\r\n" + target + "\r\n\r\n" + ex.Message +
                            "\r\n\r\n请换一个可写目录，或以管理员身份运行安装程序。", "Zsubera",
                            MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        installing = true;
        installBtn.Enabled = false;
        cancelBtn.Enabled = false;
        browseBtn.Enabled = false;
        dirBox.Enabled = false;
        desktopChk.Enabled = false;
        startMenuChk.Enabled = false;
        bar.Value = 0;
        statusLabel.Text = "正在安装…";
        bool shortcuts = desktopChk.Checked || startMenuChk.Checked;
        string dir = target;

        Thread worker = new Thread(delegate()
        {
            string error = null;
            try
            {
                SetupCore.Install(dir, shortcuts, delegate(int pct, string text)
                {
                    try
                    {
                        BeginInvoke((Action)delegate
                        {
                            int v = Math.Max(0, Math.Min(100, pct));
                            bar.Value = v;
                            statusLabel.Text = text;
                        });
                    }
                    catch { }
                });
            }
            catch (Exception ex)
            {
                error = ex.Message;
            }
            try
            {
                BeginInvoke((Action)delegate { OnInstallFinished(dir, error); });
            }
            catch { }
        });
        worker.IsBackground = true;
        worker.Start();
    }

    void OnInstallFinished(string dir, string error)
    {
        installing = false;
        if (error != null)
        {
            installBtn.Enabled = true;
            cancelBtn.Enabled = true;
            browseBtn.Enabled = true;
            dirBox.Enabled = true;
            desktopChk.Enabled = true;
            startMenuChk.Enabled = true;
            statusLabel.Text = "安装失败：" + error;
            MessageBox.Show(this,
                "安装失败：\r\n" + error +
                "\r\n\r\n若 Zsubera 正在运行，请先关闭所有 Zsubera 窗口后重试；也可以换一个安装目录。",
                "Zsubera 安装程序", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        installed = true;
        installedDir = dir;
        bar.Value = 100;
        statusLabel.Text = "安装完成！程序位于：" + dir;
        installBtn.Text = "完成";
        installBtn.Enabled = true;
        cancelBtn.Visible = false;
        launchChk.Visible = true;
        titleLabel.Text = "Zsubera " + SetupCore.AppVersion + " 已安装";
        descLabel.Text = "桌面和开始菜单快捷方式已创建。点击「完成」即可开始使用；\r\n首次启动会进入模型配置引导（约 30 秒）。";
    }
}

static class SetupProgram
{
    [STAThread]
    static int Main(string[] args)
    {
        bool silent = false;
        bool skipShortcuts = false;
        bool noLaunch = false;
        string dir = null;
        foreach (string a in args)
        {
            if (a.Equals("/S", StringComparison.OrdinalIgnoreCase)) silent = true;
            else if (a.Equals("/SKIPSHORTCUTS", StringComparison.OrdinalIgnoreCase)) skipShortcuts = true;
            else if (a.Equals("/NOLAUNCH", StringComparison.OrdinalIgnoreCase)) noLaunch = true;
            else if (a.StartsWith("/DIR=", StringComparison.OrdinalIgnoreCase)) dir = a.Substring(5).Trim('"');
        }
        if (silent)
        {
            try { Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.BelowNormal; } catch { }
            try
            {
                string target = (dir == null || dir.Length == 0) ? SetupCore.DefaultDir() : dir;
                SetupCore.Install(target, !skipShortcuts, null);
                return 0;
            }
            catch (Exception ex)
            {
                try
                {
                    File.WriteAllText(Path.Combine(Path.GetTempPath(), "zsubera-setup-error.log"),
                                      DateTime.Now.ToString("s") + "\r\n" + ex.ToString());
                }
                catch { }
                Console.Error.WriteLine(ex.ToString());
                return 1;
            }
        }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new SetupForm());
        return 0;
    }
}
