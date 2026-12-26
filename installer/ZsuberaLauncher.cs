// Copyright 2026 The Zsubera Authors
// Launcher for the installed Zsubera browser: sets the runtime environment,
// grants AppContainer read/execute ACLs once, then starts chrome.exe.
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Windows.Forms;

static class ZsuberaLauncher
{
    [STAThread]
    static int Main(string[] args)
    {
        string dir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
        string home = dir + "\\";
        Environment.SetEnvironmentVariable("ZSUBERA_HOME", home);
        Environment.SetEnvironmentVariable("ZSUBERA_AGENTD_PATH", Path.Combine(dir, "agentd.exe"));
        Environment.SetEnvironmentVariable("ZSUBERA_POLICY_FILE", Path.Combine(dir, "policy.toml"));

        string marker = Path.Combine(dir, ".zsubera-acl-ok");
        if (!File.Exists(marker))
        {
            try
            {
                ProcessStartInfo acl = new ProcessStartInfo(
                    "icacls.exe",
                    "\"" + dir + "\" /grant \"*S-1-15-2-1:(OI)(CI)(RX)\" " +
                    "\"*S-1-15-2-2:(OI)(CI)(RX)\" /T /C /Q");
                acl.CreateNoWindow = true;
                acl.UseShellExecute = false;
                acl.WindowStyle = ProcessWindowStyle.Hidden;
                Process p = Process.Start(acl);
                if (p != null)
                {
                    p.WaitForExit(120000);
                }
            }
            catch
            {
            }
            try
            {
                File.WriteAllText(marker, "ok");
            }
            catch
            {
            }
        }

        string chrome = Path.Combine(dir, "chrome.exe");
        if (!File.Exists(chrome))
        {
            MessageBox.Show("找不到 chrome.exe，请重新安装 Zsubera。", "Zsubera",
                            MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }

        StringBuilder cmdArgs = new StringBuilder();
        cmdArgs.Append("--user-data-dir=\"" + Path.Combine(dir, "UserData") + "\"");
        cmdArgs.Append(" --no-first-run --disable-features=Translate");
        if (args != null && args.Length > 0)
        {
            foreach (string a in args)
            {
                cmdArgs.Append(" " + a);
            }
        }
        else
        {
            cmdArgs.Append(" chrome://newtab/");
        }

        try
        {
            ProcessStartInfo psi = new ProcessStartInfo(chrome, cmdArgs.ToString());
            psi.WorkingDirectory = dir;
            psi.UseShellExecute = false;
            Process.Start(psi);
        }
        catch (Exception ex)
        {
            MessageBox.Show("启动 Zsubera 失败：" + ex.Message, "Zsubera",
                            MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
        return 0;
    }
}
