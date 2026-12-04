// A link carries an opaque reference only. Never accept a command, URL,
// profile path, document path or approval operation on the command line.
using System;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Windows.Forms;

internal static class Shortcuts {
    private const string Folder = "genshin-shortcuts-v1";
    private static readonly Encoding Utf8 = new UTF8Encoding(false, true);
    private static string User { get { return WindowsIdentity.GetCurrent().User.Value; } }

    private static string Digest(string path) {
        using (var input = File.OpenRead(path))
        using (var hash = SHA256.Create())
            return BitConverter.ToString(hash.ComputeHash(input)).Replace("-", "").ToLowerInvariant();
    }
    private static void Local(string path) {
        if (path.Length < 3 || path[1] != ':' || path[2] != '\\' ||
            new DriveInfo(Path.GetPathRoot(path)).DriveType != DriveType.Fixed)
            throw new IOException("请选择本机磁盘上的文件。");
        for (var p = path; p != null; p = Path.GetDirectoryName(p))
            if ((File.GetAttributes(p) & FileAttributes.ReparsePoint) != 0)
                throw new IOException("请直接选择实际文件，不经过重定向目录。");
    }
    private static void WriteNew(string path, string text) {
        using (var output = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None))
        using (var writer = new StreamWriter(output, Utf8)) writer.Write(text);
    }
    private static string DesktopApp() {
        foreach (var folder in new[]{Environment.SpecialFolder.LocalApplicationData, Environment.SpecialFolder.ProgramFiles}) {
            var home = Environment.GetFolderPath(folder);
            if (String.IsNullOrEmpty(home)) continue;
            if (folder == Environment.SpecialFolder.LocalApplicationData) home = Path.Combine(home, "Programs");
            var path = Path.Combine(home, "DeepSeek Harness", "DeepSeek Harness.exe");
            if (File.Exists(path)) return path;
        }
        return null;
    }
    internal static Reply Create(Form owner) {
        string file, destination;
        var root = Path.Combine(Environment.CurrentDirectory, Folder);
        using (var select = new OpenFileDialog { Title = "选择以后要用 DSH 打开的文件", RestoreDirectory = true,
            CheckFileExists = true, Filter = "原神拉表 JSON (*.json)|*.json" }) {
            if (select.ShowDialog(owner) != DialogResult.OK) return new Reply();
            file = Path.GetFullPath(select.FileName);
            Local(file);
            if (!String.Equals(Path.GetExtension(file), ".json", StringComparison.OrdinalIgnoreCase))
                throw new IOException("只支持 JSON 文件。");
        }
        using (var choose = new FolderBrowserDialog { Description = "快捷方式放在哪里？原文件保留在原位置。",
            SelectedPath = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory) }) {
            if (choose.ShowDialog(owner) != DialogResult.OK) return new Reply();
            destination = choose.SelectedPath;
        }
        var id = Guid.NewGuid().ToString("N");
        var refs = Path.Combine(root, "references");
        Directory.CreateDirectory(refs);
        Local(refs);
        Directory.CreateDirectory(Path.Combine(root, "requests"));
        Local(Path.Combine(root, "requests"));
        var exe = Application.ExecutablePath;
        var hash = Digest(exe);
        var bin = Path.Combine(root, hash);
        Directory.CreateDirectory(bin);
        Local(bin);
        var launcher = Path.Combine(bin, "GenshinPlan.exe");
        if (!File.Exists(launcher)) File.Copy(exe, launcher, false);
        Local(launcher);
        if (Digest(launcher) != hash) throw new IOException("入口文件校验失败。");
        var reference = Path.Combine(refs, id + ".txt");
        var temporary = Path.Combine(destination, id + ".lnk");
        var label = Path.GetFileNameWithoutExtension(file) + "（DSH）";
        var target = Path.Combine(destination, label + ".lnk");
        for (var n = 2; File.Exists(target); n++) target = Path.Combine(destination, label + " " + n + ".lnk");
        WriteNew(reference, User + "\n" + file);
        try {
            // Windows Shell link metadata only. No shell command or script.
            dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell", true));
            dynamic link = shell.CreateShortcut(temporary);
            link.TargetPath = launcher;
            link.Arguments = "--open " + id;
            link.WorkingDirectory = bin;
            link.Description = "在原神拉表 DSH 插件的新工作区打开";
            var app = DesktopApp();
            if (app != null) link.IconLocation = app + ",0";
            link.Save();
            File.Move(temporary, target);
        } catch {
            File.Delete(reference);
            if (File.Exists(temporary)) File.Delete(temporary);
            throw;
        }
        return new Reply {state = "selected", path = target};
    }
    private static int Fail(string text) {
        MessageBox.Show(text, "原神拉表 · 打开方案", MessageBoxButtons.OK, MessageBoxIcon.Information);
        return 1;
    }
    internal static int Launch(string[] args) {
        Guid guid;
        if (args.Length != 2 || args[0] != "--open" || !Guid.TryParseExact(args[1], "N", out guid)) return 2;
        try {
            var bin = new FileInfo(Application.ExecutablePath).Directory;
            if (bin.Parent.Name != Folder || Digest(Application.ExecutablePath) != bin.Name) return 2;
            var id = guid.ToString("N");
            var reference = Path.Combine(bin.Parent.FullName, "references", id + ".txt");
            Local(reference);
            var lines = File.ReadAllLines(reference, Utf8);
            if (lines.Length != 2 || lines[0] != User) return Fail("请用创建此入口的 Windows 用户打开。");
            var folder = Path.Combine(bin.Parent.FullName, "requests");
            Local(folder);
            var name = Path.Combine(folder, Guid.NewGuid().ToString("N"));
            WriteNew(name + ".tmp", id);
            File.Move(name + ".tmp", name + ".pending");
            var app = DesktopApp();
            if (app != null) {
                // The official single-instance application handles activation.
                using (Process.Start(new ProcessStartInfo(app) {UseShellExecute = false,
                    WorkingDirectory = Path.GetDirectoryName(app)})) {}
            } else {
                MessageBox.Show("未找到默认位置的 DeepSeek Harness。请在两分钟内打开创建此入口的 DSH，进入原神拉表。");
            }
            for (var n = 0; n < 480; n++) {
                if (File.Exists(name + ".opened")) return 0;
                if (File.Exists(name + ".failed"))
                    return Fail("未能打开。请检查文件是否移动、插件和引擎是否就绪。可从工作台手动打开并重新创建快捷方式。");
                Thread.Sleep(250);
            }
            return Fail("尚未收到打开结果。请查看原神拉表工作台，确认后再决定是否重试。");
        } catch {
            return Fail("快捷方式不可用。请打开原神拉表，重新选择文件并创建入口。");
        }
    }
}
