using System;
using System.Globalization;
using System.Runtime.InteropServices;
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

    [StructLayout(LayoutKind.Sequential)]
    struct POINT {
        public int X;
        public int Y;
    }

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

    static void PrintFocusedElementInfo() {
        try {
            IntPtr hwnd = GetForegroundWindow();
            AutomationElement el = null;
            Rect r = Rect.Empty;

            // First call wakes up Chromium/Electron UIA accessibility tree if not yet active
            for (int attempt = 0; attempt < 2; attempt++) {
                try {
                    el = AutomationElement.FocusedElement;
                    if (el != null) {
                        r = el.Current.BoundingRectangle;
                        bool validSize = !r.IsEmpty && !double.IsInfinity(r.Left) && !double.IsInfinity(r.Top)
                            && r.Width > 4 && r.Height > 4
                            && !(r.Width > 1400 && r.Height > 500);
                        if (validSize) {
                            break;
                        }
                    }
                } catch {}
                if (attempt == 0) {
                    Thread.Sleep(45);
                }
            }

            if (el == null || r.IsEmpty || double.IsInfinity(r.Left) || double.IsInfinity(r.Top) || r.Width <= 4 || r.Height <= 4) {
                return;
            }

            string ctrlType = "";
            try {
                ctrlType = el.Current.ControlType != null ? el.Current.ControlType.ProgrammaticName : "";
            } catch {}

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
            bool inside = cx >= left - 12 && cx <= left + width + 12 && cy >= top - 12 && cy <= top + height + 12;
            if (!inside) return false;

            // Ensure it's actually an editable/document element and not a giant outer container
            if (r.Width > width + 120 || r.Height > height + 120) return false;
            return true;
        } catch {
            return false;
        }
    }

    // Returns true if we had to click to activate a cross-origin webview iframe (which collapses selection)
    static bool RestoreFocusTarget(string focusTarget) {
        if (string.IsNullOrWhiteSpace(focusTarget)) return false;

        try {
            string[] parts = focusTarget.Split('|');
            if (parts.Length < 5) return false;

            long hwndVal;
            double left, top, width, height;
            if (!long.TryParse(parts[0], NumberStyles.Integer, CultureInfo.InvariantCulture, out hwndVal)) return false;
            if (!double.TryParse(parts[1], NumberStyles.Float, CultureInfo.InvariantCulture, out left)) return false;
            if (!double.TryParse(parts[2], NumberStyles.Float, CultureInfo.InvariantCulture, out top)) return false;
            if (!double.TryParse(parts[3], NumberStyles.Float, CultureInfo.InvariantCulture, out width)) return false;
            if (!double.TryParse(parts[4], NumberStyles.Float, CultureInfo.InvariantCulture, out height)) return false;

            if (hwndVal != 0) {
                try { SetForegroundWindow(new IntPtr(hwndVal)); } catch {}
            }

            // Reject invalid or full-window rectangles so we never click random IDE chrome
            if (width <= 4 || height <= 4 || (width > 1400 && height > 500)) {
                return false;
            }

            // Pick a safe interior point inside the original input box
            double ptX = left + Math.Min(width / 2.0, 60.0);
            double ptY = top + Math.Min(height / 2.0, 22.0);

            // 1. Try non-destructive UI Automation SetFocus() first (preserves single-word selections!)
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

            // Check if UIA SetFocus actually landed inside the target input box
            if (IsFocusInsideRect(left, top, width, height)) {
                return false;
            }

            // 2. Fallback for cross-origin Electron/Chromium webview iframes (e.g. Codex in Antigravity):
            // Briefly click the saved input box coordinates to activate the iframe input, then restore cursor.
            POINT origCursor;
            bool hasCursor = GetCursorPos(out origCursor);

            SetCursorPos((int)Math.Round(ptX), (int)Math.Round(ptY));
            Thread.Sleep(20);
            mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
            Thread.Sleep(20);
            mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
            Thread.Sleep(70);

            if (hasCursor) {
                SetCursorPos(origCursor.X, origCursor.Y);
            }
            return true;
        } catch {
            return false;
        }
    }

    [STAThread]
    static void Main(string[] args) {
        bool isPaste = false;
        bool isReplacePaste = false;
        bool isLinePaste = false;
        bool isCopyLine = false;
        bool captureFocus = false;
        string focusTarget = null;
        int delayMs = 30;

        for (int i = 0; i < args.Length; i++) {
            if (args[i] == "--paste") {
                isPaste = true;
            } else if (args[i] == "--replace-paste") {
                isReplacePaste = true;
            } else if (args[i] == "--line-paste") {
                isLinePaste = true;
            } else if (args[i] == "--copy-line") {
                isCopyLine = true;
            } else if (args[i] == "--capture-focus") {
                captureFocus = true;
            } else if (args[i] == "--focus-target" && i + 1 < args.Length) {
                focusTarget = args[++i];
            } else if (args[i] == "--delay" && i + 1 < args.Length) {
                int.TryParse(args[++i], out delayMs);
            }
        }

        SafeReleaseModifiers();
        Thread.Sleep(Math.Max(10, delayMs));

        if (isReplacePaste || isLinePaste || isPaste) {
            bool clickedToFocus = false;
            if (!string.IsNullOrWhiteSpace(focusTarget)) {
                clickedToFocus = RestoreFocusTarget(focusTarget);
            }

            if (isReplacePaste) {
                SendCtrlKey(VK_A);
                Thread.Sleep(50);
                SendCtrlKey(VK_V);
            } else if (isLinePaste && clickedToFocus) {
                // We had to click the iframe to regain focus (collapsing the auto-selected line);
                // re-select the line before pasting so we replace it cleanly without duplicating text.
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
