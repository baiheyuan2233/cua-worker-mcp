using System;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace CuaWinFocus
{
    internal static class Program
    {
        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [DllImport("user32.dll")]
        private static extern bool IsWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentThreadId();

        [DllImport("user32.dll")]
        private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

        [DllImport("user32.dll")]
        private static extern bool BringWindowToTop(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

        [DllImport("user32.dll")]
        private static extern int GetWindowLong(IntPtr hWnd, int nIndex);

        [DllImport("user32.dll")]
        private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

        [DllImport("user32.dll")]
        private static extern int GetSystemMetrics(int nIndex);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct INPUT
        {
            public uint type;
            public InputUnion U;
        }

        [StructLayout(LayoutKind.Explicit)]
        private struct InputUnion
        {
            [FieldOffset(0)]
            public MOUSEINPUT mi;
            [FieldOffset(0)]
            public KEYBDINPUT ki;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        private const int SW_RESTORE = 9;
        private const int SW_SHOW = 5;
        private const int GWL_EXSTYLE = -20;
        private const int WS_EX_TOPMOST = 0x00000008;

        private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
        private static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
        private const uint SWP_NOMOVE = 0x0002;
        private const uint SWP_NOSIZE = 0x0001;
        private const uint SWP_SHOWWINDOW = 0x0040;

        private const uint INPUT_MOUSE = 0;
        private const uint INPUT_KEYBOARD = 1;
        private const uint KEYEVENTF_KEYUP = 0x0002;
        private const ushort VK_MENU = 0x12;

        private const uint MOUSEEVENTF_MOVE = 0x0001;
        private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        private const uint MOUSEEVENTF_LEFTUP = 0x0004;
        private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
        private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        private const uint MOUSEEVENTF_WHEEL = 0x0800;
        private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
        private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;

        private const int SM_XVIRTUALSCREEN = 76;
        private const int SM_YVIRTUALSCREEN = 77;
        private const int SM_CXVIRTUALSCREEN = 78;
        private const int SM_CYVIRTUALSCREEN = 79;

        private static bool FocusHwnd(IntPtr hwnd, out RECT rect)
        {
            rect = new RECT();
            if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return false;

            if (IsIconic(hwnd))
            {
                ShowWindow(hwnd, SW_RESTORE);
                Thread.Sleep(60);
            }
            else
            {
                ShowWindow(hwnd, SW_SHOW);
            }

            IntPtr fg = GetForegroundWindow();
            if (fg != hwnd)
            {
                uint curTid = GetCurrentThreadId();
                uint fgPid;
                uint targetPid;
                uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
                uint targetTid = GetWindowThreadProcessId(hwnd, out targetPid);

                bool attachFg = false;
                bool attachTarget = false;
                try
                {
                    if (fgTid != 0 && fgTid != curTid)
                        attachFg = AttachThreadInput(curTid, fgTid, true);
                    if (targetTid != 0 && targetTid != curTid)
                        attachTarget = AttachThreadInput(curTid, targetTid, true);

                    bool wasTopmost = (GetWindowLong(hwnd, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0;
                    if (!wasTopmost)
                    {
                        SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
                        SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
                    }
                    BringWindowToTop(hwnd);
                    SetForegroundWindow(hwnd);
                }
                finally
                {
                    if (attachTarget) AttachThreadInput(curTid, targetTid, false);
                    if (attachFg) AttachThreadInput(curTid, fgTid, false);
                }

                // Fallback Alt-key unlock if Windows foreground lock prevented SetForegroundWindow
                if (GetForegroundWindow() != hwnd)
                {
                    INPUT[] alt = new INPUT[2];
                    alt[0].type = INPUT_KEYBOARD;
                    alt[0].U.ki = new KEYBDINPUT { wVk = VK_MENU, dwFlags = 0 };
                    alt[1].type = INPUT_KEYBOARD;
                    alt[1].U.ki = new KEYBDINPUT { wVk = VK_MENU, dwFlags = KEYEVENTF_KEYUP };
                    SendInput(2, alt, Marshal.SizeOf(typeof(INPUT)));
                    BringWindowToTop(hwnd);
                    SetForegroundWindow(hwnd);
                }
            }

            GetWindowRect(hwnd, out rect);
            return true;
        }

        private static void ToAbsCoords(int screenX, int screenY, out int absX, out int absY)
        {
            int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
            int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            int vw = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
            int vh = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));

            double nx = ((double)(screenX - vx) * 65535.0) / Math.Max(1, vw - 1);
            double ny = ((double)(screenY - vy) * 65535.0) / Math.Max(1, vh - 1);
            absX = Math.Max(0, Math.Min(65535, (int)Math.Round(nx)));
            absY = Math.Max(0, Math.Min(65535, (int)Math.Round(ny)));
        }

        private static void SendMouseMove(int screenX, int screenY)
        {
            int ax, ay;
            ToAbsCoords(screenX, screenY, out ax, out ay);
            INPUT[] inp = new INPUT[1];
            inp[0].type = INPUT_MOUSE;
            inp[0].U.mi = new MOUSEINPUT
            {
                dx = ax,
                dy = ay,
                dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK
            };
            SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
        }

        private static string HandleFocus(string[] parts)
        {
            long raw = long.Parse(parts[1], CultureInfo.InvariantCulture);
            IntPtr hwnd = new IntPtr(raw);
            RECT r;
            if (!FocusHwnd(hwnd, out r)) return "ERR|invalid_hwnd";
            bool fgMatch = GetForegroundWindow() == hwnd;
            return string.Format(
                CultureInfo.InvariantCulture,
                "OK|{0}|{1}|{2}|{3}|{4}",
                fgMatch ? 1 : 0,
                r.Left,
                r.Top,
                r.Right - r.Left,
                r.Bottom - r.Top
            );
        }

        private static string HandleClick(string[] parts)
        {
            long raw = long.Parse(parts[1], CultureInfo.InvariantCulture);
            int winX = int.Parse(parts[2], CultureInfo.InvariantCulture);
            int winY = int.Parse(parts[3], CultureInfo.InvariantCulture);
            string button = parts[4].ToLowerInvariant();
            int clicks = Math.Max(1, Math.Min(2, int.Parse(parts[5], CultureInfo.InvariantCulture)));

            IntPtr hwnd = new IntPtr(raw);
            RECT r;
            if (!FocusHwnd(hwnd, out r)) return "ERR|invalid_hwnd";
            Thread.Sleep(25);
            GetWindowRect(hwnd, out r);

            int sx = r.Left + winX;
            int sy = r.Top + winY;
            SendMouseMove(sx, sy);
            Thread.Sleep(15);

            uint downFlag = MOUSEEVENTF_LEFTDOWN;
            uint upFlag = MOUSEEVENTF_LEFTUP;
            if (button == "right") { downFlag = MOUSEEVENTF_RIGHTDOWN; upFlag = MOUSEEVENTF_RIGHTUP; }
            else if (button == "middle") { downFlag = MOUSEEVENTF_MIDDLEDOWN; upFlag = MOUSEEVENTF_MIDDLEUP; }

            int ax, ay;
            ToAbsCoords(sx, sy, out ax, out ay);
            for (int c = 0; c < clicks; c++)
            {
                INPUT[] clickInp = new INPUT[2];
                clickInp[0].type = INPUT_MOUSE;
                clickInp[0].U.mi = new MOUSEINPUT { dx = ax, dy = ay, dwFlags = downFlag | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK };
                clickInp[1].type = INPUT_MOUSE;
                clickInp[1].U.mi = new MOUSEINPUT { dx = ax, dy = ay, dwFlags = upFlag | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK };
                SendInput(2, clickInp, Marshal.SizeOf(typeof(INPUT)));
                if (c + 1 < clicks) Thread.Sleep(40);
            }
            return string.Format(CultureInfo.InvariantCulture, "OK|{0}|{1}", sx, sy);
        }

        private static string HandleScroll(string[] parts)
        {
            long raw = long.Parse(parts[1], CultureInfo.InvariantCulture);
            int winX = int.Parse(parts[2], CultureInfo.InvariantCulture);
            int winY = int.Parse(parts[3], CultureInfo.InvariantCulture);
            int deltaLinesY = int.Parse(parts[4], CultureInfo.InvariantCulture);

            IntPtr hwnd = new IntPtr(raw);
            RECT r;
            if (!FocusHwnd(hwnd, out r)) return "ERR|invalid_hwnd";
            Thread.Sleep(20);
            GetWindowRect(hwnd, out r);

            int sx = r.Left + winX;
            int sy = r.Top + winY;
            SendMouseMove(sx, sy);
            Thread.Sleep(15);

            // 1 wheel notch = 120; map deltaLinesY directly (1 line = 40 -> 3 lines = 120)
            int wheelDelta = deltaLinesY * 40;
            INPUT[] inp = new INPUT[1];
            inp[0].type = INPUT_MOUSE;
            inp[0].U.mi = new MOUSEINPUT
            {
                mouseData = unchecked((uint)wheelDelta),
                dwFlags = MOUSEEVENTF_WHEEL
            };
            SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
            return string.Format(CultureInfo.InvariantCulture, "OK|{0}|{1}", sx, sy);
        }

        private static string HandleDrag(string[] parts)
        {
            long raw = long.Parse(parts[1], CultureInfo.InvariantCulture);
            int x1 = int.Parse(parts[2], CultureInfo.InvariantCulture);
            int y1 = int.Parse(parts[3], CultureInfo.InvariantCulture);
            int x2 = int.Parse(parts[4], CultureInfo.InvariantCulture);
            int y2 = int.Parse(parts[5], CultureInfo.InvariantCulture);
            int steps = Math.Max(4, Math.Min(60, int.Parse(parts[6], CultureInfo.InvariantCulture)));

            IntPtr hwnd = new IntPtr(raw);
            RECT r;
            if (!FocusHwnd(hwnd, out r)) return "ERR|invalid_hwnd";
            Thread.Sleep(25);
            GetWindowRect(hwnd, out r);

            int sx1 = r.Left + x1;
            int sy1 = r.Top + y1;
            int sx2 = r.Left + x2;
            int sy2 = r.Top + y2;

            SendMouseMove(sx1, sy1);
            Thread.Sleep(15);

            int ax1, ay1;
            ToAbsCoords(sx1, sy1, out ax1, out ay1);
            INPUT[] down = new INPUT[1];
            down[0].type = INPUT_MOUSE;
            down[0].U.mi = new MOUSEINPUT { dx = ax1, dy = ay1, dwFlags = MOUSEEVENTF_LEFTDOWN | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK };
            SendInput(1, down, Marshal.SizeOf(typeof(INPUT)));

            for (int i = 1; i <= steps; i++)
            {
                int cx = sx1 + (int)Math.Round((sx2 - sx1) * (double)i / steps);
                int cy = sy1 + (int)Math.Round((sy2 - sy1) * (double)i / steps);
                SendMouseMove(cx, cy);
                Thread.Sleep(12);
            }

            int ax2, ay2;
            ToAbsCoords(sx2, sy2, out ax2, out ay2);
            INPUT[] up = new INPUT[1];
            up[0].type = INPUT_MOUSE;
            up[0].U.mi = new MOUSEINPUT { dx = ax2, dy = ay2, dwFlags = MOUSEEVENTF_LEFTUP | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK };
            SendInput(1, up, Marshal.SizeOf(typeof(INPUT)));

            return string.Format(CultureInfo.InvariantCulture, "OK|{0}|{1}", sx2, sy2);
        }

        private static int Main(string[] args)
        {
            try { SetProcessDpiAwarenessContext(new IntPtr(-4)); }
            catch
            {
                try { SetProcessDPIAware(); } catch { }
            }

            using (var reader = new StreamReader(Console.OpenStandardInput(), Encoding.ASCII))
            using (var writer = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true })
            {
                string line;
                while ((line = reader.ReadLine()) != null)
                {
                    if (line.Length == 0) continue;
                    if (line == "QUIT") break;
                    try
                    {
                        string[] parts = line.Split('|');
                        if (parts[0] == "FOCUS" && parts.Length == 2)
                        {
                            writer.WriteLine(HandleFocus(parts));
                        }
                        else if (parts[0] == "CLICK" && parts.Length == 6)
                        {
                            writer.WriteLine(HandleClick(parts));
                        }
                        else if (parts[0] == "SCROLL" && parts.Length == 5)
                        {
                            writer.WriteLine(HandleScroll(parts));
                        }
                        else if (parts[0] == "DRAG" && parts.Length == 7)
                        {
                            writer.WriteLine(HandleDrag(parts));
                        }
                        else
                        {
                            writer.WriteLine("ERR|unknown_cmd");
                        }
                    }
                    catch (Exception ex)
                    {
                        writer.WriteLine("ERR|" + ex.Message.Replace('\r', ' ').Replace('\n', ' '));
                    }
                }
            }
            return 0;
        }
    }
}
