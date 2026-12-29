using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace PcRemoteAgent
{
    class Program
    {
        private static readonly object StdoutLock = new object();
        private static readonly object ConfigLock = new object();
        private static Stream StdoutStream;
        private static volatile bool Running = true;
        private static volatile bool Streaming = false;
        private static int TargetFps = 10;
        private static long JpegQuality = 86;
        private static double Scale = 1.0;
        private static int MonitorIndex = 0;
        private static string ImageFmt = "jpeg";

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [DllImport("user32.dll")]
        private static extern int GetSystemMetrics(int nIndex);

        [DllImport("user32.dll")]
        private static extern bool GetCursorInfo(out CURSORINFO pci);

        [DllImport("user32.dll")]
        private static extern bool GetCursorPos(out POINT lpPoint);

        [DllImport("user32.dll")]
        private static extern IntPtr CopyIcon(IntPtr hIcon);

        [DllImport("user32.dll")]
        private static extern bool DestroyIcon(IntPtr hIcon);

        [DllImport("user32.dll")]
        private static extern bool GetIconInfo(IntPtr hIcon, out ICONINFO piconinfo);

        [DllImport("user32.dll")]
        private static extern bool DrawIconEx(IntPtr hdc, int xLeft, int yTop, IntPtr hIcon, int cxWidth, int cyHeight, int istepIfAniCur, IntPtr hbrFlickerFreeDraw, int diFlags);

        [DllImport("gdi32.dll")]
        private static extern bool DeleteObject(IntPtr hObject);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        [DllImport("user32.dll")]
        private static extern bool LockWorkStation();

        private const int SM_XVIRTUALSCREEN = 76;
        private const int SM_YVIRTUALSCREEN = 77;
        private const int SM_CXVIRTUALSCREEN = 78;
        private const int SM_CYVIRTUALSCREEN = 79;
        private const int CURSOR_SHOWING = 0x00000001;
        private const int DI_NORMAL = 0x0003;

        private const uint INPUT_MOUSE = 0;
        private const uint INPUT_KEYBOARD = 1;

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

        private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        private const uint KEYEVENTF_KEYUP = 0x0002;
        private const uint KEYEVENTF_UNICODE = 0x0004;

        [StructLayout(LayoutKind.Sequential)]
        private struct POINT { public int x; public int y; }

        [StructLayout(LayoutKind.Sequential)]
        private struct CURSORINFO
        {
            public int cbSize;
            public int flags;
            public IntPtr hCursor;
            public POINT ptScreenPos;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct ICONINFO
        {
            public bool fIcon;
            public int xHotspot;
            public int yHotspot;
            public IntPtr hbmMask;
            public IntPtr hbmColor;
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
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
            [FieldOffset(0)] public HARDWAREINPUT hi;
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

        [StructLayout(LayoutKind.Sequential)]
        private struct HARDWAREINPUT
        {
            public uint uMsg;
            public ushort wParamL;
            public ushort wParamH;
        }

        private static ImageCodecInfo GetJpegEncoder()
        {
            ImageCodecInfo[] codecs = ImageCodecInfo.GetImageEncoders();
            for (int i = 0; i < codecs.Length; i++)
            {
                if (codecs[i].FormatID == ImageFormat.Jpeg.Guid) return codecs[i];
            }
            return null;
        }

        private static void WritePacket(byte type, byte[] payload)
        {
            lock (StdoutLock)
            {
                int len = payload.Length;
                byte[] header = new byte[5];
                header[0] = (byte)((len >> 24) & 0xFF);
                header[1] = (byte)((len >> 16) & 0xFF);
                header[2] = (byte)((len >> 8) & 0xFF);
                header[3] = (byte)(len & 0xFF);
                header[4] = type;
                StdoutStream.Write(header, 0, 5);
                if (len > 0) StdoutStream.Write(payload, 0, len);
                StdoutStream.Flush();
            }
        }

        private static void SendJson(object obj)
        {
            JavaScriptSerializer ser = new JavaScriptSerializer();
            string json = ser.Serialize(obj);
            WritePacket(2, Encoding.UTF8.GetBytes(json));
        }

        private static Rectangle GetSelectedBounds()
        {
            Screen[] screens = Screen.AllScreens;
            if (screens == null || screens.Length == 0) return Screen.PrimaryScreen.Bounds;
            int idx;
            lock (ConfigLock) { idx = MonitorIndex; }
            if (idx == -1 && screens.Length > 1)
            {
                return SystemInformation.VirtualScreen;
            }
            if (idx < 0 || idx >= screens.Length) idx = 0;
            return screens[idx].Bounds;
        }

        private static void SendMonitorList()
        {
            Screen[] screens = Screen.AllScreens;
            List<object> list = new List<object>();
            if (screens.Length > 1)
            {
                Rectangle vs = SystemInformation.VirtualScreen;
                list.Add(new
                {
                    index = -1,
                    primary = false,
                    width = vs.Width,
                    height = vs.Height,
                    x = vs.X,
                    y = vs.Y,
                    name = "全画面 (" + screens.Length + "枚) " + vs.Width + "x" + vs.Height
                });
            }
            for (int i = 0; i < screens.Length; i++)
            {
                Rectangle b = screens[i].Bounds;
                list.Add(new
                {
                    index = i,
                    primary = screens[i].Primary,
                    width = b.Width,
                    height = b.Height,
                    x = b.X,
                    y = b.Y,
                    name = "画面 " + (i + 1) + (screens[i].Primary ? " (メイン)" : "") + " " + b.Width + "x" + b.Height
                });
            }
            SendJson(new { type = "monitors", monitors = list });
        }

        private static void CaptureLoop()
        {
            ImageCodecInfo jpegCodec = GetJpegEncoder();
            long lastErrorMs = 0;
            bool wasLocked = false;

            while (Running)
            {
                if (!Streaming)
                {
                    Thread.Sleep(40);
                    continue;
                }

                long startTicks = DateTime.UtcNow.Ticks;
                int fps;
                long quality;
                double scale;
                string fmt;
                lock (ConfigLock)
                {
                    fps = TargetFps;
                    quality = JpegQuality;
                    scale = Scale;
                    fmt = ImageFmt;
                }

                try
                {
                    Rectangle bounds = GetSelectedBounds();
                    int outW = Math.Max(160, (int)Math.Round(bounds.Width * scale));
                    int outH = Math.Max(90, (int)Math.Round(bounds.Height * scale));

                    using (Bitmap raw = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format24bppRgb))
                    {
                        using (Graphics g = Graphics.FromImage(raw))
                        {
                            g.CopyFromScreen(bounds.X, bounds.Y, 0, 0, bounds.Size, CopyPixelOperation.SourceCopy);
                            DrawCursor(g, bounds);
                        }

                        Bitmap target = raw;
                        Bitmap resized = null;
                        try
                        {
                            if (outW != bounds.Width || outH != bounds.Height)
                            {
                                resized = new Bitmap(outW, outH, PixelFormat.Format24bppRgb);
                                using (Graphics rg = Graphics.FromImage(resized))
                                {
                                    rg.InterpolationMode = InterpolationMode.HighQualityBicubic;
                                    rg.PixelOffsetMode = PixelOffsetMode.HighQuality;
                                    rg.CompositingQuality = CompositingQuality.HighQuality;
                                    rg.DrawImage(raw, 0, 0, outW, outH);
                                }
                                target = resized;
                            }

                            using (MemoryStream ms = new MemoryStream())
                            {
                                ms.WriteByte((byte)((outW >> 8) & 0xFF));
                                ms.WriteByte((byte)(outW & 0xFF));
                                ms.WriteByte((byte)((outH >> 8) & 0xFF));
                                ms.WriteByte((byte)(outH & 0xFF));

                                if (fmt == "png")
                                {
                                    target.Save(ms, ImageFormat.Png);
                                }
                                else
                                {
                                    using (EncoderParameters ep = new EncoderParameters(1))
                                    {
                                        ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, quality);
                                        target.Save(ms, jpegCodec, ep);
                                    }
                                }
                                WritePacket(1, ms.ToArray());
                            }
                        }
                        finally
                        {
                            if (resized != null) resized.Dispose();
                        }
                    }

                    if (wasLocked)
                    {
                        wasLocked = false;
                        SendJson(new { type = "status", locked = false, message = "" });
                    }
                }
                catch (Exception ex)
                {
                    long nowMs = DateTime.UtcNow.Ticks / TimeSpan.TicksPerMillisecond;
                    if (!wasLocked || nowMs - lastErrorMs > 3000)
                    {
                        wasLocked = true;
                        lastErrorMs = nowMs;
                        SendJson(new
                        {
                            type = "status",
                            locked = true,
                            message = "画面を取得できません（ロック画面・UAC表示中・またはデスクトップ未接続）: " + ex.Message
                        });
                    }
                    Thread.Sleep(500);
                    continue;
                }

                int frameBudget = Math.Max(30, 1000 / Math.Max(1, Math.Min(30, fps)));
                int elapsed = (int)((DateTime.UtcNow.Ticks - startTicks) / TimeSpan.TicksPerMillisecond);
                int wait = frameBudget - elapsed;
                if (wait > 1) Thread.Sleep(wait);
            }
        }

        private static void DrawCursor(Graphics g, Rectangle bounds)
        {
            CURSORINFO ci = new CURSORINFO();
            ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
            if (!GetCursorInfo(out ci) || (ci.flags & CURSOR_SHOWING) == 0) return;
            if (!bounds.Contains(ci.ptScreenPos.x, ci.ptScreenPos.y)) return;

            IntPtr hIcon = CopyIcon(ci.hCursor);
            if (hIcon == IntPtr.Zero) return;
            try
            {
                ICONINFO ii;
                if (GetIconInfo(hIcon, out ii))
                {
                    try
                    {
                        int x = ci.ptScreenPos.x - bounds.X - ii.xHotspot;
                        int y = ci.ptScreenPos.y - bounds.Y - ii.yHotspot;
                        IntPtr hdc = g.GetHdc();
                        try
                        {
                            DrawIconEx(hdc, x, y, hIcon, 0, 0, 0, IntPtr.Zero, DI_NORMAL);
                        }
                        finally
                        {
                            g.ReleaseHdc(hdc);
                        }
                    }
                    finally
                    {
                        if (ii.hbmMask != IntPtr.Zero) DeleteObject(ii.hbmMask);
                        if (ii.hbmColor != IntPtr.Zero) DeleteObject(ii.hbmColor);
                    }
                }
            }
            finally
            {
                DestroyIcon(hIcon);
            }
        }

        private static void MoveToNormalized(double nx, double ny)
        {
            Rectangle b = GetSelectedBounds();
            if (nx < 0) nx = 0; if (nx > 1) nx = 1;
            if (ny < 0) ny = 0; if (ny > 1) ny = 1;
            int px = b.X + (int)Math.Round(nx * Math.Max(1, b.Width - 1));
            int py = b.Y + (int)Math.Round(ny * Math.Max(1, b.Height - 1));
            MoveToPixel(px, py);
        }

        private static void MoveToPixel(int px, int py)
        {
            int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
            int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            int vw = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN) - 1);
            int vh = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN) - 1);
            int ax = (int)Math.Round((px - vx) * 65535.0 / vw);
            int ay = (int)Math.Round((py - vy) * 65535.0 / vh);

            INPUT[] inp = new INPUT[1];
            inp[0].type = INPUT_MOUSE;
            inp[0].U.mi.dx = ax;
            inp[0].U.mi.dy = ay;
            inp[0].U.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
            SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
        }

        private static void MoveRelative(int dx, int dy)
        {
            POINT pt;
            if (GetCursorPos(out pt))
            {
                Rectangle b = GetSelectedBounds();
                int nx = Math.Max(b.X, Math.Min(b.X + b.Width - 1, pt.x + dx));
                int ny = Math.Max(b.Y, Math.Min(b.Y + b.Height - 1, pt.y + dy));
                MoveToPixel(nx, ny);
            }
        }

        private static void SendMouseFlag(uint flag, uint data)
        {
            INPUT[] inp = new INPUT[1];
            inp[0].type = INPUT_MOUSE;
            inp[0].U.mi.mouseData = data;
            inp[0].U.mi.dwFlags = flag;
            SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
        }

        private static uint ButtonFlag(string btn, bool down)
        {
            if (btn == "right") return down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
            if (btn == "middle") return down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
            return down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
        }

        private static bool IsExtendedKey(ushort vk)
        {
            return (vk >= 0x21 && vk <= 0x2E) || vk == 0x5B || vk == 0x5C || vk == 0xA3 || vk == 0xA5 || vk == 0x6F;
        }

        private static void SendVk(ushort vk, bool down)
        {
            INPUT[] inp = new INPUT[1];
            inp[0].type = INPUT_KEYBOARD;
            inp[0].U.ki.wVk = vk;
            uint flags = down ? 0u : KEYEVENTF_KEYUP;
            if (IsExtendedKey(vk)) flags |= KEYEVENTF_EXTENDEDKEY;
            inp[0].U.ki.dwFlags = flags;
            SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
        }

        private static void SendKeyCombo(ushort vk, string action, List<ushort> mods)
        {
            if (action == "down")
            {
                SendVk(vk, true);
                return;
            }
            if (action == "up")
            {
                SendVk(vk, false);
                return;
            }
            if (mods != null)
            {
                for (int i = 0; i < mods.Count; i++) SendVk(mods[i], true);
            }
            if (vk != 0)
            {
                SendVk(vk, true);
                SendVk(vk, false);
            }
            if (mods != null)
            {
                for (int i = mods.Count - 1; i >= 0; i--) SendVk(mods[i], false);
            }
        }

        private static void SendUnicodeText(string text)
        {
            if (string.IsNullOrEmpty(text)) return;
            for (int i = 0; i < text.Length; i++)
            {
                char c = text[i];
                if (c == '\r') continue;
                if (c == '\n')
                {
                    SendVk(0x0D, true);
                    SendVk(0x0D, false);
                    continue;
                }
                INPUT[] inp = new INPUT[2];
                inp[0].type = INPUT_KEYBOARD;
                inp[0].U.ki.wVk = 0;
                inp[0].U.ki.wScan = (ushort)c;
                inp[0].U.ki.dwFlags = KEYEVENTF_UNICODE;

                inp[1].type = INPUT_KEYBOARD;
                inp[1].U.ki.wVk = 0;
                inp[1].U.ki.wScan = (ushort)c;
                inp[1].U.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
                SendInput(2, inp, Marshal.SizeOf(typeof(INPUT)));
            }
        }

        private static void PasteUnicodeText(string text)
        {
            if (string.IsNullOrEmpty(text)) return;
            Thread t = new Thread(delegate ()
            {
                try { Clipboard.SetText(text); } catch { }
            });
            t.SetApartmentState(ApartmentState.STA);
            t.Start();
            t.Join(1000);
            Thread.Sleep(30);
            List<ushort> mods = new List<ushort>();
            mods.Add(0x11); // VK_CONTROL
            SendKeyCombo(0x56, "tap", mods); // V
        }

        private static double GetDouble(Dictionary<string, object> d, string key, double defVal)
        {
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return defVal;
            return Convert.ToDouble(v);
        }

        private static int GetInt(Dictionary<string, object> d, string key, int defVal)
        {
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return defVal;
            return Convert.ToInt32(v);
        }

        private static string GetStr(Dictionary<string, object> d, string key, string defVal)
        {
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return defVal;
            return Convert.ToString(v);
        }

        private static void HandleCommand(Dictionary<string, object> msg)
        {
            string cmd = GetStr(msg, "cmd", "");
            switch (cmd)
            {
                case "start":
                    Streaming = true;
                    break;
                case "stop":
                    Streaming = false;
                    break;
                case "monitors":
                    SendMonitorList();
                    break;
                case "config":
                    lock (ConfigLock)
                    {
                        if (msg.ContainsKey("fps")) TargetFps = Math.Max(1, Math.Min(30, GetInt(msg, "fps", TargetFps)));
                        if (msg.ContainsKey("quality")) JpegQuality = Math.Max(15, Math.Min(100, GetInt(msg, "quality", (int)JpegQuality)));
                        if (msg.ContainsKey("scale")) Scale = Math.Max(0.25, Math.Min(1.0, GetDouble(msg, "scale", Scale)));
                        if (msg.ContainsKey("monitor")) MonitorIndex = Math.Max(-1, GetInt(msg, "monitor", MonitorIndex));
                        if (msg.ContainsKey("format"))
                        {
                            string f = GetStr(msg, "format", "jpeg").ToLowerInvariant();
                            ImageFmt = (f == "png") ? "png" : "jpeg";
                        }
                    }
                    break;
                case "move":
                    MoveToNormalized(GetDouble(msg, "x", 0.5), GetDouble(msg, "y", 0.5));
                    break;
                case "rmove":
                    MoveRelative(GetInt(msg, "dx", 0), GetInt(msg, "dy", 0));
                    break;
                case "down":
                    if (msg.ContainsKey("x") && msg.ContainsKey("y"))
                        MoveToNormalized(GetDouble(msg, "x", 0.5), GetDouble(msg, "y", 0.5));
                    SendMouseFlag(ButtonFlag(GetStr(msg, "btn", "left"), true), 0);
                    break;
                case "up":
                    if (msg.ContainsKey("x") && msg.ContainsKey("y"))
                        MoveToNormalized(GetDouble(msg, "x", 0.5), GetDouble(msg, "y", 0.5));
                    SendMouseFlag(ButtonFlag(GetStr(msg, "btn", "left"), false), 0);
                    break;
                case "click":
                    if (msg.ContainsKey("x") && msg.ContainsKey("y"))
                        MoveToNormalized(GetDouble(msg, "x", 0.5), GetDouble(msg, "y", 0.5));
                    string btn = GetStr(msg, "btn", "left");
                    SendMouseFlag(ButtonFlag(btn, true), 0);
                    SendMouseFlag(ButtonFlag(btn, false), 0);
                    break;
                case "dblclick":
                    if (msg.ContainsKey("x") && msg.ContainsKey("y"))
                        MoveToNormalized(GetDouble(msg, "x", 0.5), GetDouble(msg, "y", 0.5));
                    SendMouseFlag(MOUSEEVENTF_LEFTDOWN, 0);
                    SendMouseFlag(MOUSEEVENTF_LEFTUP, 0);
                    Thread.Sleep(40);
                    SendMouseFlag(MOUSEEVENTF_LEFTDOWN, 0);
                    SendMouseFlag(MOUSEEVENTF_LEFTUP, 0);
                    break;
                case "wheel":
                    int delta = GetInt(msg, "delta", 0);
                    SendMouseFlag(MOUSEEVENTF_WHEEL, unchecked((uint)delta));
                    break;
                case "key":
                    ushort vk = (ushort)GetInt(msg, "vk", 0);
                    string action = GetStr(msg, "action", "tap");
                    List<ushort> mods = new List<ushort>();
                    object modsObj;
                    if (msg.TryGetValue("mods", out modsObj) && modsObj is System.Collections.ArrayList)
                    {
                        foreach (object m in (System.Collections.ArrayList)modsObj)
                        {
                            string ms = Convert.ToString(m).ToLowerInvariant();
                            if (ms == "ctrl") mods.Add(0x11);
                            else if (ms == "alt") mods.Add(0x12);
                            else if (ms == "shift") mods.Add(0x10);
                            else if (ms == "win") mods.Add(0x5B);
                        }
                    }
                    SendKeyCombo(vk, action, mods);
                    break;
                case "text":
                    SendUnicodeText(GetStr(msg, "text", ""));
                    break;
                case "paste_text":
                    PasteUnicodeText(GetStr(msg, "text", ""));
                    break;
                case "lock":
                    LockWorkStation();
                    break;
                case "quit":
                    Running = false;
                    break;
            }
        }

        [STAThread]
        static void Main(string[] args)
        {
            try { SetProcessDpiAwarenessContext(new IntPtr(-4)); }
            catch { try { SetProcessDPIAware(); } catch { } }

            StdoutStream = Console.OpenStandardOutput();
            SendMonitorList();

            Thread capThread = new Thread(CaptureLoop);
            capThread.IsBackground = true;
            capThread.Start();

            JavaScriptSerializer ser = new JavaScriptSerializer();
            using (StreamReader reader = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8))
            {
                string line;
                while (Running && (line = reader.ReadLine()) != null)
                {
                    if (string.IsNullOrWhiteSpace(line)) continue;
                    try
                    {
                        Dictionary<string, object> msg = ser.Deserialize<Dictionary<string, object>>(line);
                        if (msg != null) HandleCommand(msg);
                    }
                    catch (Exception ex)
                    {
                        SendJson(new { type = "error", message = ex.Message });
                    }
                }
            }
            Running = false;
        }
    }
}
