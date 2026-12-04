// One JSON line in, one native decision out. The separate --open entry
// accepts only a profile-local shortcut ID. Neither interprets command text.
using System;
using System.Drawing;
using System.IO;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Text;
using System.Windows.Forms;

[DataContract]
internal sealed class Request {
    [DataMember] internal string action { get; set; }
    [DataMember] internal string name { get; set; }
    [DataMember] internal string ext { get; set; }
    [DataMember] internal string title { get; set; }
    [DataMember] internal string text { get; set; }
}
[DataContract]
internal sealed class Reply {
    [DataMember] internal string state = "cancelled";
    [DataMember(EmitDefaultValue=false)] internal string path;
}

internal static class Dialog {
    private static Reply Choose(Form owner, Request p) {
        if (p.action == "shortcut") return Shortcuts.Create(owner);
        if (p.action == "confirm") {
            var result = MessageBox.Show(owner, p.text, p.title, MessageBoxButtons.YesNo,
                MessageBoxIcon.Question, MessageBoxDefaultButton.Button2);
            return new Reply {state = result == DialogResult.Yes ? "confirmed" : "cancelled"};
        }
        if (p.action == "directory") {
            using (var d = new FolderBrowserDialog()) {
                d.Description = p.title ?? "请选择交接文件的上级目录，将在其中新建独立的交接目录";
                if (d.ShowDialog(owner) != DialogResult.OK) return new Reply();
                return new Reply {state = "selected", path = d.SelectedPath};
            }
        }
        if (p.action != "open" && p.action != "save" && p.action != "export") throw new InvalidDataException();
        if (p.ext != "json" && p.ext != "csv" && p.ext != "xlsx" && !(p.action == "open" && p.ext == "db")) throw new InvalidDataException();
        bool open = p.action == "open";
        using (FileDialog d = open ? (FileDialog)new OpenFileDialog {CheckFileExists = true}
                                   : new SaveFileDialog {OverwritePrompt = true, FileName = p.name}) {
            d.Title = p.ext == "db" ? "选择已有安装的 genshin.db，仅用于核对和复制" : open ? "打开原神拉表文件" : "保存原神拉表文件";
            d.RestoreDirectory = true;
            d.DefaultExt = p.ext;
            d.Filter = p.ext.ToUpperInvariant() + " (*." + p.ext + ")|*." + p.ext;
            if (d.ShowDialog(owner) != DialogResult.OK) return new Reply();
            return new Reply {state = "selected", path = d.FileName};
        }
    }

    [STAThread]
    private static int Main(string[] args) {
        if (args.Length != 0) return Shortcuts.Launch(args);
        try {
            var utf8 = new UTF8Encoding(false, true);
            string line;
            using (var input = new StreamReader(Console.OpenStandardInput(), utf8))
                line = input.ReadLine();
            if (String.IsNullOrEmpty(line) || line.Length > 65536) return 2;
            Request request;
            using (var data = new MemoryStream(utf8.GetBytes(line)))
                request = (Request)new DataContractJsonSerializer(typeof(Request)).ReadObject(data);
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            using (var owner = new Form()) {
                owner.Text = "原神拉表 · 等待你的选择";
                owner.StartPosition = FormStartPosition.CenterScreen;
                owner.FormBorderStyle = FormBorderStyle.FixedDialog;
                owner.MinimizeBox = owner.MaximizeBox = false;
                owner.AutoScaleMode = AutoScaleMode.Dpi;
                owner.ClientSize = new Size(400, 64);
                owner.Controls.Add(new Label {Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter,
                    Text = "请在弹出的窗口中完成选择，或取消后返回工作台。"});
                // DSH hides the first window of child processes. Consume that
                // startup setting on the owner before opening the modal.
                owner.Show();
                owner.Hide();
                owner.Show();
                owner.Activate();
                owner.Refresh();
                var reply = Choose(owner, request);
                using (var output = Console.OpenStandardOutput())
                    new DataContractJsonSerializer(typeof(Reply)).WriteObject(output, reply);
            }
            return 0;
        } catch (Exception) {
            // The host maps non-zero exit to a failure, never to confirmation.
            return 2;
        }
    }
}
