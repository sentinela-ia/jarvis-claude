"""
JARVIS Workflow Recording & Replay System (cross-platform).

Windows: low-level keyboard/mouse hooks via SetWindowsHookEx (ctypes).
macOS:   Quartz CGEventTap (pyobjc). Exige permissao de "Acessibilidade"
         + "Monitoramento de Entrada" em Ajustes -> Privacidade e Seguranca.

Replay: pyautogui (cross-platform).
"""

import sys
import json
import os
import time
import argparse
import signal
import threading
from datetime import datetime, timezone
from pathlib import Path

sys.stdout.reconfigure(encoding='utf-8')

IS_MAC = sys.platform == 'darwin'
IS_WIN = sys.platform == 'win32'

WORKFLOWS_DIR = Path(__file__).parent / "workflows"
WORKFLOWS_DIR.mkdir(exist_ok=True)


# ===========================================================================
# Platform helpers — foreground window, focus, modifier names
# ===========================================================================

if IS_MAC:
    try:
        from AppKit import NSWorkspace
        from Quartz import (
            CGEventTapCreate, CGEventTapEnable,
            CFMachPortCreateRunLoopSource,
            CGEventGetIntegerValueField, CGEventGetLocation,
            CGEventGetFlags, CGEventGetType,
            kCGEventKeyDown, kCGEventKeyUp,
            kCGEventLeftMouseDown, kCGEventRightMouseDown, kCGEventOtherMouseDown,
            kCGEventScrollWheel,
            kCGSessionEventTap, kCGHeadInsertEventTap, kCGEventTapOptionDefault,
            kCGKeyboardEventKeycode, kCGMouseEventButtonNumber,
            kCGScrollWheelEventDeltaAxis1,
            kCGEventFlagMaskCommand, kCGEventFlagMaskShift,
            kCGEventFlagMaskControl, kCGEventFlagMaskAlternate,
            CGEventMaskBit,
        )
        from CoreFoundation import (
            CFRunLoopAddSource, CFRunLoopGetCurrent, CFRunLoopStop,
            kCFRunLoopCommonModes, CFRunLoopRun,
        )
    except ImportError:
        print(json.dumps({
            "error": "pyobjc_not_installed",
            "hint": "pip install pyobjc-core pyobjc-framework-Quartz pyobjc-framework-Cocoa"
        }))
        sys.exit(1)

    def get_foreground_window_title():
        try:
            app = NSWorkspace.sharedWorkspace().frontmostApplication()
            return app.localizedName() if app else ""
        except Exception:
            return ""

    def focus_window_by_title(partial_title):
        # No Mac, 'window' costuma ser nome de app (recordamos o app frontmost)
        import subprocess
        try:
            subprocess.run(['osascript', '-e', f'tell application "{partial_title}" to activate'],
                           capture_output=True, timeout=5)
            time.sleep(0.3)
            return True
        except Exception:
            return False

    # macOS keycode (kCGKeyboardEventKeycode) -> nome amigavel.
    # ANSI layout US (codes from HIToolbox/Events.h)
    MAC_KEYCODE_TO_NAME = {
        36: 'enter', 51: 'backspace', 48: 'tab', 53: 'escape',
        49: 'space', 117: 'delete', 114: 'insert', 115: 'home',
        119: 'end', 116: 'pageup', 121: 'pagedown',
        123: 'left', 124: 'right', 125: 'down', 126: 'up',
        122: 'f1', 120: 'f2', 99: 'f3', 118: 'f4', 96: 'f5',
        97: 'f6', 98: 'f7', 100: 'f8', 101: 'f9', 109: 'f10',
        103: 'f11', 111: 'f12',
    }
    # Charset basico (US layout)
    MAC_KEYCODE_TO_CHAR = {
        0: 'a', 11: 'b', 8: 'c', 2: 'd', 14: 'e', 3: 'f', 5: 'g',
        4: 'h', 34: 'i', 38: 'j', 40: 'k', 37: 'l', 46: 'm', 45: 'n',
        31: 'o', 35: 'p', 12: 'q', 15: 'r', 1: 's', 17: 't', 32: 'u',
        9: 'v', 13: 'w', 7: 'x', 16: 'y', 6: 'z',
        29: '0', 18: '1', 19: '2', 20: '3', 21: '4',
        23: '5', 22: '6', 26: '7', 28: '8', 25: '9',
        43: ',', 47: '.', 44: '/', 27: '-', 24: '=',
        33: '[', 30: ']', 39: '\'', 41: ';', 42: '\\', 50: '`',
    }

else:
    import ctypes
    import ctypes.wintypes

    user32 = ctypes.windll.user32
    kernel32 = ctypes.windll.kernel32

    WH_KEYBOARD_LL = 13
    WH_MOUSE_LL = 14
    WM_KEYDOWN = 0x0100
    WM_KEYUP = 0x0101
    WM_SYSKEYDOWN = 0x0104
    WM_SYSKEYUP = 0x0105
    WM_LBUTTONDOWN = 0x0201
    WM_RBUTTONDOWN = 0x0204
    WM_MBUTTONDOWN = 0x0207
    WM_MOUSEWHEEL = 0x020A

    VK_SHIFT = 0x10; VK_CONTROL = 0x11; VK_MENU = 0x12
    VK_LSHIFT = 0xA0; VK_RSHIFT = 0xA1
    VK_LCONTROL = 0xA2; VK_RCONTROL = 0xA3
    VK_LMENU = 0xA4; VK_RMENU = 0xA5

    MODIFIER_VKS = {VK_SHIFT, VK_CONTROL, VK_MENU, VK_LSHIFT, VK_RSHIFT,
                    VK_LCONTROL, VK_RCONTROL, VK_LMENU, VK_RMENU}

    VK_NAMES = {
        0x0D: "enter", 0x08: "backspace", 0x09: "tab", 0x1B: "escape",
        0x20: "space", 0x2E: "delete", 0x2D: "insert", 0x24: "home",
        0x23: "end", 0x21: "pageup", 0x22: "pagedown",
        0x25: "left", 0x26: "up", 0x27: "right", 0x28: "down",
        0x70: "f1", 0x71: "f2", 0x72: "f3", 0x73: "f4", 0x74: "f5",
        0x75: "f6", 0x76: "f7", 0x77: "f8", 0x78: "f9", 0x79: "f10",
        0x7A: "f11", 0x7B: "f12", 0x91: "scrolllock", 0x90: "numlock",
        0x2C: "printscreen", 0x13: "pause",
    }

    HOOKPROC = ctypes.WINFUNCTYPE(
        ctypes.c_long, ctypes.c_int,
        ctypes.wintypes.WPARAM, ctypes.wintypes.LPARAM,
    )

    class KBDLLHOOKSTRUCT(ctypes.Structure):
        _fields_ = [
            ("vkCode", ctypes.wintypes.DWORD),
            ("scanCode", ctypes.wintypes.DWORD),
            ("flags", ctypes.wintypes.DWORD),
            ("time", ctypes.wintypes.DWORD),
            ("dwExtraInfo", ctypes.POINTER(ctypes.c_ulong)),
        ]

    class MSLLHOOKSTRUCT(ctypes.Structure):
        _fields_ = [
            ("pt", ctypes.wintypes.POINT),
            ("mouseData", ctypes.wintypes.DWORD),
            ("flags", ctypes.wintypes.DWORD),
            ("time", ctypes.wintypes.DWORD),
            ("dwExtraInfo", ctypes.POINTER(ctypes.c_ulong)),
        ]

    def get_foreground_window_title():
        hwnd = user32.GetForegroundWindow()
        length = user32.GetWindowTextLengthW(hwnd)
        if length == 0:
            return ""
        buf = ctypes.create_unicode_buffer(length + 1)
        user32.GetWindowTextW(hwnd, buf, length + 1)
        return buf.value

    def focus_window_by_title(partial_title):
        result = {"hwnd": None}
        @ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.wintypes.HWND, ctypes.wintypes.LPARAM)
        def enum_cb(hwnd, _):
            length = user32.GetWindowTextLengthW(hwnd)
            if length > 0:
                buf = ctypes.create_unicode_buffer(length + 1)
                user32.GetWindowTextW(hwnd, buf, length + 1)
                if partial_title.lower() in buf.value.lower():
                    if user32.IsWindowVisible(hwnd):
                        result["hwnd"] = hwnd
                        return False
            return True
        user32.EnumWindows(enum_cb, 0)
        if result["hwnd"]:
            user32.SetForegroundWindow(result["hwnd"])
            time.sleep(0.3)
            return True
        return False


def format_duration(ms):
    secs = ms / 1000
    if secs < 60:
        return f"{secs:.1f}s"
    mins = int(secs // 60)
    secs = secs % 60
    return f"{mins}m {secs:.0f}s"


# ===========================================================================
# Recorder — Mac (Quartz CGEventTap)
# ===========================================================================

class _MacRecorder:
    """Records keyboard + mouse events via Quartz CGEventTap."""

    def __init__(self, name):
        self.name = name
        self.actions = []
        self.start_time = 0
        self._running = False
        self._tap = None
        self._runloop = None
        self._text_buf = []
        self._text_start_t = 0
        self._stop_event = threading.Event()

    def _elapsed(self):
        return int((time.perf_counter() - self.start_time) * 1000)

    def _flush_text(self):
        if self._text_buf:
            self.actions.append({
                "t": self._text_start_t,
                "type": "type",
                "text": "".join(self._text_buf),
            })
            self._text_buf.clear()

    def _modifiers_active(self, flags):
        mods = []
        if flags & kCGEventFlagMaskCommand: mods.append('command')
        if flags & kCGEventFlagMaskControl: mods.append('ctrl')
        if flags & kCGEventFlagMaskAlternate: mods.append('alt')
        if flags & kCGEventFlagMaskShift: mods.append('shift')
        return mods

    def _handler(self, proxy, etype, event, refcon):
        try:
            if not self._running:
                return event

            t = self._elapsed()

            if etype == kCGEventKeyDown:
                keycode = CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode)
                flags = CGEventGetFlags(event)
                mods = self._modifiers_active(flags)
                key_name = MAC_KEYCODE_TO_NAME.get(keycode)

                # Modificadores ativos (sem shift sozinho) -> hotkey
                non_shift_mods = [m for m in mods if m != 'shift']
                if non_shift_mods:
                    self._flush_text()
                    parts = list(mods)
                    if key_name:
                        parts.append(key_name)
                    else:
                        ch = MAC_KEYCODE_TO_CHAR.get(keycode, f'keycode_{keycode}')
                        parts.append(ch)
                    self.actions.append({
                        "t": t, "type": "key", "keys": "+".join(parts),
                        "window": get_foreground_window_title(),
                    })
                elif key_name:
                    self._flush_text()
                    self.actions.append({
                        "t": t, "type": "key", "keys": key_name,
                        "window": get_foreground_window_title(),
                    })
                else:
                    ch = MAC_KEYCODE_TO_CHAR.get(keycode)
                    if ch:
                        if 'shift' in mods:
                            ch = ch.upper()
                        if not self._text_buf:
                            self._text_start_t = t
                        self._text_buf.append(ch)

            elif etype in (kCGEventLeftMouseDown, kCGEventRightMouseDown, kCGEventOtherMouseDown):
                self._flush_text()
                loc = CGEventGetLocation(event)
                button_num = CGEventGetIntegerValueField(event, kCGMouseEventButtonNumber)
                button = {0: 'left', 1: 'right', 2: 'middle'}.get(button_num, 'left')
                self.actions.append({
                    "t": t, "type": "click",
                    "x": int(loc.x), "y": int(loc.y),
                    "button": button,
                    "window": get_foreground_window_title(),
                })

            elif etype == kCGEventScrollWheel:
                self._flush_text()
                loc = CGEventGetLocation(event)
                delta = CGEventGetIntegerValueField(event, kCGScrollWheelEventDeltaAxis1)
                direction = 'up' if delta > 0 else 'down'
                self.actions.append({
                    "t": t, "type": "scroll",
                    "x": int(loc.x), "y": int(loc.y),
                    "direction": direction, "clicks": max(abs(int(delta)), 1),
                    "window": get_foreground_window_title(),
                })
        except Exception:
            pass
        return event

    def start(self):
        self._running = True
        self.start_time = time.perf_counter()

        title = get_foreground_window_title()
        if title:
            self.actions.append({"t": 0, "type": "app_focus", "window": title})

        event_mask = (
            CGEventMaskBit(kCGEventKeyDown) |
            CGEventMaskBit(kCGEventLeftMouseDown) |
            CGEventMaskBit(kCGEventRightMouseDown) |
            CGEventMaskBit(kCGEventOtherMouseDown) |
            CGEventMaskBit(kCGEventScrollWheel)
        )
        self._tap = CGEventTapCreate(
            kCGSessionEventTap, kCGHeadInsertEventTap,
            kCGEventTapOptionDefault, event_mask, self._handler, None,
        )
        if not self._tap:
            raise RuntimeError(
                "Falha ao criar CGEventTap. Voce precisa autorizar este script em "
                "Ajustes -> Privacidade e Seguranca -> Acessibilidade E "
                "Monitoramento de Entrada."
            )

        source = CFMachPortCreateRunLoopSource(None, self._tap, 0)
        self._runloop = CFRunLoopGetCurrent()
        CFRunLoopAddSource(self._runloop, source, kCFRunLoopCommonModes)
        CGEventTapEnable(self._tap, True)

        print(f"[JARVIS] Recording workflow '{self.name}' ...")
        print("[JARVIS] Press Ctrl+C to stop recording.\n")

        # CFRunLoopRun bloqueia ate CFRunLoopStop
        CFRunLoopRun()

    def stop(self):
        self._running = False
        self._flush_text()
        if self._tap:
            CGEventTapEnable(self._tap, False)
            self._tap = None
        if self._runloop:
            CFRunLoopStop(self._runloop)


# ===========================================================================
# Recorder — Windows (SetWindowsHookEx)
# ===========================================================================

class _WinRecorder:
    """Records via low-level Windows hooks."""

    def __init__(self, name):
        self.name = name
        self.actions = []
        self.start_time = 0
        self._running = False
        self._ctrl = self._shift = self._alt = False
        self._text_buf = []
        self._text_start_t = 0
        self._kb_hook = None
        self._mouse_hook = None
        self._kb_proc = None
        self._mouse_proc = None

    def _elapsed(self):
        return int((time.perf_counter() - self.start_time) * 1000)

    def _flush_text(self):
        if self._text_buf:
            self.actions.append({
                "t": self._text_start_t, "type": "type",
                "text": "".join(self._text_buf),
            })
            self._text_buf.clear()

    def _kb_callback(self, nCode, wParam, lParam):
        if nCode >= 0 and self._running:
            kb = ctypes.cast(lParam, ctypes.POINTER(KBDLLHOOKSTRUCT)).contents
            vk = kb.vkCode
            is_down = wParam in (WM_KEYDOWN, WM_SYSKEYDOWN)

            if vk in (VK_CONTROL, VK_LCONTROL, VK_RCONTROL):
                self._ctrl = is_down
            elif vk in (VK_SHIFT, VK_LSHIFT, VK_RSHIFT):
                self._shift = is_down
            elif vk in (VK_MENU, VK_LMENU, VK_RMENU):
                self._alt = is_down

            if is_down and vk not in MODIFIER_VKS:
                t = self._elapsed()
                if self._ctrl or self._alt:
                    self._flush_text()
                    parts = []
                    if self._ctrl: parts.append("ctrl")
                    if self._alt: parts.append("alt")
                    if self._shift: parts.append("shift")
                    key_name = VK_NAMES.get(vk) or chr(vk).lower()
                    parts.append(key_name)
                    self.actions.append({
                        "t": t, "type": "key", "keys": "+".join(parts),
                        "window": get_foreground_window_title(),
                    })
                elif vk in VK_NAMES:
                    self._flush_text()
                    self.actions.append({
                        "t": t, "type": "key", "keys": VK_NAMES[vk],
                        "window": get_foreground_window_title(),
                    })
                else:
                    kb_state = (ctypes.c_ubyte * 256)()
                    user32.GetKeyboardState(kb_state)
                    buf = (ctypes.c_wchar * 5)()
                    ret = user32.ToUnicodeEx(
                        vk, kb.scanCode, kb_state, buf, 5, 0,
                        user32.GetKeyboardLayout(0),
                    )
                    if ret > 0:
                        ch = buf[0]
                        if not self._text_buf:
                            self._text_start_t = t
                        self._text_buf.append(ch)
        return user32.CallNextHookEx(self._kb_hook, nCode, wParam, lParam)

    def _mouse_callback(self, nCode, wParam, lParam):
        if nCode >= 0 and self._running:
            ms = ctypes.cast(lParam, ctypes.POINTER(MSLLHOOKSTRUCT)).contents
            if wParam == WM_LBUTTONDOWN:
                self._flush_text()
                self.actions.append({
                    "t": self._elapsed(), "type": "click",
                    "x": ms.pt.x, "y": ms.pt.y, "button": "left",
                    "window": get_foreground_window_title(),
                })
            elif wParam == WM_RBUTTONDOWN:
                self._flush_text()
                self.actions.append({
                    "t": self._elapsed(), "type": "click",
                    "x": ms.pt.x, "y": ms.pt.y, "button": "right",
                    "window": get_foreground_window_title(),
                })
            elif wParam == WM_MBUTTONDOWN:
                self._flush_text()
                self.actions.append({
                    "t": self._elapsed(), "type": "click",
                    "x": ms.pt.x, "y": ms.pt.y, "button": "middle",
                    "window": get_foreground_window_title(),
                })
            elif wParam == WM_MOUSEWHEEL:
                self._flush_text()
                delta = ctypes.c_short(ms.mouseData >> 16).value
                direction = "up" if delta > 0 else "down"
                clicks = abs(delta) // 120
                self.actions.append({
                    "t": self._elapsed(), "type": "scroll",
                    "x": ms.pt.x, "y": ms.pt.y,
                    "direction": direction, "clicks": max(clicks, 1),
                    "window": get_foreground_window_title(),
                })
        return user32.CallNextHookEx(self._mouse_hook, nCode, wParam, lParam)

    def start(self):
        self._running = True
        self.start_time = time.perf_counter()
        title = get_foreground_window_title()
        if title:
            self.actions.append({"t": 0, "type": "app_focus", "window": title})

        self._kb_proc = HOOKPROC(self._kb_callback)
        self._mouse_proc = HOOKPROC(self._mouse_callback)
        self._kb_hook = user32.SetWindowsHookExW(
            WH_KEYBOARD_LL, self._kb_proc, kernel32.GetModuleHandleW(None), 0
        )
        self._mouse_hook = user32.SetWindowsHookExW(
            WH_MOUSE_LL, self._mouse_proc, kernel32.GetModuleHandleW(None), 0
        )
        if not self._kb_hook or not self._mouse_hook:
            raise RuntimeError("Failed to install hooks")

        print(f"[JARVIS] Recording workflow '{self.name}' ...")
        print("[JARVIS] Press Ctrl+C to stop recording.\n")

        msg = ctypes.wintypes.MSG()
        while self._running:
            ret = user32.GetMessageW(ctypes.byref(msg), None, 0, 0)
            if ret in (0, -1):
                break
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))

    def stop(self):
        self._running = False
        self._flush_text()
        if self._kb_hook:
            user32.UnhookWindowsHookEx(self._kb_hook)
            self._kb_hook = None
        if self._mouse_hook:
            user32.UnhookWindowsHookEx(self._mouse_hook)
            self._mouse_hook = None
        user32.PostThreadMessageW(kernel32.GetCurrentThreadId(), 0x0012, 0, 0)


# ===========================================================================
# Top-level WorkflowRecorder — factory
# ===========================================================================

class WorkflowRecorder:
    """Cross-platform facade."""
    def __init__(self, name):
        self.name = name
        impl = _MacRecorder(name) if IS_MAC else _WinRecorder(name)
        self._impl = impl

    @property
    def actions(self):
        return self._impl.actions

    def start(self):
        self._impl.start()

    def stop(self):
        self._impl.stop()
        self._save()

    def _save(self):
        duration = self._impl._elapsed() if self._impl.start_time else 0
        workflow = {
            "name": self.name,
            "recorded": datetime.now(timezone.utc).isoformat(),
            "duration_ms": duration,
            "action_count": len(self._impl.actions),
            "actions": self._impl.actions,
        }
        path = WORKFLOWS_DIR / f"{self.name}.json"
        path.write_text(json.dumps(workflow, indent=2, ensure_ascii=False), encoding="utf-8")
        print(f"\n[JARVIS] Saved workflow '{self.name}' -> {path}")
        print(f"         Actions: {len(self._impl.actions)}  |  Duration: {format_duration(duration)}")


# ===========================================================================
# Replayer — cross-platform via pyautogui
# ===========================================================================

class WorkflowReplayer:
    def __init__(self, workflow, speed=1.0, dry_run=False):
        self.workflow = workflow
        self.speed = speed
        self.dry_run = dry_run
        self.actions = workflow["actions"]

    def _translate_keys(self, keys_str):
        """No Mac, ctrl recorded on Win → command. E vice-versa (Mac → Win)."""
        parts = keys_str.split('+')
        if IS_MAC:
            return ['command' if p.lower() == 'ctrl' else p for p in parts]
        else:
            return ['ctrl' if p.lower() == 'command' else p for p in parts]

    def replay(self):
        try:
            import pyautogui
        except ImportError:
            print("[JARVIS] ERROR: pyautogui is required for replay.")
            sys.exit(1)

        pyautogui.FAILSAFE = True
        pyautogui.PAUSE = 0.02

        name = self.workflow["name"]
        total = len(self.actions)
        mode = "DRY RUN" if self.dry_run else "LIVE"
        print(f"[JARVIS] Replaying '{name}' ({total} actions) [{mode}] speed={self.speed}x")
        print()

        prev_t = 0
        for i, action in enumerate(self.actions, 1):
            t = action["t"]
            atype = action["type"]
            delay = max(0, (t - prev_t) / 1000 / self.speed)
            if delay > 0 and not self.dry_run:
                time.sleep(delay)
            prev_t = t

            expected_win = action.get("window")
            if expected_win and not self.dry_run:
                current = get_foreground_window_title()
                if expected_win.lower() not in current.lower():
                    print(f"  [{i}/{total}] Window mismatch: expected '{expected_win}', got '{current}'")
                    if not focus_window_by_title(expected_win):
                        print(f"           Could not find window '{expected_win}', continuing...")
                    else:
                        print(f"           Focused '{expected_win}'")
                        time.sleep(0.2)

            desc = self._describe(action)
            tag = "SKIP" if self.dry_run else "EXEC"
            print(f"  [{i}/{total}] +{t}ms  {tag}: {desc}")
            if self.dry_run:
                continue

            if atype == "app_focus":
                focus_window_by_title(action["window"])
            elif atype == "click":
                btn = action.get("button", "left")
                pyautogui.click(action["x"], action["y"], button=btn)
            elif atype == "type":
                pyautogui.typewrite(action["text"], interval=0.02) if action["text"].isascii() else pyautogui.write(action["text"])
            elif atype == "key":
                keys = self._translate_keys(action["keys"])
                pyautogui.hotkey(*keys)
            elif atype == "scroll":
                clicks = action.get("clicks", 3)
                direction = action.get("direction", "down")
                amount = clicks if direction == "up" else -clicks
                pyautogui.scroll(amount, x=action.get("x"), y=action.get("y"))

        print(f"\n[JARVIS] Replay complete.")

    @staticmethod
    def _describe(action):
        atype = action["type"]
        if atype == "app_focus":
            return f"Focus window: {action['window']}"
        elif atype == "click":
            btn = action.get("button", "left")
            return f"{btn}-click ({action['x']}, {action['y']}) on '{action.get('window', '?')}'"
        elif atype == "type":
            text = action["text"]
            display = text if len(text) <= 40 else text[:37] + "..."
            return f"Type: \"{display}\""
        elif atype == "key":
            return f"Key: {action['keys']}"
        elif atype == "scroll":
            return f"Scroll {action.get('direction', 'down')} x{action.get('clicks', 3)}"
        return f"Unknown action: {atype}"


# ===========================================================================
# CLI
# ===========================================================================

def cmd_record(args):
    recorder = WorkflowRecorder(args.name)

    def on_signal(*_):
        recorder.stop()

    signal.signal(signal.SIGINT, on_signal)
    if hasattr(signal, 'SIGBREAK'):
        signal.signal(signal.SIGBREAK, on_signal)

    recorder.start()


def cmd_replay(args):
    path = WORKFLOWS_DIR / f"{args.name}.json"
    if not path.exists():
        print(f"[JARVIS] Workflow '{args.name}' not found at {path}")
        sys.exit(1)
    workflow = json.loads(path.read_text(encoding="utf-8"))
    workflow["last_used"] = datetime.now(timezone.utc).isoformat()
    path.write_text(json.dumps(workflow, indent=2, ensure_ascii=False), encoding="utf-8")
    replayer = WorkflowReplayer(workflow, speed=args.speed, dry_run=args.dry_run)
    replayer.replay()


def cmd_stop(_args):
    print("[JARVIS] To stop recording, press Ctrl+C in the recorder window.")


def cmd_list(_args):
    files = sorted(WORKFLOWS_DIR.glob("*.json"))
    if not files:
        print("[JARVIS] No saved workflows.")
        return
    print(f"[JARVIS] Saved workflows ({len(files)}):\n")
    print(f"  {'Name':<25} {'Actions':>8} {'Duration':>10} {'Last Used':<20}")
    print(f"  {'-' * 25} {'-' * 8} {'-' * 10} {'-' * 20}")
    for f in files:
        try:
            data = json.loads(f.read_text(encoding="utf-8"))
            name = data.get("name", f.stem)
            count = data.get("action_count", len(data.get("actions", [])))
            dur = format_duration(data.get("duration_ms", 0))
            last = data.get("last_used", data.get("recorded", "never"))
            if last != "never":
                last = last[:19].replace("T", " ")
            print(f"  {name:<25} {count:>8} {dur:>10} {last:<20}")
        except (json.JSONDecodeError, KeyError):
            print(f"  {f.stem:<25} {'(corrupt)':>8}")
    print()


def main():
    parser = argparse.ArgumentParser(
        prog="workflow-recorder",
        description="JARVIS Workflow Recording & Replay (cross-platform)",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_rec = sub.add_parser("record", help="Start recording a workflow")
    p_rec.add_argument("name", help="Workflow name (used as filename)")
    p_rec.set_defaults(func=cmd_record)

    p_stop = sub.add_parser("stop", help="Stop active recording")
    p_stop.set_defaults(func=cmd_stop)

    p_rep = sub.add_parser("replay", help="Replay a saved workflow")
    p_rep.add_argument("name", help="Workflow name to replay")
    p_rep.add_argument("--speed", type=float, default=1.0)
    p_rep.add_argument("--dry-run", action="store_true")
    p_rep.set_defaults(func=cmd_replay)

    p_list = sub.add_parser("list", help="List all saved workflows")
    p_list.set_defaults(func=cmd_list)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
