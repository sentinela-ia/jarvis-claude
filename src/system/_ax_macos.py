# -*- coding: utf-8 -*-
"""macOS Accessibility (AXUIElement) helpers for JARVIS Computer Use.

Requires:
  - pyobjc-framework-ApplicationServices (or pyobjc-core w/ HIServices)
  - "Acessibilidade" permission for the host process (Terminal, Electron, etc.)

The functions are best-effort and degrade gracefully — if accessibility is not
trusted or pyobjc is missing, every call returns None / raises NotSupported
so the caller can fall back to AppleScript / pyautogui.
"""

from __future__ import annotations
import sys
import subprocess

IS_MAC = sys.platform == 'darwin'


class NotSupported(Exception):
    """AXUIElement is not available (missing pyobjc or no permission)."""


_imported = False
_ax = None
_appkit = None


def _try_import():
    global _imported, _ax, _appkit
    if _imported:
        return _ax is not None
    _imported = True
    if not IS_MAC:
        return False
    try:
        # ApplicationServices traz AXUIElement* + constantes kAX*
        import ApplicationServices as ax  # type: ignore
        import AppKit  # type: ignore
        _ax = ax
        _appkit = AppKit
        return True
    except Exception:
        return False


def is_available() -> bool:
    return _try_import()


def is_trusted() -> bool:
    """Return True se o processo atual tem permissão de Acessibilidade."""
    if not _try_import():
        return False
    try:
        return bool(_ax.AXIsProcessTrusted())
    except Exception:
        return False


def request_trust():
    """Solicita permissão de Acessibilidade (mostra prompt sistema se needed)."""
    if not _try_import():
        return False
    try:
        opts = {_ax.kAXTrustedCheckOptionPrompt: True}
        return bool(_ax.AXIsProcessTrustedWithOptions(opts))
    except Exception:
        return False


# ---------------------------------------------------------------------------
# App / window lookup
# ---------------------------------------------------------------------------

def get_pid_by_app_name(name: str) -> int | None:
    """Find running app PID by name (case-insensitive partial match).

    First tries NSWorkspace.runningApplications (faster, more accurate).
    Falls back to `pgrep` if pyobjc unavailable.
    """
    if _try_import():
        try:
            ws = _appkit.NSWorkspace.sharedWorkspace()
            for app in ws.runningApplications():
                local = app.localizedName() or ''
                bundle = app.bundleIdentifier() or ''
                if name.lower() in local.lower() or name.lower() in bundle.lower():
                    return int(app.processIdentifier())
        except Exception:
            pass
    # fallback pgrep (não precisa pyobjc)
    try:
        r = subprocess.run(['pgrep', '-i', name], capture_output=True, text=True, timeout=2)
        if r.returncode == 0:
            pid = r.stdout.strip().split('\n')[0]
            return int(pid) if pid.isdigit() else None
    except Exception:
        pass
    return None


def app_element(pid: int):
    """Cria AXUIElement de uma aplicação a partir do PID."""
    if not _try_import():
        raise NotSupported('ApplicationServices not available')
    return _ax.AXUIElementCreateApplication(pid)


# ---------------------------------------------------------------------------
# Attribute helpers
# ---------------------------------------------------------------------------

def _attr(elem, name: str):
    """Read AX attribute. Returns Python value or None."""
    if elem is None or not _try_import():
        return None
    try:
        err, value = _ax.AXUIElementCopyAttributeValue(elem, name, None)
        if err != _ax.kAXErrorSuccess:
            return None
        return value
    except Exception:
        return None


def _set_attr(elem, name: str, value) -> bool:
    if elem is None or not _try_import():
        return False
    try:
        err = _ax.AXUIElementSetAttributeValue(elem, name, value)
        return err == _ax.kAXErrorSuccess
    except Exception:
        return False


def _perform(elem, action: str) -> bool:
    if elem is None or not _try_import():
        return False
    try:
        err = _ax.AXUIElementPerformAction(elem, action)
        return err == _ax.kAXErrorSuccess
    except Exception:
        return False


def _children(elem):
    c = _attr(elem, 'AXChildren')
    if c is None:
        return []
    try:
        return list(c)
    except Exception:
        return []


def _title(elem) -> str:
    for attr in ('AXTitle', 'AXDescription', 'AXLabel', 'AXIdentifier'):
        v = _attr(elem, attr)
        if v:
            return str(v)
    return ''


def _role(elem) -> str:
    return str(_attr(elem, 'AXRole') or '')


def _subrole(elem) -> str:
    return str(_attr(elem, 'AXSubrole') or '')


def _value(elem):
    return _attr(elem, 'AXValue')


def _position_size(elem):
    pos = _attr(elem, 'AXPosition')
    size = _attr(elem, 'AXSize')
    if pos is None or size is None:
        return None
    try:
        # AXValue wraps NSPoint/NSSize — extract via AXValueGetValue
        from ApplicationServices import AXValueGetValue, kAXValueCGPointType, kAXValueCGSizeType  # type: ignore
        import objc  # type: ignore
        from Quartz import CGPoint, CGSize  # type: ignore

        p = CGPoint(0, 0)
        s = CGSize(0, 0)
        ok_p = AXValueGetValue(pos, kAXValueCGPointType, p)
        ok_s = AXValueGetValue(size, kAXValueCGSizeType, s)
        if not (ok_p and ok_s):
            return None
        return (float(p.x), float(p.y), float(s.width), float(s.height))
    except Exception:
        return None


# Maps de control types alto-nível para AXRole/AXSubrole.
_CONTROL_TYPE_MAP = {
    'Button': ('AXButton', None),
    'TextField': ('AXTextField', None),
    'Edit': ('AXTextField', None),
    'TextArea': ('AXTextArea', None),
    'Text': ('AXStaticText', None),
    'StaticText': ('AXStaticText', None),
    'CheckBox': ('AXCheckBox', None),
    'RadioButton': ('AXRadioButton', None),
    'ComboBox': ('AXComboBox', None),
    'PopUpButton': ('AXPopUpButton', None),
    'MenuItem': ('AXMenuItem', None),
    'Menu': ('AXMenu', None),
    'List': ('AXList', None),
    'ListItem': ('AXListItem', None),
    'Tree': ('AXOutline', None),
    'TreeItem': ('AXRow', None),
    'Tab': ('AXTabGroup', None),
    'TabItem': ('AXRadioButton', 'AXTabButton'),
    'Slider': ('AXSlider', None),
    'Group': ('AXGroup', None),
    'Window': ('AXWindow', None),
    'Toolbar': ('AXToolbar', None),
    'ScrollArea': ('AXScrollArea', None),
    'Hyperlink': ('AXLink', None),
    'Link': ('AXLink', None),
}


def _match_control(elem, control_type: str) -> bool:
    if not control_type:
        return True
    role_target, subrole_target = _CONTROL_TYPE_MAP.get(control_type, (control_type, None))
    role = _role(elem)
    subrole = _subrole(elem)
    if role_target and role != role_target:
        # also tolerate raw match (caller passed real AX role)
        if role != control_type:
            return False
    if subrole_target and subrole != subrole_target:
        return False
    return True


def _match_name(elem, name: str) -> bool:
    if not name:
        return True
    t = _title(elem).lower()
    v = _value(elem)
    if v is not None:
        try:
            t += ' ' + str(v).lower()
        except Exception:
            pass
    return name.lower() in t


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def find_window(pid: int, title: str = ''):
    """Find first AXWindow of an app whose title contains `title` (or any window if empty)."""
    app = app_element(pid)
    windows = _attr(app, 'AXWindows') or []
    if not title:
        # try focused first
        focused = _attr(app, 'AXFocusedWindow')
        if focused is not None:
            return focused
        return windows[0] if windows else None
    target = title.lower()
    for w in windows:
        if target in _title(w).lower():
            return w
    return windows[0] if windows else None


def find_element(root, name: str = '', control_type: str = '', max_depth: int = 12):
    """BFS para encontrar elemento que case com name + control_type."""
    if root is None:
        return None
    queue = [(root, 0)]
    seen = 0
    while queue and seen < 5000:
        elem, depth = queue.pop(0)
        seen += 1
        if depth > 0 and _match_name(elem, name) and _match_control(elem, control_type):
            return elem
        if depth < max_depth:
            for child in _children(elem):
                queue.append((child, depth + 1))
    return None


def press(elem) -> bool:
    return _perform(elem, 'AXPress')


def click_center(elem) -> tuple[float, float] | None:
    """Return center (x, y) in screen coords (for pyautogui fallback)."""
    rect = _position_size(elem)
    if not rect:
        return None
    x, y, w, h = rect
    return (x + w / 2, y + h / 2)


def set_value(elem, value: str) -> bool:
    return _set_attr(elem, 'AXValue', value)


def get_value(elem) -> str:
    v = _value(elem)
    if v is None:
        return _title(elem)
    return str(v)


def tree(root, max_depth: int = 4, max_nodes: int = 500) -> list[dict]:
    """Dump tree as JSON-friendly nested dicts (for inspection)."""
    out = []
    count = [0]

    def walk(elem, depth):
        if depth > max_depth or count[0] >= max_nodes:
            return None
        count[0] += 1
        title = _title(elem)
        role = _role(elem)
        node = {'name': title, 'type': role}
        sub = _subrole(elem)
        if sub:
            node['subrole'] = sub
        rect = _position_size(elem)
        if rect:
            x, y, w, h = rect
            node['rect'] = {'x': int(x), 'y': int(y), 'w': int(w), 'h': int(h)}
        v = _value(elem)
        if v is not None:
            try:
                sv = str(v)
                if sv:
                    node['value'] = sv[:200]
            except Exception:
                pass
        children = []
        for c in _children(elem):
            sub_node = walk(c, depth + 1)
            if sub_node:
                children.append(sub_node)
        if children:
            node['children'] = children
        return node

    for c in _children(root):
        n = walk(c, 1)
        if n:
            out.append(n)
    return out


def app_window_title(pid: int) -> str:
    try:
        app = app_element(pid)
        w = _attr(app, 'AXFocusedWindow')
        if w:
            return _title(w)
    except Exception:
        pass
    return ''
