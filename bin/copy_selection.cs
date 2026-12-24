using System;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows;
using System.Windows.Automation;

class Program {
    [DllImport("user32.dll")]
    static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

    [DllImport("user32.dll")]
    static extern short GetAsyncKeyState(int vKey);

    [DllImport("user32.dll")]
    static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern bool GetCursorPos(out POINT lpPoint);

    [DllImport("user32.dll")]
    static extern bool SetCursorPos(int X, int Y);

    [DllImport("user32.dll")]
    static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);

    [DllImport("user32.dll")]
    static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

    // Native Win32 Clipboard API (100% reliable in headless/console processes without WinForms/OLE)
    [DllImport("user32.dll", SetLastError = true)]
    static extern bool OpenClipboard(IntPtr hWndNewOwner);

    [DllImport("user32.dll", SetLastError = true)]
    static extern bool CloseClipboard();

    [DllImport("user32.dll", SetLastError = true)]
    static extern bool EmptyClipboard();

    [DllImport("user32.dll", SetLastError = true)]
    static extern IntPtr GetClipboardData(uint uFormat);

    [DllImport("user32.dll", SetLastError = true)]
    static extern IntPtr SetClipboardData(uint uFormat, IntPtr hMem);

    [DllImport("user32.dll")]
    static extern bool IsClipboardFormatAvailable(uint format);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr GlobalAlloc(uint uFlags, UIntPtr dwBytes);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr GlobalLock(IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GlobalUnlock(IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr GlobalFree(IntPtr hMem);

    [StructLayout(LayoutKind.Sequential)]
    struct POINT {
        public int X;
        public int Y;
    }

    const uint CF_UNICODETEXT = 13;
    const uint GMEM_MOVEABLE = 0x0002;
    const int KEYEVENTF_KEYUP = 0x0002;
    const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    const uint MOUSEEVENTF_LEFTUP = 0x0004;

    const byte VK_MENU = 0x12;
    const byte VK_LMENU = 0xA4;
    const byte VK_RMENU = 0xA5;
    const byte VK_CONTROL = 0x11;
    const byte VK_LCONTROL = 0xA2;
    const byte VK_RCONTROL = 0xA3;
    const byte VK_SHIFT = 0x10;
    const byte VK_LSHIFT = 0xA0;
    const byte VK_RSHIFT = 0xA1;
    const byte VK_C = 0x43;
    const byte VK_V = 0x56;
    const byte VK_Q = 0x51;
    const byte VK_W = 0x57;
    const byte VK_E = 0x45;
    const byte VK_S = 0x53;
    const byte VK_A = 0x41;
    const byte VK_RETURN = 0x0D;
    const byte VK_HOME = 0x24;
    const byte VK_END = 0x23;

    static void EnablePerMonitorDpiAwareness() {
        try {
            // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (HANDLE)-4
            if (SetProcessDpiAwarenessContext(new IntPtr(-4))) {
                return;
            }
        } catch {}
        try {
            SetProcessDPIAware();
        } catch {}
    }

    static bool IsKeyHeld(int vk) {
        return (GetAsyncKeyState(vk) & 0x8000) != 0;
    }

    static void ReleaseKeyIfHeld(byte vk) {
        if (IsKeyHeld(vk)) {
            keybd_event(vk, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
        }
    }

    static void SafeReleaseModifiers() {
        bool altHeld = IsKeyHeld(VK_MENU) || IsKeyHeld(VK_LMENU) || IsKeyHeld(VK_RMENU);
        if (altHeld) {
            keybd_event(VK_CONTROL, 0, 0, UIntPtr.Zero);
            keybd_event(VK_CONTROL, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
            keybd_event(VK_LMENU, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
            keybd_event(VK_RMENU, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
            keybd_event(VK_MENU, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
        }
        ReleaseKeyIfHeld(VK_LCONTROL);
        ReleaseKeyIfHeld(VK_RCONTROL);
        ReleaseKeyIfHeld(VK_CONTROL);
        ReleaseKeyIfHeld(VK_LSHIFT);
        ReleaseKeyIfHeld(VK_RSHIFT);
        ReleaseKeyIfHeld(VK_SHIFT);
        ReleaseKeyIfHeld(VK_Q);
        ReleaseKeyIfHeld(VK_W);
        ReleaseKeyIfHeld(VK_E);
        ReleaseKeyIfHeld(VK_S);
        ReleaseKeyIfHeld(VK_RETURN);
    }

    static void SendCtrlKey(byte vk) {
        keybd_event(VK_CONTROL, 0, 0, UIntPtr.Zero);
        Thread.Sleep(20);
        keybd_event(vk, 0, 0, UIntPtr.Zero);
        Thread.Sleep(30);
        keybd_event(vk, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
        Thread.Sleep(15);
        keybd_event(VK_CONTROL, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
    }

    static void SelectCurrentLine() {
        keybd_event(VK_END, 0, 0, UIntPtr.Zero);
        Thread.Sleep(15);
        keybd_event(VK_END, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
        Thread.Sleep(15);

        keybd_event(VK_SHIFT, 0, 0, UIntPtr.Zero);
        Thread.Sleep(15);
        keybd_event(VK_HOME, 0, 0, UIntPtr.Zero);
        Thread.Sleep(25);
        keybd_event(VK_HOME, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
        keybd_event(VK_SHIFT, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
        Thread.Sleep(25);
    }

    static bool SafeSetClipboardText(string text) {
        if (text == null) return false;
        byte[] bytes = Encoding.Unicode.GetBytes(text + "\0");
        for (int attempt = 0; attempt < 10; attempt++) {
            if (OpenClipboard(IntPtr.Zero)) {
                IntPtr hGlobal = IntPtr.Zero;
                try {
                    EmptyClipboard();
                    hGlobal = GlobalAlloc(GMEM_MOVEABLE, (UIntPtr)bytes.Length);
                    if (hGlobal != IntPtr.Zero) {
                        IntPtr ptr = GlobalLock(hGlobal);
                        if (ptr != IntPtr.Zero) {
                            Marshal.Copy(bytes, 0, ptr, bytes.Length);
                            GlobalUnlock(hGlobal);
                            if (SetClipboardData(CF_UNICODETEXT, hGlobal) != IntPtr.Zero) {
                                hGlobal = IntPtr.Zero; // Ownership transferred to Windows
                                return true;
                            }
                        }
                    }
                } finally {
                    if (hGlobal != IntPtr.Zero) {
                        GlobalFree(hGlobal);
                    }
                    CloseClipboard();
                }
            }
            Thread.Sleep(15);
        }
        return false;
    }

    static string SafeGetClipboardText() {
        for (int attempt = 0; attempt < 10; attempt++) {
            if (!IsClipboardFormatAvailable(CF_UNICODETEXT)) {
                return "";
            }
            if (OpenClipboard(IntPtr.Zero)) {
                try {
                    IntPtr handle = GetClipboardData(CF_UNICODETEXT);
                    if (handle == IntPtr.Zero) return "";
                    IntPtr ptr = GlobalLock(handle);
                    if (ptr == IntPtr.Zero) return "";
                    try {
                        return Marshal.PtrToStringUni(ptr) ?? "";
                    } finally {
                        GlobalUnlock(handle);
                    }
                } finally {
                    CloseClipboard();
                }
            }
            Thread.Sleep(15);
        }
        return "";
    }

    static bool IsValidInputRect(Rect r, string ctrlType) {
        if (r.IsEmpty || double.IsInfinity(r.Left) || double.IsInfinity(r.Top)) return false;
        if (r.Width <= 10 || r.Height <= 10) return false;
        // Never treat a full sidebar / document panel (e.g. 420x850) as a chat input box!
        if (r.Height > 320 || r.Width > 1400) return false;
        if (ctrlType == "ControlType.Window" || ctrlType == "ControlType.Pane" || ctrlType == "ControlType.TitleBar") {
            return false;
        }
        return true;
    }

    static void PrintFocusedElementInfo() {
        try {
            IntPtr hwnd = GetForegroundWindow();
            AutomationElement el = null;
            Rect r = Rect.Empty;
            string ctrlType = "";

            // First call wakes up Chromium/Electron UIA accessibility tree if not yet active
            for (int attempt = 0; attempt < 2; attempt++) {
                try {
                    el = AutomationElement.FocusedElement;
                    if (el != null) {
                        r = el.Current.BoundingRectangle;
                        try {
                            ctrlType = el.Current.ControlType != null ? el.Current.ControlType.ProgrammaticName : "";
                        } catch { ctrlType = ""; }
                        if (IsValidInputRect(r, ctrlType)) {
                            break;
                        }
                    }
                } catch {}
                if (attempt == 0) {
                    Thread.Sleep(45);
                }
            }

            if (el == null || !IsValidInputRect(r, ctrlType)) {
                return;
            }

            Console.WriteLine(string.Format(
                CultureInfo.InvariantCulture,
                "FOCUS_TARGET:{0}|{1}|{2}|{3}|{4}|{5}",
                hwnd.ToInt64(),
                Math.Round(r.Left),
                Math.Round(r.Top),
                Math.Round(r.Width),
                Math.Round(r.Height),
                ctrlType
            ));
        } catch {}
    }

    static bool IsFocusInsideRect(double left, double top, double width, double height) {
        try {
            AutomationElement cur = AutomationElement.FocusedElement;
            if (cur == null) return false;
            Rect r = cur.Current.BoundingRectangle;
            if (r.IsEmpty || double.IsInfinity(r.Left) || r.Width <= 0 || r.Height <= 0) return false;

            double cx = r.Left + r.Width / 2.0;
            double cy = r.Top + r.Height / 2.0;
            bool inside = cx >= left - 16 && cx <= left + width + 16 && cy >= top - 16 && cy <= top + height + 16;
            if (!inside) return false;

            // Ensure it's actually an editable input and not a giant outer container
            if (r.Height > 320 || r.Width > width + 120 || r.Height > height + 120) return false;
            return true;
        } catch {
            return false;
        }
    }

    static bool ParseFocusTarget(string focusTarget, out long hwndVal, out double left, out double top, out double width, out double height) {
        hwndVal = 0; left = 0; top = 0; width = 0; height = 0;
        if (string.IsNullOrWhiteSpace(focusTarget)) return false;
        string[] parts = focusTarget.Split('|');
        if (parts.Length < 5) return false;
        if (!long.TryParse(parts[0], NumberStyles.Integer, CultureInfo.InvariantCulture, out hwndVal)) return false;
        if (!double.TryParse(parts[1], NumberStyles.Float, CultureInfo.InvariantCulture, out left)) return false;
        if (!double.TryParse(parts[2], NumberStyles.Float, CultureInfo.InvariantCulture, out top)) return false;
        if (!double.TryParse(parts[3], NumberStyles.Float, CultureInfo.InvariantCulture, out width)) return false;
        if (!double.TryParse(parts[4], NumberStyles.Float, CultureInfo.InvariantCulture, out height)) return false;
        if (width <= 10 || height <= 10 || height > 320 || width > 1400) return false;
        return true;
    }

    static void ClickInsideRect(double left, double top, double width, double height) {
        double ptX = left + Math.Min(width / 2.0, 80.0);
        double ptY = top + Math.Min(height / 2.0, 24.0);

        POINT origCursor;
        bool hasCursor = GetCursorPos(out origCursor);

        SetCursorPos((int)Math.Round(ptX), (int)Math.Round(ptY));
        Thread.Sleep(20);
        mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
        Thread.Sleep(20);
        mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
        Thread.Sleep(75);

        if (hasCursor) {
            SetCursorPos(origCursor.X, origCursor.Y);
        }
    }

    // Returns true if we had to click to activate a cross-origin webview iframe (which collapses selection)
    static bool RestoreFocusTarget(string focusTarget, bool forceClick = false) {
        long hwndVal;
        double left, top, width, height;
        if (!ParseFocusTarget(focusTarget, out hwndVal, out left, out top, out width, out height)) {
            return false;
        }

        try {
            if (hwndVal != 0 && GetForegroundWindow() != new IntPtr(hwndVal)) {
                try { SetForegroundWindow(new IntPtr(hwndVal)); Thread.Sleep(35); } catch {}
            }

            if (forceClick) {
                ClickInsideRect(left, top, width, height);
                return true;
            }

            // 0. If workbench focus command ALREADY landed inside the input box, do NOT disturb it!
            if (IsFocusInsideRect(left, top, width, height)) {
                return false;
            }

            // 1. Try non-destructive UI Automation SetFocus() first (preserves selections when supported)
            double ptX = left + Math.Min(width / 2.0, 80.0);
            double ptY = top + Math.Min(height / 2.0, 24.0);
            try {
                AutomationElement target = AutomationElement.FromPoint(new System.Windows.Point(ptX, ptY));
                if (target != null) {
                    AutomationElement focusable = target;
                    TreeWalker walker = TreeWalker.ControlViewWalker;
                    for (int depth = 0; depth < 4 && focusable != null; depth++) {
                        try {
                            if (focusable.Current.IsKeyboardFocusable) {
                                break;
                            }
                            focusable = walker.GetParent(focusable);
                        } catch { break; }
                    }
                    if (focusable != null) {
                        focusable.SetFocus();
                        Thread.Sleep(70);
                    }
                }
            } catch {}

            if (IsFocusInsideRect(left, top, width, height)) {
                return false;
            }

            // 2. Fallback for cross-origin Electron/Chromium webview iframes (Codex, Antigravity Chat, etc.):
            ClickInsideRect(left, top, width, height);
            return true;
        } catch {
            return false;
        }
    }

    static string CopyWithMarker(bool selectAll, int timeoutMs) {
        string marker = "__SPELL_SEL_MARKER_" + Guid.NewGuid().ToString("N") + "__";
        if (!SafeSetClipboardText(marker)) {
            return "";
        }
        Thread.Sleep(15);
        if (selectAll) {
            SendCtrlKey(VK_A);
            Thread.Sleep(55);
        }
        SendCtrlKey(VK_C);
        int elapsed = 0;
        while (elapsed < timeoutMs) {
            Thread.Sleep(20);
            elapsed += 20;
            string cur = SafeGetClipboardText();
            if (!string.IsNullOrEmpty(cur) && cur != marker) {
                return cur;
            }
        }
        return "";
    }

    static string ReplaceCapturedSegment(string fullText, string originalText, string cleanText, out bool matched) {
        matched = false;
        if (string.IsNullOrWhiteSpace(originalText)) return fullText;

        string fullNorm = fullText.Replace("\r\n", "\n");
        string origNorm = originalText.Replace("\r\n", "\n");
        string cleanNorm = cleanText.Replace("\r\n", "\n");

        // 1. Exact full-input match
        if (fullNorm == origNorm) {
            matched = true;
            return cleanNorm;
        }
        if (fullNorm.Trim() == origNorm.Trim()) {
            int leadLen = 0;
            while (leadLen < fullNorm.Length && char.IsWhiteSpace(fullNorm[leadLen])) leadLen++;
            int trailLen = 0;
            while (trailLen < fullNorm.Length - leadLen && char.IsWhiteSpace(fullNorm[fullNorm.Length - 1 - trailLen])) trailLen++;
            string lead = fullNorm.Substring(0, leadLen);
            string trail = fullNorm.Substring(fullNorm.Length - trailLen);
            matched = true;
            return lead + cleanNorm.Trim() + trail;
        }

        // 2. Single-word selection: prefer whole-word boundary match (last occurrence)
        string origTrim = origNorm.Trim();
        if (Regex.IsMatch(origTrim, "^[A-Za-z0-9']+$")) {
            string escaped = Regex.Escape(origTrim);
            Regex wordRe = new Regex("(?<![A-Za-z0-9'])" + escaped + "(?![A-Za-z0-9'])");
            MatchCollection matches = wordRe.Matches(fullNorm);
            if (matches.Count > 0) {
                Match last = matches[matches.Count - 1];
                matched = true;
                return fullNorm.Substring(0, last.Index) + cleanNorm.Trim() + fullNorm.Substring(last.Index + last.Length);
            }
        }

        // 3. Exact substring match (last occurrence)
        int exactIdx = fullNorm.LastIndexOf(origNorm, StringComparison.Ordinal);
        if (exactIdx >= 0) {
            matched = true;
            return fullNorm.Substring(0, exactIdx) + cleanNorm + fullNorm.Substring(exactIdx + origNorm.Length);
        }

        // 4. Trimmed substring match (last occurrence)
        int trimIdx = fullNorm.LastIndexOf(origTrim, StringComparison.Ordinal);
        if (trimIdx >= 0) {
            matched = true;
            return fullNorm.Substring(0, trimIdx) + cleanNorm.Trim() + fullNorm.Substring(trimIdx + origTrim.Length);
        }

        return fullText;
    }

    static string DecodeBase64Line(string line) {
        if (string.IsNullOrEmpty(line)) return "";
        try {
            return Encoding.UTF8.GetString(Convert.FromBase64String(line.Trim()));
        } catch {
            return "";
        }
    }

    static void RunSmartPaste(string focusTarget, string captureMode) {
        string origB64 = Console.In.ReadLine() ?? "";
        string cleanB64 = Console.In.ReadLine() ?? "";
        string originalText = DecodeBase64Line(origB64);
        string cleanText = DecodeBase64Line(cleanB64);
        if (string.IsNullOrEmpty(cleanText)) {
            cleanText = SafeGetClipboardText();
        }

        bool clickedToFocus = RestoreFocusTarget(focusTarget, false);
        Thread.Sleep(35);

        // 1. If we didn't click and user had an explicit selection, check if selection survived intact
        if (!clickedToFocus && captureMode == "selection" && !string.IsNullOrWhiteSpace(originalText)) {
            string activeSel = CopyWithMarker(false, 150);
            if (!string.IsNullOrEmpty(activeSel) && activeSel.Replace("\r\n", "\n").Trim() == originalText.Replace("\r\n", "\n").Trim()) {
                if (SafeSetClipboardText(cleanText)) {
                    Thread.Sleep(30);
                    SendCtrlKey(VK_V);
                }
                return;
            }
        }

        // 2. Selection collapsed (Codex / Antigravity Chat / ProseMirror / Lexical / line-mode):
        // Read the full input via Ctrl+A -> Ctrl+C, surgically replace ONLY originalText, and paste over Ctrl+A.
        if (!string.IsNullOrWhiteSpace(originalText)) {
            string fullInput = CopyWithMarker(true, 260);
            // If Ctrl+A copied nothing and we hadn't clicked yet, force-click the saved input box and retry once!
            if (string.IsNullOrEmpty(fullInput) && !clickedToFocus && !string.IsNullOrWhiteSpace(focusTarget)) {
                clickedToFocus = RestoreFocusTarget(focusTarget, true);
                Thread.Sleep(40);
                fullInput = CopyWithMarker(true, 260);
            }

            if (!string.IsNullOrEmpty(fullInput)) {
                bool matched;
                string replaced = ReplaceCapturedSegment(fullInput, originalText, cleanText, out matched);
                if (matched) {
                    if (SafeSetClipboardText(replaced)) {
                        Thread.Sleep(35);
                        SendCtrlKey(VK_V);
                        Thread.Sleep(90);
                        SafeSetClipboardText(cleanText);
                    }
                    return;
                }
            }
        }

        // 3. Final fallback: always leave cleanText on clipboard (never a marker) and paste cleanly
        if (SafeSetClipboardText(cleanText)) {
            Thread.Sleep(30);
            if (captureMode == "line") {
                SelectCurrentLine();
            }
            SendCtrlKey(VK_V);
        }
    }

    [STAThread]
    static void Main(string[] args) {
        EnablePerMonitorDpiAwareness();

        bool isPaste = false;
        bool isReplacePaste = false;
        bool isLinePaste = false;
        bool isSmartPaste = false;
        bool isCopyLine = false;
        bool captureFocus = false;
        string focusTarget = null;
        string captureMode = "selection";
        int delayMs = 30;

        for (int i = 0; i < args.Length; i++) {
            if (args[i] == "--paste") {
                isPaste = true;
            } else if (args[i] == "--replace-paste") {
                isReplacePaste = true;
            } else if (args[i] == "--line-paste") {
                isLinePaste = true;
            } else if (args[i] == "--smart-paste") {
                isSmartPaste = true;
            } else if (args[i] == "--copy-line") {
                isCopyLine = true;
            } else if (args[i] == "--capture-focus") {
                captureFocus = true;
            } else if (args[i] == "--focus-target" && i + 1 < args.Length) {
                focusTarget = args[++i];
            } else if (args[i] == "--capture-mode" && i + 1 < args.Length) {
                captureMode = args[++i];
            } else if (args[i] == "--delay" && i + 1 < args.Length) {
                int.TryParse(args[++i], out delayMs);
            }
        }

        SafeReleaseModifiers();
        Thread.Sleep(Math.Max(10, delayMs));

        if (isSmartPaste) {
            RunSmartPaste(focusTarget, captureMode);
        } else if (isReplacePaste || isLinePaste || isPaste) {
            if (!string.IsNullOrWhiteSpace(focusTarget)) {
                RestoreFocusTarget(focusTarget, false);
            }

            if (isReplacePaste) {
                SendCtrlKey(VK_A);
                Thread.Sleep(50);
                SendCtrlKey(VK_V);
            } else if (isLinePaste) {
                SelectCurrentLine();
                SendCtrlKey(VK_V);
            } else {
                SendCtrlKey(VK_V);
            }
        } else if (isCopyLine) {
            if (captureFocus) {
                PrintFocusedElementInfo();
            }
            SelectCurrentLine();
            SendCtrlKey(VK_C);
        } else {
            if (captureFocus) {
                PrintFocusedElementInfo();
            }
            SendCtrlKey(VK_C);
        }
    }
}
