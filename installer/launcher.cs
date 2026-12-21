// VoiceCaptions.exe: starts VoiceCaptions without a console window.
//
// Windows gives a .cmd file a console window when it's started from a shortcut, so the
// Start menu and desktop shortcuts start this instead. It runs VoiceCaptions.cmd (the
// launcher, which picks the installed version and rolls back a broken update) hidden,
// waits for it, and shows a message only if VoiceCaptions didn't start.
//
// Built by CI with the C# compiler that comes with Windows (.NET Framework 4):
//   csc /target:winexe /win32icon:VoiceCaptions.ico /out:VoiceCaptions.exe launcher.cs
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Windows.Forms;

static class Launcher
{
    [STAThread]
    static int Main(string[] args)
    {
        string dir = AppDomain.CurrentDomain.BaseDirectory;
        string launcher = Path.Combine(dir, "VoiceCaptions.cmd");
        var line = new StringBuilder();
        foreach (string a in args) line.Append(" \"").Append(a.Replace("\"", "")).Append('"');
        try
        {
            // /s: cmd strips the outer quotes, so paths with spaces work.
            var info = new ProcessStartInfo("cmd.exe", "/d /s /c \"\"" + launcher + "\"" + line + "\"")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                WorkingDirectory = dir,
            };
            // Tells the launcher there's no window to leave open on an error.
            info.EnvironmentVariables["VC_CAPTIONS_HIDDEN"] = "1";
            using (Process p = Process.Start(info))
            {
                p.WaitForExit();
                if (p.ExitCode != 0) Failed(null);
                return p.ExitCode;
            }
        }
        catch (Exception e)
        {
            Failed(e.Message);
            return 1;
        }
    }

    static void Failed(string detail)
    {
        if (Environment.GetEnvironmentVariable("VC_CAPTIONS_NO_DIALOG") == "1") return;
        string logs = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "VoiceCaptions", "logs");
        MessageBox.Show(
            "VoiceCaptions didn't start." + (detail != null ? "\n\n" + detail : "") + "\n\nThe log is in " + logs + ".",
            "VoiceCaptions", MessageBoxButtons.OK, MessageBoxIcon.Warning);
    }
}
