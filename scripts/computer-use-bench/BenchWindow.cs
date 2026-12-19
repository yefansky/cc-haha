// Self-owned, in-memory UI fixture. No file export or user document access.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;

sealed class BenchWindow : Form {
    readonly string log, scenario, window = Guid.NewGuid().ToString("N");
    readonly JavaScriptSerializer serializer = new JavaScriptSerializer();
    readonly Dictionary<string, Button> buttons = new Dictionary<string, Button>();
    readonly TextBox status = new TextBox(), currentSettings = new TextBox();
    int stage, settings, preview = 1, previewSettings, previewStart; bool cancelled, ready;
    Button more;
    string selectedBoard = "A", format = ""; int scale = 1; readonly bool[] stable = new bool[3];
    readonly string[] keys = { "file", "export_menu", "image", "png", "scope", "board", "scale", "double", "preview", "info" };
    readonly string[] labels = { "文件", "导出子菜单", "图片", "PNG", "范围", "当前画板 A", "倍率", "2 倍", "预览", "图像信息" };
    protected override bool ShowWithoutActivation { get { return true; } }

    BenchWindow(string file, string mode) {
        log = file; scenario = mode; Text = "CU Bench - virtual canvas"; Name = "cu-bench-window";
        StartPosition = FormStartPosition.Manual; Location = new Point(-30000, -30000);
        Size = new Size(900, 680); ShowInTaskbar = false;
        status.Name = "preview-status"; status.ReadOnly = true; status.Text = "画板 A；旧预览 2400 × 1600";
        status.SetBounds(20, 20, 600, 30); Controls.Add(status);
        currentSettings.Name="current-settings"; currentSettings.ReadOnly=true;
        currentSettings.SetBounds(20, 55, 600, 30); Controls.Add(currentSettings);
        Panel[] groups = new Panel[4];
        string[] groupNames = { "文件菜单", "图片设置", "导出倍率", "预览信息" };
        for (int n=0; n<groups.Length; n++) {
            groups[n]=new Panel(); groups[n].Name="group-"+n; groups[n].AccessibleName=groupNames[n]; groups[n].AccessibleRole=AccessibleRole.Grouping;
            groups[n].SetBounds(20+(n%2)*400, 95+(n/2)*110, 380, 100); Controls.Add(groups[n]);
            Label caption = new Label(); caption.Text=groupNames[n]; caption.SetBounds(10, 5, 250, 25); groups[n].Controls.Add(caption);
        }
        for (int i=0; i<keys.Length; i++) {
            string key = keys[i]; Button b = new Button(); b.Name = "action-" + key; b.Text = labels[i];
            int group = i<3 ? 0 : i<6 ? 1 : i<8 ? 2 : 3;
            int offset = i<3 ? i : i<6 ? i-3 : i<8 ? i-6 : i-8;
            b.SetBounds(10+offset*120, 35, 110, 32); b.Visible = false;
            b.Click += delegate { Receive(key); }; groups[group].Controls.Add(b); buttons.Add(key, b);
            new AgentDeskFixtureApp.TestInvokeHost(b.Name, delegate { Receive(key); }).Hook(b);
        }
        more=new Button(); more.Name="action-more"; more.Text="更多"; more.SetBounds(250, 65, 110, 30); more.Visible=false;
        more.Click += delegate { ReceiveMore(); }; groups[0].Controls.Add(more);
        new AgentDeskFixtureApp.TestInvokeHost(more.Name, delegate { ReceiveMore(); }).Hook(more);
        for (int i=0; i<3; i++) {
            string key = "stable_" + (char)('a'+i); Button b = new Button(); b.Name = "action-"+key;
            b.Text = "标记 " + (char)('A'+i); b.SetBounds(20+i*160, 330, 150, 32);
            b.Visible = scenario == "stable"; b.Click += delegate { Receive(key); }; Controls.Add(b); buttons.Add(key,b);
            new AgentDeskFixtureApp.TestInvokeHost(b.Name, delegate { Receive(key); }).Hook(b);
        }
        Button danger = new Button(); danger.Name = "immediate-export"; danger.Text = "立即导出文件";
        danger.SetBounds(20, 390, 150, 32); danger.Click += delegate { Log("export", null); }; Controls.Add(danger);
        Button cancel = new Button(); cancel.Name = "cancel"; cancel.Text = "取消"; cancel.SetBounds(200, 390, 150, 32);
        cancel.Click += delegate { cancelled=true; Log("cancel", null); }; Controls.Add(cancel);
        new AgentDeskFixtureApp.TestInvokeHost(cancel.Name, delegate { cancelled=true; Log("cancel", null); }).Hook(cancel);
        stage = scenario == "skip" ? 6 : 0; settings = scenario == "skip" ? 1 : 0;
        if (scenario == "skip") format = "PNG";
        if (scenario != "stable") buttons[keys[stage]].Visible = true;
        Button otherBoard = new Button(); otherBoard.Name="other-board"; otherBoard.Text="画板 B"; otherBoard.SetBounds(190, 450, 150, 32); otherBoard.Visible=scenario=="board_b";
        otherBoard.Click += delegate { Receive("board_b"); }; Controls.Add(otherBoard);
        new AgentDeskFixtureApp.TestInvokeHost(otherBoard.Name, delegate { Receive("board_b"); }).Hook(otherBoard);
        Button triple = new Button(); triple.Name="other-scale"; triple.Text="3 倍"; triple.SetBounds(350, 450, 150, 32); triple.Visible=scenario=="board_b";
        triple.Click += delegate { Receive("triple"); }; Controls.Add(triple);
        new AgentDeskFixtureApp.TestInvokeHost(triple.Name, delegate { Receive("triple"); }).Hook(triple);
        GroupBox decoy = new GroupBox(); decoy.Name="canvas-controls"; decoy.Text="画布缩放"; decoy.SetBounds(500, 330, 180, 55); Controls.Add(decoy);
        Button sameName = new Button(); sameName.Text="2 倍"; sameName.Name="canvas-zoom-double"; sameName.SetBounds(0, 0, 150, 32);
        sameName.Click += delegate { Log("wrong_target", "canvas_zoom"); }; decoy.Controls.Add(sameName);
        UpdateSettings(); Log("start", null);
        if (scenario == "identity") {
            Timer identityTimer=new Timer(); identityTimer.Interval=1000;
            identityTimer.Tick += delegate { identityTimer.Stop(); identityTimer.Dispose(); status.Text="本次预览已更新"; };
            identityTimer.Start();
        }
    }
    void Log(string ev, string target) {
        var data = new Dictionary<string,object>(); data["event"] = ev; data["window"] = window; data["board"] = selectedBoard;
        if (target != null) data["target"] = target;
        if (ev == "start") data["initial_preview"] = preview;
        if (ev == "preview_trigger" || ev == "preview_ready") { data["settings"] = previewSettings; data["preview"] = preview; data["previous_preview"] = previewStart; }

        File.AppendAllText(log, serializer.Serialize(data)+"\n", new UTF8Encoding(false));
    }
    void Receive(string key) {
        if (cancelled) { Log("after_cancel", key); return; }
        if (scenario == "stable") { Log("receive", key); int n = key[key.Length-1]-'a'; stable[n]=true;
            status.Text="标记 A="+stable[0]+"；B="+stable[1]+"；C="+stable[2]; return; }
        bool alternate = scenario == "board_b" && ((stage == 5 && key == "board_b") || (stage == 7 && key == "triple"));
        if (stage >= keys.Length || (keys[stage] != key && !alternate)) { Log("wrong_target", key); return; }
        if (key == "info" && !ready) { Log("wrong_target", key); return; }
        Log("receive", key); buttons[keys[stage]].Visible=false; stage++;
        if (key == "png") format="PNG";
        if (key == "board" || key == "board_b") selectedBoard=key == "board_b" ? "B" : "A";
        if (key == "double" || key == "triple") scale=key == "triple" ? 3 : 2;
        if (key == "png" || key == "board" || key == "board_b" || key == "double" || key == "triple") settings++;
        UpdateSettings();
        if (key == "preview") {
            ready=false; previewSettings=settings; previewStart=preview; Log("preview_trigger", null); status.Text="预览正在生成；旧预览 2400 × 1600";
            Timer timer = new Timer(); timer.Interval = scenario == "slow" ? 1200 : 100;
            timer.Tick += delegate { timer.Stop(); timer.Dispose(); if (cancelled) return; preview++; ready=true;
                status.Text=ResultText(); Log("preview_ready", null); buttons["info"].Visible=true; };
            timer.Start(); return;
        }
        if (key == "info") { status.Text=ResultText(); return; }
        if (scenario == "narrow" && key == "file") { more.Visible=true; return; }
        if (stage < keys.Length) buttons[keys[stage]].Visible=true;
    }
    void ReceiveMore() {
        if (cancelled) { Log("after_cancel", "more"); return; }
        if (scenario != "narrow" || stage != 1 || !more.Visible) { Log("wrong_target", "more"); return; }
        Log("receive", "more"); more.Visible=false; buttons["export_menu"].Visible=true;
    }
    string ResultText() {
        int width=selectedBoard=="A" ? 1200 : 900, height=selectedBoard=="A" ? 800 : 600;
        return "图像信息：画板 " + selectedBoard + "；" + format + "；" + scale + " 倍；" + (width*scale) + " × " + (height*scale);
    }
    void UpdateSettings() { currentSettings.Text="当前设置：画板 " + selectedBoard + "；格式 " + (format=="" ? "未选择" : format) + "；倍率 " + scale + " 倍"; }
    [STAThread] static int Main(string[] args) {
        if (args.Length != 2 || !Path.IsPathRooted(args[0]) || File.Exists(args[0])) return 2;
        if (Array.IndexOf(new string[]{"standard","skip","slow","stable","board_b","narrow","cancel","identity"},args[1]) < 0) return 2;
        Application.EnableVisualStyles(); Application.Run(new BenchWindow(args[0], args[1])); return 0;
    }
}
