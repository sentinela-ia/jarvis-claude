# -*- coding: utf-8 -*-
"""JARVIS Computer Use — Intelligent Action Executor (cross-platform).

Accepts a JSON batch of actions via stdin and executes them sequentially.

Windows: pyautogui + Win32 (ctypes) + uiautomation library.
macOS:   pyautogui + AppleScript (osascript) + AXUIElement (Accessibility API)
         via _ax_macos helper for deep UI inspection. Requires the host process
         to have "Acessibilidade" permission granted in System Settings.

Usage:
    echo '{"actions":[{"type":"shell","command":"open -a TextEdit"}]}' | python ui-automation.py
"""

import sys
import json
import time
import subprocess
import os

sys.stdout.reconfigure(encoding="utf-8")

IS_MAC = sys.platform == 'darwin'
IS_WIN = sys.platform == 'win32'

# Modifier key cross-platform (cmd no Mac, ctrl no Win/Linux)
MOD_KEY = 'command' if IS_MAC else 'ctrl'


# ---------------------------------------------------------------------------
# Lazy imports
# ---------------------------------------------------------------------------
_pyautogui = None
_pyperclip = None
_uia = None
_ax_mac = None


def get_ax_mac():
    """macOS Accessibility API helper. Returns None if unavailable."""
    global _ax_mac
    if _ax_mac is None:
        if not IS_MAC:
            return None
        try:
            sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
            import _ax_macos as ax
            _ax_mac = ax
        except Exception:
            _ax_mac = False
    return _ax_mac if _ax_mac else None


def get_pyautogui():
    global _pyautogui
    if _pyautogui is None:
        import pyautogui
        pyautogui.FAILSAFE = True
        pyautogui.PAUSE = 0.05
        _pyautogui = pyautogui
    return _pyautogui


def get_pyperclip():
    global _pyperclip
    if _pyperclip is None:
        import pyperclip
        _pyperclip = pyperclip
    return _pyperclip


def get_uia():
    """Windows-only: uiautomation library."""
    global _uia
    if _uia is None:
        if not IS_WIN:
            raise RuntimeError('uiautomation is Windows-only')
        import uiautomation as auto
        _uia = auto
    return _uia


# ===========================================================================
# Window management — platform-specific implementations
# ===========================================================================

if IS_MAC:
    def _osascript(script):
        """Run AppleScript and return stdout (or empty on error)."""
        try:
            r = subprocess.run(['osascript', '-e', script],
                               capture_output=True, text=True, timeout=10)
            return r.stdout.strip()
        except Exception:
            return ''

    def find_window_by_title(title):
        """Return app process name (used as handle on Mac) or None."""
        title_lower = title.lower()
        # 1) prioritize match against running app names
        script = 'tell application "System Events" to get name of every process whose background only is false'
        out = _osascript(script)
        if out:
            apps = [a.strip() for a in out.split(',')]
            for app in apps:
                if title_lower in app.lower():
                    return app
        # 2) fallback: match against window titles of each app
        for app in apps if out else []:
            try:
                ws = _osascript(f'tell application "System Events" to tell process "{app}" to get name of every window')
                if ws and title_lower in ws.lower():
                    return app
            except Exception:
                continue
        return None

    def find_all_windows_by_title(title):
        match = find_window_by_title(title)
        return [match] if match else []

    def app_focus(handle):
        _osascript(f'tell application "{handle}" to activate')

    def app_close(handle):
        _osascript(f'tell application "{handle}" to quit')

    def app_minimize(handle):
        _osascript(f'tell application "System Events" to tell process "{handle}" to set value of attribute "AXMinimized" of window 1 to true')

    def app_maximize(handle):
        # macOS nao tem "maximize" tradicional. Aproxima: full size of screen.
        _osascript(f'''
tell application "Finder" to set screenBounds to bounds of window of desktop
tell application "System Events" to tell process "{handle}" to set size of window 1 to {{item 3 of screenBounds, item 4 of screenBounds}}
tell application "System Events" to tell process "{handle}" to set position of window 1 to {{0, 0}}
''')

    def get_window_title(handle):
        # handle is app name on Mac
        return _osascript(f'tell application "System Events" to tell process "{handle}" to get name of window 1') or handle

else:
    import ctypes
    import ctypes.wintypes

    user32 = ctypes.windll.user32
    SW_RESTORE = 9
    SW_SHOW = 5
    SW_MINIMIZE = 6
    SW_MAXIMIZE = 3
    WM_CLOSE = 0x0010
    EnumWindowsProc = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.wintypes.HWND, ctypes.wintypes.LPARAM)

    def _get_window_title_win(hwnd):
        length = user32.GetWindowTextLengthW(hwnd)
        if length == 0:
            return ""
        buf = ctypes.create_unicode_buffer(length + 1)
        user32.GetWindowTextW(hwnd, buf, length + 1)
        return buf.value

    def find_window_by_title(title):
        title_lower = title.lower()
        result = []

        def callback(hwnd, _):
            if user32.IsWindowVisible(hwnd):
                wt = _get_window_title_win(hwnd)
                if wt and title_lower in wt.lower():
                    result.append(hwnd)
                    return False
            return True

        user32.EnumWindows(EnumWindowsProc(callback), 0)
        return result[0] if result else None

    def find_all_windows_by_title(title):
        title_lower = title.lower()
        result = []
        def callback(hwnd, _):
            if user32.IsWindowVisible(hwnd):
                wt = _get_window_title_win(hwnd)
                if wt and title_lower in wt.lower():
                    result.append(hwnd)
            return True
        user32.EnumWindows(EnumWindowsProc(callback), 0)
        return result

    def app_focus(hwnd):
        if user32.IsIconic(hwnd):
            user32.ShowWindow(hwnd, SW_RESTORE)
        else:
            user32.ShowWindow(hwnd, SW_SHOW)
        user32.SetForegroundWindow(hwnd)

    def app_close(hwnd):
        user32.PostMessageW(hwnd, WM_CLOSE, 0, 0)

    def app_minimize(hwnd):
        user32.ShowWindow(hwnd, SW_MINIMIZE)

    def app_maximize(hwnd):
        user32.ShowWindow(hwnd, SW_MAXIMIZE)

    def get_window_title(hwnd):
        return _get_window_title_win(hwnd)


# ===========================================================================
# Action handlers
# ===========================================================================

def action_shell(act):
    cmd = act.get("command", "")
    if not cmd:
        return {"ok": False, "error": "missing 'command'"}
    try:
        proc = subprocess.Popen(
            cmd, shell=True,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace",
        )
        try:
            stdout, stderr = proc.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            return {"ok": True, "detail": f"running: {cmd}"}
        if proc.returncode == 0:
            output = (stdout or "").strip()
            return {"ok": True, "detail": output[:500] if output else f"executed: {cmd}"}
        return {"ok": False, "error": (stderr or stdout or "").strip()[:500]}
    except Exception as e:
        return {"ok": False, "error": str(e)}


def action_app_focus(act):
    title = act.get("title", "")
    if not title:
        return {"ok": False, "error": "missing 'title'"}
    handle = find_window_by_title(title)
    if not handle:
        return {"ok": False, "error": f"window '{title}' not found"}
    try:
        app_focus(handle)
        return {"ok": True, "detail": f"focused: {get_window_title(handle)}"}
    except Exception as e:
        return {"ok": False, "error": str(e)}


def action_app_close(act):
    title = act.get("title", "")
    if not title:
        return {"ok": False, "error": "missing 'title'"}
    handles = find_all_windows_by_title(title)
    if not handles:
        return {"ok": False, "error": f"window '{title}' not found"}
    closed = []
    for h in handles:
        try:
            wt = get_window_title(h)
            app_close(h)
            closed.append(wt)
        except Exception:
            continue
    return {"ok": True, "detail": f"closed {len(closed)} window(s): {', '.join(closed[:3])}"}


def action_app_minimize(act):
    title = act.get("title", "")
    if not title:
        return {"ok": False, "error": "missing 'title'"}
    handle = find_window_by_title(title)
    if not handle:
        return {"ok": False, "error": f"window '{title}' not found"}
    app_minimize(handle)
    return {"ok": True, "detail": f"minimized: {get_window_title(handle)}"}


def action_app_maximize(act):
    title = act.get("title", "")
    if not title:
        return {"ok": False, "error": "missing 'title'"}
    handle = find_window_by_title(title)
    if not handle:
        return {"ok": False, "error": f"window '{title}' not found"}
    app_maximize(handle)
    return {"ok": True, "detail": f"maximized: {get_window_title(handle)}"}


def action_key(act):
    keys_str = act.get("keys", "")
    if not keys_str:
        return {"ok": False, "error": "missing 'keys'"}
    pag = get_pyautogui()
    # Auto-translate ctrl → command no Mac
    parts = [k.strip() for k in keys_str.split("+")]
    if IS_MAC:
        parts = ['command' if k.lower() == 'ctrl' else k for k in parts]
    pag.hotkey(*parts)
    return {"ok": True, "detail": f"pressed: {'+'.join(parts)}"}


def _set_clipboard(text):
    """Set clipboard cross-platform with proper unicode."""
    if IS_MAC:
        subprocess.run(['pbcopy'], input=text.encode('utf-8'), check=True)
        return
    if IS_WIN:
        # Win32 UTF-16
        import ctypes
        from ctypes import wintypes
        u32 = ctypes.windll.user32
        k32 = ctypes.windll.kernel32
        CF_UNICODETEXT = 13
        if not u32.OpenClipboard(0):
            raise OSError("Failed to open clipboard")
        try:
            u32.EmptyClipboard()
            encoded = text.encode("utf-16-le") + b"\x00\x00"
            h = k32.GlobalAlloc(0x0042, len(encoded))
            ptr = k32.GlobalLock(h)
            ctypes.memmove(ptr, encoded, len(encoded))
            k32.GlobalUnlock(h)
            u32.SetClipboardData(CF_UNICODETEXT, h)
        finally:
            u32.CloseClipboard()
        return
    # Linux: try xclip
    subprocess.run(['xclip', '-selection', 'clipboard'], input=text.encode('utf-8'), check=True)


def action_type(act):
    text = act.get("text", "")
    if not text:
        return {"ok": False, "error": "missing 'text'"}
    pag = get_pyautogui()
    try:
        _set_clipboard(text)
    except Exception:
        try:
            clip = get_pyperclip()
            clip.copy(text)
        except Exception as e:
            return {"ok": False, "error": f"clipboard failed: {e}"}
    time.sleep(0.05)
    pag.hotkey(MOD_KEY, "v")
    time.sleep(0.1)
    return {"ok": True, "detail": f"typed {len(text)} chars"}


def action_click(act):
    x = act.get("x")
    y = act.get("y")
    if x is None or y is None:
        return {"ok": False, "error": "missing 'x' or 'y'"}
    pag = get_pyautogui()
    button = act.get("button", "left")
    clicks = act.get("clicks", 1)
    pag.click(int(x), int(y), clicks=clicks, button=button)
    return {"ok": True, "detail": f"clicked ({x},{y}) button={button}"}


def action_scroll(act):
    pag = get_pyautogui()
    direction = act.get("direction", "down")
    amount = act.get("amount", 3)
    x = act.get("x")
    y = act.get("y")
    scroll_val = amount if direction == "up" else -amount
    kwargs = {}
    if x is not None and y is not None:
        kwargs["x"] = int(x)
        kwargs["y"] = int(y)
    pag.scroll(scroll_val, **kwargs)
    return {"ok": True, "detail": f"scrolled {direction} {amount}"}


def action_wait(act):
    ms = act.get("ms", 1000)
    time.sleep(ms / 1000.0)
    return {"ok": True, "detail": f"waited {ms}ms"}


def action_wait_for(act):
    title_contains = act.get("title_contains", "")
    timeout = act.get("timeout", 5000)
    if not title_contains:
        return {"ok": False, "error": "missing 'title_contains'"}
    deadline = time.time() + (timeout / 1000.0)
    while time.time() < deadline:
        h = find_window_by_title(title_contains)
        if h:
            return {"ok": True, "detail": f"found: {get_window_title(h)}"}
        time.sleep(0.2)
    return {"ok": False, "error": f"timeout waiting for '{title_contains}' ({timeout}ms)"}


def action_screenshot(act):
    mode = act.get("mode", "1")
    script_dir = os.path.dirname(os.path.abspath(__file__))
    screenshot_py = os.path.join(script_dir, "screenshot.py")
    if not os.path.exists(screenshot_py):
        return {"ok": False, "error": "screenshot.py not found"}
    try:
        proc = subprocess.run(
            [sys.executable, screenshot_py, str(mode)],
            capture_output=True, text=True,
            encoding="utf-8", errors="replace", timeout=15,
        )
        if proc.returncode == 0:
            data = json.loads(proc.stdout.strip())
            return {"ok": True, "detail": data}
        return {"ok": False, "error": proc.stderr.strip()[:300]}
    except Exception as e:
        return {"ok": False, "error": str(e)}


# ---------------------------------------------------------------------------
# UIAutomation (deep widget inspection) — Windows only
# ---------------------------------------------------------------------------

def _ax_mac_locate(act, require_name=False):
    """Resolve (ax module, app element root or window) given act['window'] + name/control_type.

    Returns tuple (ax, root, error_dict_or_None). On error, ax/root are None.
    """
    ax = get_ax_mac()
    if ax is None:
        return None, None, {"ok": False, "error": "ax_unavailable",
                             "hint": "pyobjc / ApplicationServices não disponível. Instale: pip install pyobjc-framework-ApplicationServices"}
    if not ax.is_available():
        return None, None, {"ok": False, "error": "ax_import_failed"}
    if not ax.is_trusted():
        # tenta solicitar — apenas mostra prompt na primeira vez
        try:
            ax.request_trust()
        except Exception:
            pass
        return None, None, {"ok": False, "error": "ax_not_trusted",
                             "hint": "Conceda permissão de Acessibilidade ao processo host em Ajustes > Privacidade > Acessibilidade"}

    win_title = (act.get("window") or "").strip()
    name = (act.get("name") or "").strip()
    if require_name and not name:
        return None, None, {"ok": False, "error": "missing 'name'"}

    pid = None
    if win_title:
        pid = ax.get_pid_by_app_name(win_title)
        if not pid:
            return None, None, {"ok": False, "error": f"app '{win_title}' not running"}
    else:
        # tenta foreground app via osascript
        try:
            fg_name = _osascript('tell application "System Events" to name of first process whose frontmost is true')
            if fg_name:
                pid = ax.get_pid_by_app_name(fg_name)
        except Exception:
            pass
        if not pid:
            return None, None, {"ok": False, "error": "no foreground app detected (provide 'window')"}

    root = ax.find_window(pid, win_title) or ax.app_element(pid)
    return ax, root, None


def _uia_unsupported_mac():
    return {"ok": False, "error": "limited_on_macos",
            "hint": "Install pyobjc-framework-ApplicationServices and grant Accessibility permission to enable AXUIElement-based automation."}


def _uia_find_window(title):
    auto = get_uia()
    win = auto.WindowControl(searchDepth=1, Name=title, searchInterval=0.3, foundIndex=1)
    if win.Exists(0, 0):
        return win
    import re
    pattern = re.escape(title)
    win = auto.WindowControl(searchDepth=1, RegexName=f".*{pattern}.*", searchInterval=0.3, foundIndex=1)
    if win.Exists(0, 0):
        return win
    return None


def _uia_find_element(window, act):
    auto = get_uia()
    name = act.get("name", "")
    control_type = act.get("control_type", "")
    if control_type:
        ctrl_map = {
            "Button": "ButtonControl", "Edit": "EditControl", "Text": "TextControl",
            "MenuItem": "MenuItemControl", "Menu": "MenuControl",
            "ListItem": "ListItemControl", "List": "ListControl",
            "TreeItem": "TreeItemControl", "Tree": "TreeControl",
            "Tab": "TabControl", "TabItem": "TabItemControl",
            "CheckBox": "CheckBoxControl", "RadioButton": "RadioButtonControl",
            "ComboBox": "ComboBoxControl", "Hyperlink": "HyperlinkControl",
            "Document": "DocumentControl", "Pane": "PaneControl",
            "Group": "GroupControl", "Slider": "SliderControl",
            "Spinner": "SpinnerControl", "ToolBar": "ToolBarControl",
            "StatusBar": "StatusBarControl", "DataGrid": "DataGridControl",
            "DataItem": "DataItemControl", "Window": "WindowControl",
            "Custom": "CustomControl",
        }
        ctrl_class_name = ctrl_map.get(control_type, control_type + "Control")
        ctrl_class = getattr(window, ctrl_class_name, None)
        if ctrl_class and callable(ctrl_class):
            elem = ctrl_class(Name=name, searchInterval=0.3, foundIndex=1)
            if elem.Exists(0, 0):
                return elem
    elem = window.Control(Name=name, searchInterval=0.3, foundIndex=1)
    if elem.Exists(0, 0):
        return elem
    return None


def action_uia_click(act):
    if IS_MAC:
        # Tenta AXUIElement primeiro
        ax, root, err = _ax_mac_locate(act, require_name=False)
        if err is None and root is not None:
            name = (act.get("name") or "").strip()
            ctype = act.get("control_type", "")
            elem = ax.find_element(root, name=name, control_type=ctype) if name else root
            if elem is None:
                # fallback para coordenadas se fornecidas
                if act.get("x") is not None and act.get("y") is not None:
                    return action_click(act)
                return {"ok": False, "error": f"AX element '{name}' not found in '{act.get('window','')}'"}
            if ax.press(elem):
                return {"ok": True, "detail": f"AXPress '{name}' in '{act.get('window','')}'"}
            # AXPress falhou — tenta click via coord
            center = ax.click_center(elem)
            if center:
                pag = get_pyautogui()
                pag.click(int(center[0]), int(center[1]))
                return {"ok": True, "detail": f"clicked '{name}' at {center} via AX coord"}
            return {"ok": False, "error": "AXPress failed and no rect available"}
        # AX indisponível — fallback coord se possível
        if act.get("x") is not None and act.get("y") is not None:
            return action_click(act)
        if err:
            return err
        return _uia_unsupported_mac()
    win_title = act.get("window", "")
    name = act.get("name", "")
    if not win_title or not name:
        return {"ok": False, "error": "missing 'window' or 'name'"}
    win = _uia_find_window(win_title)
    if not win:
        return {"ok": False, "error": f"window '{win_title}' not found"}
    elem = _uia_find_element(win, act)
    if not elem:
        return {"ok": False, "error": f"element '{name}' not found in '{win_title}'"}
    try:
        elem.Click(simulateMove=False)
        return {"ok": True, "detail": f"clicked '{name}' in '{win_title}'"}
    except Exception as e:
        try:
            rect = elem.BoundingRectangle
            cx = (rect.left + rect.right) // 2
            cy = (rect.top + rect.bottom) // 2
            pag = get_pyautogui()
            pag.click(cx, cy)
            return {"ok": True, "detail": f"clicked '{name}' at ({cx},{cy}) via fallback"}
        except Exception as e2:
            return {"ok": False, "error": f"click failed: {e2}"}


def action_uia_set_value(act):
    if IS_MAC:
        ax, root, err = _ax_mac_locate(act, require_name=True)
        if err is None and root is not None:
            name = act.get("name", "")
            value = act.get("value", "")
            ctype = act.get("control_type", "TextField")
            elem = ax.find_element(root, name=name, control_type=ctype)
            if elem is None:
                # tenta sem control_type
                elem = ax.find_element(root, name=name)
            if elem is None:
                return {"ok": False, "error": f"AX element '{name}' not found"}
            if ax.set_value(elem, value):
                return {"ok": True, "detail": f"set AXValue '{name}' = '{value[:50]}'"}
            # fallback: click + paste
            center = ax.click_center(elem)
            if center:
                pag = get_pyautogui()
                pag.click(int(center[0]), int(center[1]))
                time.sleep(0.1)
                pag.hotkey(MOD_KEY, "a")
                time.sleep(0.05)
                clip = get_pyperclip()
                clip.copy(value)
                pag.hotkey(MOD_KEY, "v")
                return {"ok": True, "detail": f"set '{name}' = '{value[:50]}' (paste fallback)"}
            return {"ok": False, "error": "set_value: AXValue set failed and no rect"}
        if err:
            return err
        return _uia_unsupported_mac()
    win_title = act.get("window", "")
    name = act.get("name", "")
    value = act.get("value", "")
    if not win_title or not name:
        return {"ok": False, "error": "missing 'window' or 'name'"}
    win = _uia_find_window(win_title)
    if not win:
        return {"ok": False, "error": f"window '{win_title}' not found"}
    elem = _uia_find_element(win, act)
    if not elem:
        return {"ok": False, "error": f"element '{name}' not found in '{win_title}'"}
    try:
        vp = elem.GetValuePattern()
        if vp:
            vp.SetValue(value)
            return {"ok": True, "detail": f"set '{name}' = '{value[:50]}'"}
    except Exception:
        pass
    try:
        elem.Click(simulateMove=False)
        time.sleep(0.1)
        pag = get_pyautogui()
        pag.hotkey("ctrl", "a")
        time.sleep(0.05)
        clip = get_pyperclip()
        clip.copy(value)
        pag.hotkey("ctrl", "v")
        return {"ok": True, "detail": f"set '{name}' = '{value[:50]}' (via paste)"}
    except Exception as e:
        return {"ok": False, "error": f"set_value failed: {e}"}


def action_uia_get_text(act):
    if IS_MAC:
        ax, root, err = _ax_mac_locate(act, require_name=False)
        if err is None and root is not None:
            name = (act.get("name") or "").strip()
            ctype = act.get("control_type", "")
            if name:
                elem = ax.find_element(root, name=name, control_type=ctype)
                if elem is None:
                    return {"ok": False, "error": f"AX element '{name}' not found"}
            else:
                elem = root
            txt = ax.get_value(elem)
            return {"ok": True, "detail": (txt or "")[:2000]}
        if err:
            return err
        return _uia_unsupported_mac()
    win_title = act.get("window", "")
    name = act.get("name", "")
    if not win_title:
        return {"ok": False, "error": "missing 'window'"}
    win = _uia_find_window(win_title)
    if not win:
        return {"ok": False, "error": f"window '{win_title}' not found"}
    if name:
        elem = _uia_find_element(win, act)
        if not elem:
            return {"ok": False, "error": f"element '{name}' not found in '{win_title}'"}
    else:
        elem = win
    try:
        vp = elem.GetValuePattern()
        if vp:
            val = vp.Value
            if val:
                return {"ok": True, "detail": val[:2000]}
    except Exception:
        pass
    try:
        tp = elem.GetTextPattern()
        if tp:
            val = tp.DocumentRange.GetText(-1)
            if val:
                return {"ok": True, "detail": val[:2000]}
    except Exception:
        pass
    try:
        return {"ok": True, "detail": elem.Name[:2000] if elem.Name else ""}
    except Exception as e:
        return {"ok": False, "error": f"get_text failed: {e}"}


def action_uia_tree(act):
    if IS_MAC:
        ax, root, err = _ax_mac_locate(act, require_name=False)
        if err is None and root is not None:
            depth = int(act.get("depth", 3))
            tree = ax.tree(root, max_depth=depth, max_nodes=600)
            return {"ok": True, "detail": tree}
        if err:
            return err
        return _uia_unsupported_mac()
    win_title = act.get("window", "")
    max_depth = act.get("depth", 3)
    if not win_title:
        return {"ok": False, "error": "missing 'window'"}
    win = _uia_find_window(win_title)
    if not win:
        return {"ok": False, "error": f"window '{win_title}' not found"}

    def traverse(element, depth, max_d):
        if depth > max_d:
            return []
        nodes = []
        try:
            children = element.GetChildren()
        except Exception:
            children = []
        for child in children:
            try:
                node = {"name": child.Name or "", "type": child.ControlTypeName or ""}
                rect = child.BoundingRectangle
                if rect and rect.width() > 0:
                    node["rect"] = {"x": rect.left, "y": rect.top,
                                    "w": rect.width(), "h": rect.height()}
                try:
                    vp = child.GetValuePattern()
                    if vp and vp.Value:
                        node["value"] = vp.Value[:200]
                except Exception:
                    pass
                sub = traverse(child, depth + 1, max_d)
                if sub:
                    node["children"] = sub
                if node["name"] or node.get("value") or sub or node["type"] in (
                    "ButtonControl", "EditControl", "MenuItemControl",
                    "CheckBoxControl", "RadioButtonControl", "ComboBoxControl",
                    "ListItemControl", "TabItemControl", "HyperlinkControl",
                    "SliderControl", "SpinnerControl",
                ):
                    nodes.append(node)
            except Exception:
                continue
        return nodes

    tree = traverse(win, 1, max_depth)
    return {"ok": True, "detail": tree}


# ===========================================================================
# Dispatcher
# ===========================================================================

HANDLERS = {
    "shell": action_shell,
    "app_focus": action_app_focus,
    "app_close": action_app_close,
    "app_minimize": action_app_minimize,
    "app_maximize": action_app_maximize,
    "key": action_key,
    "type": action_type,
    "click": action_click,
    "scroll": action_scroll,
    "wait": action_wait,
    "wait_for": action_wait_for,
    "screenshot": action_screenshot,
    "uia_click": action_uia_click,
    "uia_set_value": action_uia_set_value,
    "uia_get_text": action_uia_get_text,
    "uia_tree": action_uia_tree,
}


def emit(obj):
    print(json.dumps(obj, ensure_ascii=False, default=str), flush=True)


def main():
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw)
    except json.JSONDecodeError as e:
        emit({"done": True, "total": 0, "success": 0, "failed": 1, "error": f"invalid JSON input: {e}"})
        return
    except Exception as e:
        emit({"done": True, "total": 0, "success": 0, "failed": 1, "error": str(e)})
        return

    actions = payload.get("actions", [])
    if not actions:
        emit({"done": True, "total": 0, "success": 0, "failed": 0})
        return

    take_screenshot_before = payload.get("screenshot_before", False)
    take_screenshot_after = payload.get("screenshot_after", False)

    if take_screenshot_before:
        res = action_screenshot({"mode": "1"})
        emit({"idx": -1, "type": "screenshot_before", **res})

    success_count = 0
    fail_count = 0

    for idx, act in enumerate(actions):
        act_type = act.get("type", "unknown")
        handler = HANDLERS.get(act_type)
        if not handler:
            result = {"ok": False, "error": f"unknown action type: {act_type}"}
        else:
            try:
                result = handler(act)
            except Exception as e:
                result = {"ok": False, "error": f"{type(e).__name__}: {e}"}

        if result.get("ok"):
            success_count += 1
        else:
            fail_count += 1

        emit({"idx": idx, "type": act_type, **result})

    if take_screenshot_after:
        res = action_screenshot({"mode": "1"})
        emit({"idx": len(actions), "type": "screenshot_after", **res})

    emit({"done": True, "total": len(actions), "success": success_count, "failed": fail_count})


if __name__ == "__main__":
    main()
