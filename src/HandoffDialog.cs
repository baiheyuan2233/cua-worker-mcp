using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Media;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace CuaHandoff
{
    public class HandoffRequest
    {
        public string mode { get; set; }
        public string title { get; set; }
        public string reason { get; set; }
        public string context { get; set; }
        public string placeholder { get; set; }
        public string defaultValue { get; set; }
        public bool autoResumeChecked { get; set; }
        public bool showAutoResumeToggle { get; set; }
        public string signalFile { get; set; }
        public string stateFile { get; set; }
        public string resultFile { get; set; }
        public int timeoutSec { get; set; }
    }

    public class HandoffResult
    {
        public string status { get; set; }
        public string input { get; set; }
        public string via { get; set; }
        public int waitedMs { get; set; }
    }

    public class HandoffForm : Form
    {
        [DllImport("user32.dll")]
        private static extern bool FlashWindowEx(ref FLASHWINFO pwfi);

        [StructLayout(LayoutKind.Sequential)]
        private struct FLASHWINFO
        {
            public uint cbSize;
            public IntPtr hwnd;
            public uint dwFlags;
            public uint uCount;
            public uint dwTimeout;
        }

        private const uint FLASHW_ALL = 3;
        private const uint FLASHW_TIMERNOFG = 12;

        private readonly HandoffRequest _req;
        private readonly DateTime _startedAt = DateTime.UtcNow;
        private readonly TextBox _inputBox;
        private readonly CheckBox _autoResumeCheck;
        private readonly Label _footerLabel;
        private readonly Timer _pollTimer;
        private readonly bool _isInputMode;

        public HandoffResult Result { get; private set; }

        public HandoffForm(HandoffRequest req)
        {
            _req = req ?? new HandoffRequest();
            _isInputMode = string.Equals(_req.mode, "input", StringComparison.OrdinalIgnoreCase);

            this.Text = string.IsNullOrWhiteSpace(_req.title) ? "CUA 桌面任务需要你协助" : _req.title;
            this.Font = new Font("Microsoft YaHei UI", 9.5F, FontStyle.Regular, GraphicsUnit.Point);
            this.FormBorderStyle = FormBorderStyle.FixedDialog;
            this.MaximizeBox = false;
            this.MinimizeBox = true;
            this.TopMost = true;
            this.ShowInTaskbar = true;
            this.StartPosition = FormStartPosition.Manual;
            this.BackColor = Color.FromArgb(249, 249, 251);
            this.ClientSize = new Size(440, _isInputMode ? 248 : 262);
            this.KeyPreview = true;

            // Top content panel (classic Windows dialog white upper area)
            var topPanel = new Panel
            {
                Dock = DockStyle.Top,
                Height = _isInputMode ? 192 : 206,
                BackColor = Color.White,
                Padding = new Padding(18, 16, 18, 12)
            };

            var iconBox = new PictureBox
            {
                Location = new Point(18, 18),
                Size = new Size(32, 32),
                SizeMode = PictureBoxSizeMode.StretchImage,
                Image = (_isInputMode ? SystemIcons.Question : SystemIcons.Information).ToBitmap()
            };
            topPanel.Controls.Add(iconBox);

            var headerLabel = new Label
            {
                Text = _isInputMode ? "请输入信息，回车即可自动继续" : "任务已暂停等待你处理（对话保持中）",
                Font = new Font("Microsoft YaHei UI", 10.5F, FontStyle.Bold),
                ForeColor = Color.FromArgb(20, 48, 102),
                Location = new Point(62, 16),
                Size = new Size(360, 24),
                AutoEllipsis = true
            };
            topPanel.Controls.Add(headerLabel);

            var reasonBox = new TextBox
            {
                Text = string.IsNullOrWhiteSpace(_req.reason)
                    ? "当前步骤遇到阻碍，请处理完成后点击「继续执行」。"
                    : _req.reason.Replace("\r\n", "\n").Replace("\n", Environment.NewLine),
                Location = new Point(62, 44),
                Size = new Size(360, 56),
                Multiline = true,
                ReadOnly = true,
                BorderStyle = BorderStyle.None,
                BackColor = Color.White,
                ForeColor = Color.FromArgb(38, 38, 42),
                TabStop = false,
                ScrollBars = ScrollBars.Vertical
            };
            topPanel.Controls.Add(reasonBox);

            int nextY = 104;
            if (!string.IsNullOrWhiteSpace(_req.context))
            {
                var ctxLabel = new Label
                {
                    Text = _req.context,
                    ForeColor = Color.FromArgb(100, 106, 118),
                    Font = new Font("Microsoft YaHei UI", 8.5F, FontStyle.Regular),
                    Location = new Point(62, nextY),
                    Size = new Size(360, 20),
                    AutoEllipsis = true
                };
                topPanel.Controls.Add(ctxLabel);
                nextY += 24;
            }

            var inputHint = new Label
            {
                Text = !string.IsNullOrWhiteSpace(_req.placeholder)
                    ? _req.placeholder
                    : (_isInputMode ? "请在此输入（按 Enter 提交并继续）：" : "可选补充说明（处理完直接点下方「继续执行」即可）："),
                ForeColor = Color.FromArgb(80, 86, 98),
                Font = new Font("Microsoft YaHei UI", 8.5F, FontStyle.Regular),
                Location = new Point(62, nextY),
                Size = new Size(360, 18),
                AutoEllipsis = true
            };
            topPanel.Controls.Add(inputHint);
            nextY += 20;

            _inputBox = new TextBox
            {
                Location = new Point(62, nextY),
                Size = new Size(360, 26),
                Text = _req.defaultValue ?? string.Empty,
                Font = new Font("Microsoft YaHei UI", 9.5F, FontStyle.Regular)
            };
            topPanel.Controls.Add(_inputBox);
            nextY += 32;

            if (!_isInputMode && _req.showAutoResumeToggle)
            {
                _autoResumeCheck = new CheckBox
                {
                    Text = "检测到目标页面变化且停手后自动继续",
                    Checked = _req.autoResumeChecked,
                    AutoSize = true,
                    Location = new Point(62, nextY),
                    ForeColor = Color.FromArgb(65, 72, 84),
                    Font = new Font("Microsoft YaHei UI", 8.5F, FontStyle.Regular)
                };
                _autoResumeCheck.CheckedChanged += (s, e) => WriteAutoResumeState();
                topPanel.Controls.Add(_autoResumeCheck);
            }

            // Divider
            var divider = new Panel
            {
                Dock = DockStyle.Top,
                Height = 1,
                BackColor = Color.FromArgb(224, 226, 232)
            };

            // Bottom action bar
            var bottomPanel = new Panel
            {
                Dock = DockStyle.Fill,
                BackColor = Color.FromArgb(243, 244, 247)
            };

            _footerLabel = new Label
            {
                Text = "已等待 00:00 · 无需回聊天框发消息",
                ForeColor = Color.FromArgb(108, 114, 126),
                Font = new Font("Microsoft YaHei UI", 8.2F, FontStyle.Regular),
                Location = new Point(16, 19),
                Size = new Size(218, 20),
                AutoEllipsis = true
            };
            bottomPanel.Controls.Add(_footerLabel);

            var continueBtn = new Button
            {
                Text = _isInputMode ? "提交并继续" : "继续执行",
                Location = new Point(242, 12),
                Size = new Size(96, 30),
                BackColor = Color.FromArgb(0, 103, 192),
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat,
                Font = new Font("Microsoft YaHei UI", 9F, FontStyle.Bold),
                Cursor = Cursors.Hand
            };
            continueBtn.FlatAppearance.BorderSize = 0;
            continueBtn.Click += (s, e) => Finish("continued", _inputBox.Text, "dialog_button");
            bottomPanel.Controls.Add(continueBtn);

            var abortBtn = new Button
            {
                Text = "中止任务",
                Location = new Point(346, 12),
                Size = new Size(80, 30),
                BackColor = Color.White,
                ForeColor = Color.FromArgb(48, 52, 60),
                FlatStyle = FlatStyle.Flat,
                Font = new Font("Microsoft YaHei UI", 9F, FontStyle.Regular),
                Cursor = Cursors.Hand
            };
            abortBtn.FlatAppearance.BorderColor = Color.FromArgb(204, 208, 216);
            abortBtn.FlatAppearance.BorderSize = 1;
            abortBtn.Click += (s, e) => Finish("aborted", "", "dialog_cancel");
            bottomPanel.Controls.Add(abortBtn);

            this.Controls.Add(bottomPanel);
            this.Controls.Add(divider);
            this.Controls.Add(topPanel);

            this.AcceptButton = continueBtn;
            this.CancelButton = abortBtn;

            _inputBox.KeyDown += (s, e) =>
            {
                if (e.KeyCode == Keys.Enter)
                {
                    e.SuppressKeyPress = true;
                    Finish("continued", _inputBox.Text, "dialog_enter");
                }
            };

            this.Load += (s, e) =>
            {
                PositionDialog();
                WriteAutoResumeState();
                try { SystemSounds.Asterisk.Play(); } catch { }
                if (_isInputMode)
                {
                    this.Activate();
                    _inputBox.Focus();
                    _inputBox.SelectAll();
                }
                else
                {
                    FlashWindow();
                }
            };

            this.FormClosing += (s, e) =>
            {
                if (Result == null)
                {
                    Result = MakeResult("aborted", "", "window_closed");
                }
            };

            _pollTimer = new Timer { Interval = 250 };
            _pollTimer.Tick += (s, e) => OnTick();
            _pollTimer.Start();
        }

        private void PositionDialog()
        {
            var area = Screen.PrimaryScreen.WorkingArea;
            if (_isInputMode)
            {
                // Center-bottom-ish or center so user immediately sees input box
                int x = area.Left + (area.Width - this.Width) / 2;
                int y = area.Top + (area.Height - this.Height) / 2;
                this.Location = new Point(Math.Max(area.Left + 16, x), Math.Max(area.Top + 16, y));
            }
            else
            {
                // Bottom-right corner so it never covers browser CAPTCHA / login forms
                int x = area.Right - this.Width - 20;
                int y = area.Bottom - this.Height - 20;
                this.Location = new Point(Math.Max(area.Left + 16, x), Math.Max(area.Top + 16, y));
            }
        }

        private void FlashWindow()
        {
            try
            {
                var fi = new FLASHWINFO
                {
                    cbSize = (uint)Marshal.SizeOf(typeof(FLASHWINFO)),
                    hwnd = this.Handle,
                    dwFlags = FLASHW_ALL | FLASHW_TIMERNOFG,
                    uCount = 4,
                    dwTimeout = 0
                };
                FlashWindowEx(ref fi);
            }
            catch { }
        }

        private void WriteAutoResumeState()
        {
            if (string.IsNullOrWhiteSpace(_req.stateFile)) return;
            try
            {
                bool enabled = _autoResumeCheck != null && _autoResumeCheck.Checked;
                File.WriteAllText(_req.stateFile, enabled ? "1" : "0", Encoding.UTF8);
            }
            catch { }
        }

        private void OnTick()
        {
            var elapsed = DateTime.UtcNow - _startedAt;
            _footerLabel.Text = string.Format("已等待 {0:00}:{1:00} · 无需回聊天框发消息", (int)elapsed.TotalMinutes, elapsed.Seconds);

            if (_req.timeoutSec > 0 && elapsed.TotalSeconds >= _req.timeoutSec)
            {
                Finish("timeout", _inputBox.Text, "timeout");
                return;
            }

            if (!string.IsNullOrWhiteSpace(_req.signalFile) && File.Exists(_req.signalFile))
            {
                try
                {
                    var sig = File.ReadAllText(_req.signalFile, Encoding.UTF8).Trim();
                    if (sig == "auto_resumed")
                    {
                        Finish("continued", _inputBox.Text, "auto_resume");
                    }
                    else if (sig == "cancelled")
                    {
                        Finish("cancelled", "", "mcp_cancelled");
                    }
                }
                catch { }
            }
        }

        private HandoffResult MakeResult(string status, string input, string via)
        {
            return new HandoffResult
            {
                status = status,
                input = input ?? string.Empty,
                via = via,
                waitedMs = (int)Math.Max(0, (DateTime.UtcNow - _startedAt).TotalMilliseconds)
            };
        }

        private void Finish(string status, string input, string via)
        {
            if (Result != null) return;
            if (_isInputMode && status == "continued" && string.IsNullOrWhiteSpace(input))
            {
                // Still allow empty submit if user wants to continue without text, or just accept
            }
            Result = MakeResult(status, input, via);
            try { _pollTimer.Stop(); } catch { }
            this.DialogResult = status == "continued" ? DialogResult.OK : DialogResult.Cancel;
            this.Close();
        }
    }

    internal static class Program
    {
        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [STAThread]
        private static int Main(string[] args)
        {
            try { SetProcessDpiAwarenessContext(new IntPtr(-4)); }
            catch
            {
                try { SetProcessDPIAware(); } catch { }
            }

            var serializer = new JavaScriptSerializer();
            HandoffRequest req = new HandoffRequest();

            string reqPath = null;
            for (int i = 0; i < args.Length - 1; i++)
            {
                if (args[i] == "--request")
                {
                    reqPath = args[i + 1];
                    break;
                }
            }

            if (!string.IsNullOrWhiteSpace(reqPath) && File.Exists(reqPath))
            {
                try
                {
                    string json = File.ReadAllText(reqPath, Encoding.UTF8);
                    req = serializer.Deserialize<HandoffRequest>(json) ?? new HandoffRequest();
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine("[handoff-dialog] failed to parse request: " + ex.Message);
                }
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            using (var form = new HandoffForm(req))
            {
                Application.Run(form);
                var result = form.Result ?? new HandoffResult { status = "aborted", input = "", via = "unknown", waitedMs = 0 };
                string jsonOut = serializer.Serialize(result);
                if (!string.IsNullOrWhiteSpace(req.resultFile))
                {
                    try { File.WriteAllText(req.resultFile, jsonOut, new UTF8Encoding(false)); } catch { }
                }
                try
                {
                    using (var sw = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)))
                    {
                        sw.WriteLine(jsonOut);
                        sw.Flush();
                    }
                }
                catch { }
            }
            return 0;
        }
    }
}
