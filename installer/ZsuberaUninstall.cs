// Copyright 2026 The Zsubera Authors
// Per-user uninstaller for Zsubera (no administrator rights required).
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Windows.Forms;
using Microsoft.Win32;

static class ZsuberaUninstall
{
    const string RegPath = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\Zsubera";

    static string InstallDir()
    {
        return AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
    }

    static void RemoveShortcuts()
    {
        try
        {
            string desktop = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
                "Zsubera.lnk");
            if (File.Exists(desktop)) File.Delete(desktop);
        }
        catch { }
        try
        {
            string startMenu = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.Programs),
                "Zsubera.lnk");
            if (File.Exists(startMenu)) File.Delete(startMenu);
        }
        catch { }
    }

    static void RemoveRegistry()
    {
        try
        {
            Registry.CurrentUser.DeleteSubKeyTree(RegPath, false);
        }
        catch { }
    }

    // Deletes all program files except UserData (kept when keepUserData) and
    // this running uninstaller, then schedules the rest via cmd after exit.
    static void RemoveFiles(string dir, bool removeUserData)
    {
        string self = Path.GetFullPath(Application.ExecutablePath);
        string userData = Path.Combine(dir, "UserData");
        foreach (string entry in Directory.GetFileSystemEntries(dir))
        {
            string full = Path.GetFullPath(entry);
            if (string.Equals(full, self, StringComparison.OrdinalIgnoreCase)) continue;
            if (string.Equals(full, userData, StringComparison.OrdinalIgnoreCase)) continue;
            try
            {
                if (Directory.Exists(full)) Directory.Delete(full, true);
                else File.Delete(full);
            }
            catch { }
        }
        if (Directory.Exists(userData))
        {
            if (removeUserData)
            {
                try { Directory.Delete(userData, true); } catch { }
            }
            else
            {
                // Keep the folder marker so the cleanup batch does not remove
                // data by accident; rmdir (no /s) will leave a non-empty dir.
            }
        }
        string selfName = Path.GetFileName(self);
        string tempBat = Path.Combine(Path.GetTempPath(),
            "zsubera-uninstall-" + Guid.NewGuid().ToString("N") + ".cmd");
        string script =
            "@echo off\r\n" +
            "timeout /t 2 /nobreak >nul\r\n" +
            "del /f /q \"" + self + "\" >nul 2>&1\r\n" +
            (removeUserData
                ? "rmdir /s /q \"" + dir + "\" >nul 2>&1\r\n"
                : "rmdir \"" + dir + "\" >nul 2>&1\r\n") +
            "del /f /q \"%~f0\" >nul 2>&1\r\n";
        try
        {
            File.WriteAllText(tempBat, script);
            ProcessStartInfo psi = new ProcessStartInfo("cmd.exe", "/c \"" + tempBat + "\"");
            psi.CreateNoWindow = true;
            psi.UseShellExecute = false;
            psi.WindowStyle = ProcessWindowStyle.Hidden;
            Process.Start(psi);
        }
        catch { }
    }

    [STAThread]
    static int Main(string[] args)
    {
        string dir = InstallDir();
        bool silent = false;
        bool removeData = false;
        foreach (string a in args)
        {
            if (a.Equals("/S", StringComparison.OrdinalIgnoreCase)) silent = true;
            if (a.Equals("/REMOVEDATA", StringComparison.OrdinalIgnoreCase)) removeData = true;
        }
        if (silent)
        {
            RemoveShortcuts();
            RemoveRegistry();
            RemoveFiles(dir, removeData);
            return 0;
        }

        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Form form = new Form();
        form.Text = "卸载 Zsubera";
        form.ClientSize = new Size(480, 230);
        form.FormBorderStyle = FormBorderStyle.FixedDialog;
        form.MaximizeBox = false;
        form.MinimizeBox = false;
        form.StartPosition = FormStartPosition.CenterScreen;
        form.Font = new Font("Microsoft YaHei UI", 9f);

        Label title = new Label();
        title.Text = "卸载 Zsubera 0.30.10";
        title.Font = new Font("Microsoft YaHei UI", 12f, FontStyle.Bold);
        title.SetBounds(20, 16, 430, 28);
        form.Controls.Add(title);

        Label info = new Label();
        info.Text = "将从 " + dir + " 删除 Zsubera 的程序文件，并移除桌面/开始菜单快捷方式。";
        info.SetBounds(20, 52, 440, 40);
        form.Controls.Add(info);

        CheckBox keepData = new CheckBox();
        keepData.Text = "同时删除用户数据 UserData（浏览配置、历史会话、已保存的 API Key 等）";
        keepData.SetBounds(20, 98, 440, 24);
        form.Controls.Add(keepData);

        Label hint = new Label();
        hint.Text = "报告默认导出到系统「下载」文件夹，不会随卸载删除。";
        hint.ForeColor = Color.Gray;
        hint.SetBounds(20, 128, 440, 20);
        form.Controls.Add(hint);

        Button ok = new Button();
        ok.Text = "卸载";
        ok.SetBounds(268, 176, 88, 32);
        form.Controls.Add(ok);

        Button cancel = new Button();
        cancel.Text = "取消";
        cancel.SetBounds(368, 176, 88, 32);
        form.Controls.Add(cancel);
        form.CancelButton = cancel;

        cancel.Click += delegate { form.Close(); };
        ok.Click += delegate
        {
            bool deleteData = keepData.Checked;
            RemoveShortcuts();
            RemoveRegistry();
            RemoveFiles(dir, deleteData);
            MessageBox.Show("Zsubera 已卸载。" + (deleteData ? "" : "\n\n用户数据保留在：\n" + Path.Combine(dir, "UserData")),
                            "卸载 Zsubera", MessageBoxButtons.OK, MessageBoxIcon.Information);
            form.Close();
        };
        Application.Run(form);
        return 0;
    }
}
