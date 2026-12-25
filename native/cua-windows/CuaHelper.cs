// AI-KM Windows computer-use helper. Line-delimited JSON over stdio.
// Built with the .NET Framework csc.exe (C# 5); no third-party packages.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;

class CuaHelper
{
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
    static readonly Dictionary<string, Dictionary<string, AutomationElement>> Snapshots = new Dictionary<string, Dictionary<string, AutomationElement>>();
    static int _snapshotSeq;

    class CuaFailure : Exception
    {
        public string Code;
        public CuaFailure(string code, string message) : base(message) { Code = code; }
    }

    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc lpEnumFunc, IntPtr lParam);
    delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int max);
    [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hWnd, StringBuilder text, int max);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr hWnd, ref POINT p);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int cmd);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr hWnd, IntPtr hdc, uint flags);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint dx, uint dy, int data, UIntPtr extra);
    [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, INPUT[] inputs, int size);
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO pgui);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);

    struct RECT { public int Left, Top, Right, Bottom; }
    struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] struct GUITHREADINFO
    {
        public int cbSize; public uint flags;
        public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret;
        public RECT rcCaret;
    }
    [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public UIntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public UIntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION u; }

    static object FromReq(Dictionary<string, object> d, string key)
    {
        object v; return d.TryGetValue(key, out v) ? v : null;
    }
    static string Str(Dictionary<string, object> d, string key, string fallback = "")
    {
        object v = FromReq(d, key); return v == null ? fallback : Convert.ToString(v);
    }
    static int Int(Dictionary<string, object> d, string key, int fallback = 0)
    {
        object v = FromReq(d, key); if (v == null) return fallback;
        try { return Convert.ToInt32(v); } catch { return fallback; }
    }
    static bool Bool(Dictionary<string, object> d, string key, bool fallback = false)
    {
        object v = FromReq(d, key); if (v == null) return fallback;
        try { return Convert.ToBoolean(v); } catch { return fallback; }
    }
    static IntPtr Hwnd(Dictionary<string, object> d)
    {
        long n;
        if (!long.TryParse(Str(d, "windowId"), out n) || n == 0) throw new CuaFailure("INVALID_ARGUMENT", "windowId is required");
        IntPtr h = new IntPtr(n);
        if (!IsWindow(h)) throw new CuaFailure("WINDOW_NOT_FOUND", "The selected window no longer exists (it may have been a transient popup closed by the previous action). Call app.getWindows(), then select the persistent main window by title/className; do not reuse a closed windowId.");
        // Never trust a raw HWND supplied by the model side: every observation/input request
        // must still belong to the application that the user authorized for this call.
        string appId = Str(d, "appId", "");
        if (appId.Length > 0 && !AppMatches(appId, h)) throw new CuaFailure("WINDOW_APP_MISMATCH", "The selected window does not belong to the authorized application");
        return h;
    }
    static string OneLine(string s, int max)
    {
        if (s == null) return "";
        s = s.Replace("\r", " ").Replace("\n", " ").Replace("\t", " ").Trim();
        return s.Length > max ? s.Substring(0, max) + "…" : s;
    }
    static string ExeOfProcess(int pid)
    {
        try { using (Process p = Process.GetProcessById(pid)) return p.MainModule.FileName; } catch { return ""; }
    }
    static string TitleOf(IntPtr h)
    {
        int len = GetWindowTextLength(h); if (len <= 0) return "";
        StringBuilder sb = new StringBuilder(len + 1); GetWindowText(h, sb, sb.Capacity); return sb.ToString();
    }
    static string ClassOf(IntPtr h)
    {
        StringBuilder sb = new StringBuilder(256); GetClassName(h, sb, sb.Capacity); return sb.ToString();
    }
    static List<IntPtr> TopWindows()
    {
        List<IntPtr> list = new List<IntPtr>();
        EnumWindows(delegate(IntPtr h, IntPtr l) { list.Add(h); return true; }, IntPtr.Zero);
        return list;
    }
    static bool AppMatches(string appId, IntPtr h)
    {
        uint pid; GetWindowThreadProcessId(h, out pid);
        if (appId.StartsWith("pid:", StringComparison.OrdinalIgnoreCase)) return appId.Substring(4) == pid.ToString();
        string exe = ExeOfProcess((int)pid);
        return exe.Length > 0 && string.Equals(Path.GetFullPath(exe), Path.GetFullPath(appId), StringComparison.OrdinalIgnoreCase);
    }
    static Dictionary<string, object> AppInfo(string id, string name, string exe, bool running, int windowCount, string title)
    {
        return new Dictionary<string, object> {
            {"id", id}, {"name", name}, {"displayName", name}, {"exePath", exe}, {"isRunning", running},
            {"windowCount", windowCount}, {"title", title}, {"identity", null}
        };
    }
    static List<Dictionary<string, object>> RunningApps()
    {
        Dictionary<string, Dictionary<string, object>> by = new Dictionary<string, Dictionary<string, object>>(StringComparer.OrdinalIgnoreCase);
        foreach (IntPtr h in TopWindows())
        {
            if (!IsWindowVisible(h)) continue;
            uint pid; GetWindowThreadProcessId(h, out pid);
            string exe = ExeOfProcess((int)pid); if (exe.Length == 0) continue;
            string title = TitleOf(h);
            int count; string first;
            Dictionary<string, object> cur;
            if (by.TryGetValue(exe, out cur))
            {
                count = Int(cur, "windowCount") + 1; first = Str(cur, "title");
                cur["windowCount"] = count; if (first.Length == 0) cur["title"] = title; continue;
            }
            string name = "";
            try { using (Process p = Process.GetProcessById((int)pid)) name = p.ProcessName; } catch { }
            if (name.Length == 0) name = Path.GetFileNameWithoutExtension(exe);
            by[exe] = AppInfo(exe, name, exe, true, 1, title);
        }
        return new List<Dictionary<string, object>>(by.Values);
    }
    static Dictionary<string, object> ListApps(Dictionary<string, object> req)
    {
        List<Dictionary<string, object>> apps = RunningApps();
        apps.Sort(delegate(Dictionary<string, object> a, Dictionary<string, object> b) { return Str(a, "name").CompareTo(Str(b, "name")); });
        return new Dictionary<string, object> { {"apps", apps} };
    }
    static Dictionary<string, object> FindApps(Dictionary<string, object> req)
    {
        string q = Str(req, "query").Trim(); int max = Int(req, "maxAppMatches", 20);
        List<Dictionary<string, object>> all = RunningApps();
        List<Dictionary<string, object>> hits = new List<Dictionary<string, object>>();
        string qPath = "";
        try { if (Path.IsPathRooted(q)) qPath = Path.GetFullPath(q); } catch { }
        foreach (Dictionary<string, object> a in all)
        {
            if (q.Length == 0 || Str(a, "id").IndexOf(q, StringComparison.OrdinalIgnoreCase) >= 0
                || Str(a, "name").IndexOf(q, StringComparison.OrdinalIgnoreCase) >= 0) { hits.Add(a); continue; }
        }
        if (qPath.Length > 0 && File.Exists(qPath) && !hits.Exists(delegate(Dictionary<string, object> a) { return Str(a, "id").Equals(qPath, StringComparison.OrdinalIgnoreCase); }))
        {
            hits.Add(AppInfo(qPath, Path.GetFileNameWithoutExtension(qPath), qPath, false, 0, ""));
        }
        if (q.Length > 0 && hits.Count > max) throw new CuaFailure("AMBIGUOUS_APP", "Too many matching applications; refine the query");
        return new Dictionary<string, object> { {"apps", hits} };
    }
    static Dictionary<string, object> GetWindows(Dictionary<string, object> req)
    {
        string appId = Str(req, "appId"); if (appId.Length == 0) throw new CuaFailure("INVALID_ARGUMENT", "appId is required");
        List<Dictionary<string, object>> primary = new List<Dictionary<string, object>>();
        List<Dictionary<string, object>> secondary = new List<Dictionary<string, object>>();
        foreach (IntPtr h in TopWindows())
        {
            if (!AppMatches(appId, h)) continue;
            if (!IsWindowVisible(h)) continue;
            RECT r; GetWindowRect(h, out r); int len = GetWindowTextLength(h);
            string title = TitleOf(h), cls = ClassOf(h);
            bool owned = GetWindow(h, 4) != IntPtr.Zero; // GW_OWNER: dialogs/tooltips/popups owned by another window
            Dictionary<string, object> row = new Dictionary<string, object> {
                {"windowId", h.ToInt64().ToString()}, {"title", title}, {"className", cls},
                {"pid", (int)GetPid(h)}, {"x", r.Left}, {"y", r.Top}, {"width", Math.Max(0, r.Right-r.Left)}, {"height", Math.Max(0, r.Bottom-r.Top)},
                {"isVisible", IsWindowVisible(h)}, {"isMinimized", IsIconic(h)}, {"isOwned", owned},
                {"isCloaked", false}, {"hasContent", true}
            };
            // Keep persistent main windows first so the common "windows[0]" choice does not
            // land on Word's transient "Net UI Tool Window" / tooltip / menu popup.
            if (owned || title.Length == 0) secondary.Add(row); else primary.Add(row);
        }
        primary.AddRange(secondary);
        return new Dictionary<string, object> { {"windows", primary} };
    }
    static uint GetPid(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); return p; }
    static Dictionary<string, object> LaunchApp(Dictionary<string, object> req)
    {
        string exe = Str(req, "exePath"); if (!File.Exists(exe)) throw new CuaFailure("APP_NOT_FOUND", "Executable not found: " + exe);
        try { Process.Start(new ProcessStartInfo { FileName = exe, UseShellExecute = true }); }
        catch (Exception e) { throw new CuaFailure("LAUNCH_FAILED", e.Message); }
        return new Dictionary<string, object> { {"launched", true} };
    }
    static Dictionary<string, object> Activate(Dictionary<string, object> req)
    {
        IntPtr h = Hwnd(req);
        if (IsIconic(h)) ShowWindow(h, 9);
        bool ok = SetForegroundWindow(h);
        return new Dictionary<string, object> { {"dispatched", true}, {"foregroundChanged", ok}, {"windowId", h.ToInt64().ToString()} };
    }
    static Dictionary<string, object> ShowWin(Dictionary<string, object> req)
    {
        IntPtr h = Hwnd(req); ShowWindow(h, 9);
        return new Dictionary<string, object> { {"dispatched", true}, {"windowId", h.ToInt64().ToString()}, {"foregroundChanged", null} };
    }
    static string DescribeElement(AutomationElement el, string id, int depth)
    {
        string type = el.Current.ControlType.ProgrammaticName.Replace("ControlType.", "");
        string name = OneLine(el.Current.Name, 160);
        string aid = OneLine(el.Current.AutomationId, 80);
        bool enabled = el.Current.IsEnabled, off = el.Current.IsOffscreen;
        StringBuilder b = new StringBuilder(); b.Append(' ', depth * 2);
        b.Append("- [").Append(id).Append("] ").Append(type).Append(" \"").Append(name.Replace("\"", "'")).Append('"');
        if (aid.Length > 0) b.Append(" id=").Append(aid);
        if (!enabled) b.Append(" [disabled]");
        if (off) b.Append(" [offscreen]");
        try { object p; if (el.TryGetCurrentPattern(InvokePattern.Pattern, out p)) b.Append(" [invoke]"); } catch { }
        try
        {
            object p;
            if (el.TryGetCurrentPattern(ValuePattern.Pattern, out p))
            {
                bool readOnly = true;
                try { readOnly = ((ValuePattern)p).Current.IsReadOnly; } catch { }
                if (!readOnly) b.Append(" [setValue]");
            }
        }
        catch { }
        try { object p; if (el.TryGetCurrentPattern(TogglePattern.Pattern, out p)) b.Append(" [toggle]"); } catch { }
        try { object p; if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p)) b.Append(" [select]"); } catch { }
        try { object p; if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out p)) b.Append(" [expand]"); } catch { }
        try
        {
            object vp;
            if (el.TryGetCurrentPattern(ValuePattern.Pattern, out vp))
            {
                string value = OneLine(((ValuePattern)vp).Current.Value, 160);
                if (value.Length > 0) b.Append(" value=\"").Append(value.Replace("\"", "'")).Append('"');
            }
        }
        catch { }
        try
        {
            object tp;
            if (el.TryGetCurrentPattern(TogglePattern.Pattern, out tp))
                b.Append(((TogglePattern)tp).Current.ToggleState == ToggleState.On ? " [checked]" : " [unchecked]");
        }
        catch { }
        try
        {
            object sp;
            if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out sp) && ((SelectionItemPattern)sp).Current.IsSelected) b.Append(" [selected]");
        }
        catch { }
        return b.ToString();
    }
    static void Walk(AutomationElement el, TreeWalker walker, int depth, int maxDepth, int maxElements, List<string> lines, Dictionary<string, AutomationElement> map, ref int count)
    {
        if (count >= maxElements) return;
        string id = "e" + (count + 1); count++; map[id] = el;
        lines.Add(DescribeElement(el, id, depth));
        if (depth >= maxDepth || count >= maxElements) return;
        AutomationElement child = null;
        try { child = walker.GetFirstChild(el); } catch { }
        while (child != null && count < maxElements)
        {
            Walk(child, walker, depth + 1, maxDepth, maxElements, lines, map, ref count);
            try { child = walker.GetNextSibling(child); } catch { child = null; }
        }
    }
    static Dictionary<string, object> GetTree(Dictionary<string, object> req)
    {
        IntPtr h = Hwnd(req); int maxElements = Math.Max(1, Math.Min(5000, Int(req, "maxElements", 2000)));
        int maxDepth = Math.Max(1, Math.Min(50, Int(req, "maxDepth", 25)));
        AutomationElement root;
        try { root = AutomationElement.FromHandle(h); } catch (Exception e) { throw new CuaFailure("AX_UNAVAILABLE", e.Message); }
        if (root == null) throw new CuaFailure("AX_UNAVAILABLE", "Unable to read the accessibility root");
        string snapId = "snap-" + (++_snapshotSeq) + "-" + Guid.NewGuid().ToString("N").Substring(0, 8);
        Dictionary<string, AutomationElement> map = new Dictionary<string, AutomationElement>();
        List<string> lines = new List<string>(); int count = 0;
        try { Walk(root, TreeWalker.ControlViewWalker, 0, maxDepth, maxElements, lines, map, ref count); }
        catch (Exception e) { if (count == 0) throw new CuaFailure("AX_UNAVAILABLE", e.Message); }
        Snapshots[snapId] = map;
        return new Dictionary<string, object> { {"snapshotId", snapId}, {"tree", string.Join("\n", lines.ToArray())}, {"elementCount", count}, {"truncated", count >= maxElements} };
    }
    static AutomationElement Element(Dictionary<string, object> req, out Dictionary<string, AutomationElement> map)
    {
        string sid = Str(req, "snapshotId"); if (!Snapshots.TryGetValue(sid, out map)) throw new CuaFailure("STALE_SNAPSHOT", "The accessibility snapshot is no longer valid; read a new tree");
        string id = Str(req, "elementId"); AutomationElement el;
        if (!map.TryGetValue(id, out el)) throw new CuaFailure("STALE_SNAPSHOT", "Unknown element id: " + id);
        return el;
    }
    static Dictionary<string, object> Invoke(Dictionary<string, object> req)
    {
        Dictionary<string, AutomationElement> map; AutomationElement el = Element(req, out map);
        try
        {
            object p;
            if (el.TryGetCurrentPattern(InvokePattern.Pattern, out p)) { ((InvokePattern)p).Invoke(); return new Dictionary<string, object> { {"dispatched", true}, {"action", "invoke"} }; }
            if (el.TryGetCurrentPattern(TogglePattern.Pattern, out p)) { ((TogglePattern)p).Toggle(); return new Dictionary<string, object> { {"dispatched", true}, {"action", "toggle"} }; }
            if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p)) { ((SelectionItemPattern)p).Select(); return new Dictionary<string, object> { {"dispatched", true}, {"action", "select"} }; }
            if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out p))
            {
                ExpandCollapsePattern ep = (ExpandCollapsePattern)p;
                if (ep.Current.ExpandCollapseState == ExpandCollapseState.Expanded) ep.Collapse(); else ep.Expand();
                return new Dictionary<string, object> { {"dispatched", true}, {"action", "expand"} };
            }
        }
        catch (Exception e) { throw new CuaFailure("ACTION_FAILED", e.Message); }
        // DSH contract: an element without an applicable default action is a normal
        // negative ActionResult (dispatched:false), not a failed tool execution.
        return new Dictionary<string, object> { {"dispatched", false}, {"reason", "NO_DEFAULT_ACTION"}, {"message", "This element has no default invocation action; inspect the tree action markers and use coordinate click, pressKey or typeText instead."} };
    }
    static Dictionary<string, object> SetValue(Dictionary<string, object> req)
    {
        Dictionary<string, AutomationElement> map; AutomationElement el = Element(req, out map);
        object p;
        if (!el.TryGetCurrentPattern(ValuePattern.Pattern, out p)) return new Dictionary<string, object> { {"dispatched", false}, {"reason", "VALUE_PATTERN_UNAVAILABLE"}, {"message", "This element does not support ValuePattern; inspect the tree for a [setValue] marker or use coordinate click, pressKey and typeText."} };
        try { if (((ValuePattern)p).Current.IsReadOnly) return new Dictionary<string, object> { {"dispatched", false}, {"reason", "VALUE_READ_ONLY"}, {"message", "This control's ValuePattern is read-only; use another input path."} }; } catch { }
        try { ((ValuePattern)p).SetValue(Str(req, "value")); return new Dictionary<string, object> { {"dispatched", true} }; }
        catch (Exception e) { throw new CuaFailure("ACTION_FAILED", e.Message); }
    }
    static Dictionary<string, object> GetRect(Dictionary<string, object> req)
    {
        IntPtr h = Hwnd(req); RECT r; GetWindowRect(h, out r);
        return new Dictionary<string, object> { {"x", r.Left}, {"y", r.Top}, {"width", Math.Max(0, r.Right-r.Left)}, {"height", Math.Max(0, r.Bottom-r.Top)} };
    }
    static Bitmap Resize(Bitmap src, int maxEdge)
    {
        int w = src.Width, h = src.Height; double s = Math.Min(1.0, (double)maxEdge / Math.Max(w, h));
        if (s >= 1.0) return null;
        int nw = Math.Max(1, (int)Math.Round(w * s)), nh = Math.Max(1, (int)Math.Round(h * s));
        Bitmap dst = new Bitmap(nw, nh, PixelFormat.Format32bppArgb);
        using (Graphics g = Graphics.FromImage(dst)) g.DrawImage(src, 0, 0, nw, nh);
        return dst;
    }
    static Dictionary<string, object> Screenshot(Dictionary<string, object> req)
    {
        IntPtr h = Hwnd(req); if (IsIconic(h)) throw new CuaFailure("WINDOW_MINIMIZED", "Restore the window before taking a screenshot");
        RECT r; if (!GetWindowRect(h, out r)) throw new CuaFailure("WINDOW_NOT_FOUND", "Unable to read window bounds");
        int w = r.Right - r.Left, hh = r.Bottom - r.Top; if (w <= 0 || hh <= 0) throw new CuaFailure("WINDOW_NOT_FOUND", "Window has empty bounds");
        int maxEdge = Math.Max(256, Math.Min(4096, Int(req, "maxEdge", 2048)));
        int maxBytes = Math.Max(65536, Math.Min(8 * 1024 * 1024, Int(req, "maxBytes", 2097152)));
        Bitmap bmp = new Bitmap(w, hh, PixelFormat.Format32bppArgb);
        try
        {
            using (Graphics g = Graphics.FromImage(bmp))
            {
                IntPtr hdc = g.GetHdc(); bool ok = false;
                try { ok = PrintWindow(h, hdc, 2); } catch { }
                g.ReleaseHdc(hdc);
                if (!ok) g.CopyFromScreen(r.Left, r.Top, 0, 0, new Size(w, hh), CopyPixelOperation.SourceCopy);
            }
            int loop = 0; Bitmap cur = bmp; long bytes = 0;
            while (loop++ < 6)
            {
                using (MemoryStream ms = new MemoryStream()) { cur.Save(ms, ImageFormat.Png); bytes = ms.Length; }
                if (cur.Width <= maxEdge && cur.Height <= maxEdge && bytes <= maxBytes) break;
                double bySize = (double)maxBytes / Math.Max(1, bytes);
                double byEdge = Math.Min(1.0, (double)maxEdge / Math.Max(cur.Width, cur.Height));
                double scale = Math.Min(0.85, Math.Sqrt(bySize) * 0.95) * Math.Min(1.0, byEdge);
                if (scale >= 0.99) scale = 0.85;
                int nw = Math.Max(1, (int)(cur.Width * scale)), nh = Math.Max(1, (int)(cur.Height * scale));
                Bitmap next = new Bitmap(nw, nh, PixelFormat.Format32bppArgb); using (Graphics g = Graphics.FromImage(next)) g.DrawImage(cur, 0, 0, nw, nh);
                if (!object.ReferenceEquals(cur, bmp)) cur.Dispose(); cur = next;
            }
            string b64; int outW = cur.Width, outH = cur.Height;
            using (MemoryStream ms = new MemoryStream()) { cur.Save(ms, ImageFormat.Png); b64 = Convert.ToBase64String(ms.ToArray()); }
            if (!object.ReferenceEquals(cur, bmp)) cur.Dispose();
            return new Dictionary<string, object> { {"mime", "image/png"}, {"data", b64}, {"width", outW}, {"height", outH}, {"sourceWidth", w}, {"sourceHeight", hh} };
        }
        finally { bmp.Dispose(); }
    }
    static byte[] Mods(Dictionary<string, object> req)
    {
        List<byte> list = new List<byte>(); object raw;
        if (!req.TryGetValue("modifiers", out raw)) return list.ToArray();
        object[] arr = raw as object[]; if (arr == null) { System.Collections.ArrayList al = raw as System.Collections.ArrayList; if (al != null) arr = al.ToArray(); }
        if (arr == null) return list.ToArray();
        foreach (object o in arr) { string k = Convert.ToString(o).ToLowerInvariant();
            if (k == "ctrl" || k == "control") list.Add(0x11); else if (k == "shift") list.Add(0x10); else if (k == "alt") list.Add(0x12); else if (k == "win") list.Add(0x5B); }
        return list.ToArray();
    }
    static int Vk(string key)
    {
        string k = (key ?? "").Trim(); if (k.Length == 1) return char.ToUpperInvariant(k[0]);
        switch (k.ToLowerInvariant())
        {
            case "enter": return 0x0D; case "return": return 0x0D; case "tab": return 0x09; case "escape": case "esc": return 0x1B;
            case "space": return 0x20; case "backspace": return 0x08; case "delete": case "del": return 0x2E; case "insert": return 0x2D;
            case "up": case "arrowup": return 0x26; case "down": case "arrowdown": return 0x28; case "left": case "arrowleft": return 0x25; case "right": case "arrowright": return 0x27;
            case "home": return 0x24; case "end": return 0x23; case "pageup": return 0x21; case "pagedown": return 0x22;
            case "ctrl": return 0x11; case "shift": return 0x10; case "alt": return 0x12; case "win": return 0x5B;
        }
        if (k.Length >= 2 && (k[0] == 'f' || k[0] == 'F')) { int n; if (int.TryParse(k.Substring(1), out n) && n >= 1 && n <= 24) return 0x70 + n - 1; }
        throw new CuaFailure("INVALID_ARGUMENT", "Unknown key name: " + key);
    }
    static void EnsureForeground(IntPtr h)
    {
        IntPtr fg = GetForegroundWindow(); if (fg == IntPtr.Zero) throw new CuaFailure("TARGET_NOT_FOREGROUND", "No foreground window");
        if (fg != h && GetAncestor(fg, 2) != h && GetAncestor(fg, 2) != GetAncestor(h, 2)) throw new CuaFailure("TARGET_NOT_FOREGROUND", "The target window must be in the foreground for system input");
    }
    static int AbsX(IntPtr h, int x) { RECT r; GetWindowRect(h, out r); return r.Left + x; }
    static int AbsY(IntPtr h, int y) { RECT r; GetWindowRect(h, out r); return r.Top + y; }
    static void ClientPoint(IntPtr h, int x, int y, out int cx, out int cy)
    {
        RECT wr; GetWindowRect(h, out wr); POINT p = new POINT { X = 0, Y = 0 }; ClientToScreen(h, ref p); cx = x - (p.X - wr.Left); cy = y - (p.Y - wr.Top);
    }
    // Window-directed keyboard messages should go to the thread's focused child control
    // (for example a WinForms TextBox), not always to the top-level frame HWND.
    static IntPtr BackgroundInputTarget(Dictionary<string, object> req, IntPtr h)
    {
        try
        {
            uint pid; uint tid = GetWindowThreadProcessId(h, out pid);
            GUITHREADINFO gi = new GUITHREADINFO(); gi.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
            if (GetGUIThreadInfo(tid, ref gi) && gi.hwndFocus != IntPtr.Zero && IsWindow(gi.hwndFocus) && AppMatches(Str(req, "appId"), gi.hwndFocus)) return gi.hwndFocus;
        }
        catch { }
        return h;
    }
    static IntPtr LP(int x, int y) { return new IntPtr(((y & 0xFFFF) << 16) | (x & 0xFFFF)); }
    static void ModsDown(byte[] mods) { foreach (byte m in mods) keybd_event(m, 0, 0, UIntPtr.Zero); }
    static void ModsUp(byte[] mods) { for (int i = mods.Length - 1; i >= 0; i--) keybd_event(mods[i], 0, 2, UIntPtr.Zero); }
    static Dictionary<string, object> Click(Dictionary<string, object> req)
    {
        IntPtr h = Hwnd(req); int x = Int(req, "x"), y = Int(req, "y"); string button = Str(req, "button", "left");
        bool system = Bool(req, "useSystemInput", false); int count = Math.Max(1, Math.Min(3, Int(req, "clickCount", 1))); int hold = Math.Max(0, Math.Min(5000, Int(req, "holdMs", 0)));
        if (system)
        {
            EnsureForeground(h); SetCursorPos(AbsX(h, x), AbsY(h, y)); byte[] mods = Mods(req); ModsDown(mods);
            uint down = button == "right" ? 0x0008u : button == "middle" ? 0x0020u : 0x0002u; uint up = down * 2;
            for (int i = 0; i < count; i++) { mouse_event(down, 0, 0, 0, UIntPtr.Zero); if (hold > 0) Thread.Sleep(hold); mouse_event(up, 0, 0, 0, UIntPtr.Zero); }
            ModsUp(mods); return new Dictionary<string, object> { {"dispatched", true}, {"hoverRoute", "system-pointer"}, {"foregroundChanged", null} };
        }
        int cx, cy; ClientPoint(h, x, y, out cx, out cy); uint md = button == "right" ? 0x0204u : button == "middle" ? 0x0207u : 0x0201u; uint mu = button == "right" ? 0x0205u : button == "middle" ? 0x0208u : 0x0202u;
        IntPtr wp = new IntPtr(button == "right" ? 2 : button == "middle" ? 0x10 : 1);
        for (int i = 0; i < count; i++) { PostMessage(h, 0x0200, IntPtr.Zero, LP(cx, cy)); PostMessage(h, md, wp, LP(cx, cy)); if (hold > 0) Thread.Sleep(hold); PostMessage(h, mu, IntPtr.Zero, LP(cx, cy)); }
        return new Dictionary<string, object> { {"dispatched", true}, {"hoverRoute", "window-message"}, {"foregroundChanged", null} };
    }
    static Dictionary<string, object> ClickElement(Dictionary<string, object> req)
    {
        Dictionary<string, AutomationElement> map; AutomationElement el = Element(req, out map); RECT r = el.Current.BoundingRectangle.IsEmpty ? new RECT() : new RECT();
        System.Windows.Rect b = el.Current.BoundingRectangle; if (b.IsEmpty) throw new CuaFailure("ELEMENT_HAS_NO_BOUNDS", "The element has no screen bounds");
        IntPtr h = Hwnd(req); RECT wr; GetWindowRect(h, out wr);
        bool system = Bool(req, "useSystemInput", false); IntPtr target = h; RECT tr = wr;
        // Classic Win32 controls expose their own HWND. Posting to that control makes
        // window-directed clicks work for WinForms/native dialogs without touching the desktop pointer.
        if (!system)
        {
            try
            {
                int nativeHwnd = el.Current.NativeWindowHandle;
                if (nativeHwnd != 0)
                {
                    IntPtr child = new IntPtr(nativeHwnd);
                    if (child != h && IsWindow(child) && AppMatches(Str(req, "appId"), child)) { target = child; GetWindowRect(target, out tr); }
                }
            }
            catch { }
        }
        // BoundingRectangle is in desktop screen coordinates; Click/Drag/Scroll take coordinates
        // relative to the selected window rectangle (the same space as its screenshot).
        int sx = (int)(b.Left + b.Width / 2), sy = (int)(b.Top + b.Height / 2);
        int rx = sx - tr.Left, ry = sy - tr.Top;
        try { return Click(new Dictionary<string, object> { {"appId", Str(req, "appId")}, {"windowId", target.ToInt64().ToString()}, {"x", rx}, {"y", ry}, {"button", Str(req, "button", "left")}, {"useSystemInput", system} }); }
        catch (CuaFailure) { throw; }
    }
    static Dictionary<string, object> Drag(Dictionary<string, object> req)
    {
        IntPtr h = Hwnd(req); int x1 = Int(req, "fromX"), y1 = Int(req, "fromY"), x2 = Int(req, "toX"), y2 = Int(req, "toY");
        bool system = Bool(req, "useSystemInput", false); string button = Str(req, "button", "left"); int steps = 12;
        if (system)
        {
            EnsureForeground(h); SetCursorPos(AbsX(h, x1), AbsY(h, y1)); uint down = button == "right" ? 0x0008u : button == "middle" ? 0x0020u : 0x0002u; mouse_event(down, 0, 0, 0, UIntPtr.Zero);
            for (int i = 1; i <= steps; i++) { int x = x1 + (x2 - x1) * i / steps, y = y1 + (y2 - y1) * i / steps; SetCursorPos(AbsX(h, x), AbsY(h, y)); Thread.Sleep(8); }
            mouse_event(down * 2, 0, 0, 0, UIntPtr.Zero); return new Dictionary<string, object> { {"dispatched", true}, {"hoverRoute", "system-pointer"} };
        }
        int cx, cy; ClientPoint(h, x1, y1, out cx, out cy); uint md = button == "right" ? 0x0204u : button == "middle" ? 0x0207u : 0x0201u; uint mu = button == "right" ? 0x0205u : button == "middle" ? 0x0208u : 0x0202u;
        PostMessage(h, 0x0200, IntPtr.Zero, LP(cx, cy)); PostMessage(h, md, new IntPtr(1), LP(cx, cy));
        for (int i = 1; i <= steps; i++) { int x = x1 + (x2 - x1) * i / steps, y = y1 + (y2 - y1) * i / steps; ClientPoint(h, x, y, out cx, out cy); PostMessage(h, 0x0200, new IntPtr(1), LP(cx, cy)); Thread.Sleep(5); }
        ClientPoint(h, x2, y2, out cx, out cy); PostMessage(h, mu, IntPtr.Zero, LP(cx, cy)); return new Dictionary<string, object> { {"dispatched", true}, {"hoverRoute", "window-message"} };
    }
    static Dictionary<string, object> Scroll(Dictionary<string, object> req)
    {
        IntPtr h = Hwnd(req); bool system = Bool(req, "useSystemInput", true); int x = Int(req, "x"), y = Int(req, "y"); int dy = Int(req, "deltaLinesY"), dx = Int(req, "deltaLinesX");
        if (!system) throw new CuaFailure("NOT_SUPPORTED", "scroll uses the system pointer on Windows; enable system input and use the foreground window");
        EnsureForeground(h); SetCursorPos(AbsX(h, x), AbsY(h, y)); if (dy != 0) mouse_event(0x0800u, 0, 0, dy * 120, UIntPtr.Zero); if (dx != 0) mouse_event(0x1000u, 0, 0, dx * 120, UIntPtr.Zero);
        return new Dictionary<string, object> { {"dispatched", true}, {"hoverRoute", "system-pointer"} };
    }
    static Dictionary<string, object> PressKey(Dictionary<string, object> req)
    {
        IntPtr h = Hwnd(req); int vk = Vk(Str(req, "key")); bool system = Bool(req, "useSystemInput", false); byte[] mods = Mods(req);
        if (system)
        {
            EnsureForeground(h); ModsDown(mods); byte scan = (byte)MapVirtualKey((uint)vk, 0); keybd_event((byte)vk, scan, 0, UIntPtr.Zero); keybd_event((byte)vk, scan, 2, UIntPtr.Zero); ModsUp(mods);
            return new Dictionary<string, object> { {"dispatched", true}, {"foregroundChanged", null} };
        }
        IntPtr target = BackgroundInputTarget(req, h);
        foreach (byte m in mods) PostMessage(target, 0x0100, new IntPtr(m), new IntPtr(1));
        PostMessage(target, 0x0100, new IntPtr(vk), new IntPtr(1)); PostMessage(target, 0x0101, new IntPtr(vk), new IntPtr(0xC0000001));
        for (int i = mods.Length - 1; i >= 0; i--) PostMessage(target, 0x0101, new IntPtr(mods[i]), new IntPtr(0xC0000001));
        return new Dictionary<string, object> { {"dispatched", true}, {"foregroundChanged", null} };
    }
    static Dictionary<string, object> TypeText(Dictionary<string, object> req)
    {
        IntPtr h = Hwnd(req); string text = Str(req, "text"); bool system = Bool(req, "useSystemInput", false);
        if (system)
        {
            EnsureForeground(h);
            foreach (char ch in text)
            {
                INPUT[] a = new INPUT[2];
                for (int i = 0; i < 2; i++) { a[i].type = 1; a[i].u.ki.wVk = 0; a[i].u.ki.wScan = ch; a[i].u.ki.dwFlags = 4u | (i == 1 ? 2u : 0u); }
                SendInput(2, a, Marshal.SizeOf(typeof(INPUT)));
            }
            return new Dictionary<string, object> { {"dispatched", true}, {"foregroundChanged", null} };
        }
        IntPtr target = BackgroundInputTarget(req, h);
        foreach (char ch in text) PostMessage(target, 0x0102, new IntPtr(ch), new IntPtr(1));
        return new Dictionary<string, object> { {"dispatched", true}, {"foregroundChanged", null} };
    }
    static Dictionary<string, object> MouseMove(Dictionary<string, object> req)
    {
        IntPtr h = Hwnd(req); bool system = Bool(req, "useSystemInput", false);
        if (system)
        {
            EnsureForeground(h); int x = Int(req, "x"), y = Int(req, "y");
            if (Bool(req, "moveBy", false)) { POINT p; GetCursorPos(out p); x = p.X + x; y = p.Y + y; } else { x = AbsX(h, x); y = AbsY(h, y); }
            SetCursorPos(x, y); return new Dictionary<string, object> { {"dispatched", true}, {"hoverRoute", "system-pointer"}, {"systemPointerMoved", true} };
        }
        int xx = Int(req, "x"), yy = Int(req, "y"); if (Bool(req, "moveBy", false)) { xx = 400 + xx; yy = 300 + yy; }
        int cx, cy; ClientPoint(h, xx, yy, out cx, out cy); PostMessage(h, 0x0200, IntPtr.Zero, LP(cx, cy));
        return new Dictionary<string, object> { {"dispatched", true}, {"hoverRoute", "window-message"}, {"systemPointerMoved", false} };
    }
    static Dictionary<string, object> Dispatch(string method, Dictionary<string, object> req)
    {
        switch (method)
        {
            case "capabilities": return new Dictionary<string, object> { {"platform", "windows"}, {"methods", new string[] {"listApps","findApps","getWindows","getAccessibilityTree","getScreenshot","invoke","setValue","click","drag","scroll","pressKey","typeText","mouseMove","activate","show","launch"}}, {"keyboard", new string[] {"window","system"}}, {"appAccessibility", false}, {"systemInput", true} };
            case "listApps": return ListApps(req);
            case "findApps": return FindApps(req);
            case "getWindows": return GetWindows(req);
            case "launch": return LaunchApp(req);
            case "activate": return Activate(req);
            case "show": return ShowWin(req);
            case "getRect": return GetRect(req);
            case "getAccessibilityTree": return GetTree(req);
            case "getScreenshot": return Screenshot(req);
            case "invoke": return Invoke(req);
            case "setValue": return SetValue(req);
            case "click": return Click(req);
            case "clickElement": return ClickElement(req);
            case "drag": return Drag(req);
            case "scroll": return Scroll(req);
            case "pressKey": return PressKey(req);
            case "typeText": return TypeText(req);
            case "mouseMove": return MouseMove(req);
            default: throw new CuaFailure("NOT_SUPPORTED", "Unknown helper method: " + method);
        }
    }
    static void Respond(Dictionary<string, object> res)
    {
        try { Console.WriteLine(Json.Serialize(res)); Console.Out.Flush(); } catch { }
    }
    static int Main()
    {
        try { SetProcessDPIAware(); } catch { }
        Console.InputEncoding = Encoding.UTF8; Console.OutputEncoding = Encoding.UTF8;
        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            if (line.Trim().Length == 0) continue;
            string id = "";
            try
            {
                Dictionary<string, object> req = Json.Deserialize<Dictionary<string, object>>(line);
                id = Str(req, "id"); string method = Str(req, "method");
                Dictionary<string, object> data = Dispatch(method, req);
                data["ok"] = true; data["id"] = id; Respond(data);
            }
            catch (CuaFailure f) { Respond(new Dictionary<string, object> { {"id", id}, {"ok", false}, {"code", f.Code}, {"error", f.Message} }); }
            catch (Exception e) { Respond(new Dictionary<string, object> { {"id", id}, {"ok", false}, {"code", "NATIVE_ERROR"}, {"error", e.Message} }); }
        }
        return 0;
    }
}
