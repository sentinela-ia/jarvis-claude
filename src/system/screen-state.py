# -*- coding: utf-8 -*-
#!/usr/bin/env python3
"""
screen-state.py — Cross-platform desktop state monitor daemon.

Windows: uses Win32 APIs via ctypes (no screenshots).
macOS:   uses Quartz/AppKit via pyobjc (no screenshots).

Tracks open windows, foreground app, cursor position, and monitor configuration.
Outputs JSON lines to stdout (--mode stdout) or writes _screen_state.json
(--mode file) on every state change or heartbeat (2s).
"""

import sys
import json
import os
import time
import argparse
from collections import OrderedDict

sys.stdout.reconfigure(encoding="utf-8")


# ============================================================================
# macOS implementation (Quartz + AppKit via pyobjc)
# ============================================================================
if sys.platform == 'darwin':
    try:
        from Quartz import (
            CGWindowListCopyWindowInfo,
            kCGWindowListOptionOnScreenOnly,
            kCGWindowListExcludeDesktopElements,
            kCGNullWindowID,
            CGGetActiveDisplayList,
            CGDisplayBounds,
            CGMainDisplayID,
            CGEventCreate,
            CGEventGetLocation,
        )
        from AppKit import NSWorkspace, NSScreen
    except ImportError:
        print(json.dumps({
            "error": "pyobjc_not_installed",
            "hint": "pip install pyobjc-core pyobjc-framework-Quartz pyobjc-framework-Cocoa"
        }))
        sys.exit(1)

    import ctypes

    def _bounds_to_rect(b):
        # b is a CGRect dict: {X, Y, Width, Height} — origin top-left in CGWindowList
        x = int(b.get('X', 0))
        y = int(b.get('Y', 0))
        w = int(b.get('Width', 0))
        h = int(b.get('Height', 0))
        return [x, y, x + w, y + h]

    def enum_windows():
        opts = kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements
        infos = CGWindowListCopyWindowInfo(opts, kCGNullWindowID)
        results = []
        for w in infos:
            try:
                title = w.get('kCGWindowName', '') or ''
                proc = w.get('kCGWindowOwnerName', '') or ''
                pid = int(w.get('kCGWindowOwnerPID', 0))
                wnum = int(w.get('kCGWindowNumber', 0))
                layer = int(w.get('kCGWindowLayer', 0))
                onscreen = bool(w.get('kCGWindowIsOnscreen', True))
                bounds = w.get('kCGWindowBounds', {})
                # Filter: skip windows with no title AND non-app processes
                # (Dock, menu bar, etc. have layer > 0)
                if layer != 0:
                    continue
                if not title and not proc:
                    continue
                results.append(OrderedDict(
                    hwnd=wnum,
                    title=title,
                    proc=proc,
                    pid=pid,
                    rect=_bounds_to_rect(bounds),
                    min=not onscreen,
                ))
            except Exception:
                continue
        return results

    def get_foreground_info():
        try:
            app = NSWorkspace.sharedWorkspace().frontmostApplication()
            if not app:
                return None
            pid = int(app.processIdentifier())
            proc = app.localizedName() or ''
            # Find frontmost window of this pid via CGWindowList
            opts = kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements
            infos = CGWindowListCopyWindowInfo(opts, kCGNullWindowID)
            for w in infos:
                if int(w.get('kCGWindowOwnerPID', 0)) == pid and int(w.get('kCGWindowLayer', 99)) == 0:
                    return OrderedDict(
                        hwnd=int(w.get('kCGWindowNumber', 0)),
                        title=w.get('kCGWindowName', '') or '',
                        proc=proc,
                        pid=pid,
                        rect=_bounds_to_rect(w.get('kCGWindowBounds', {})),
                    )
            # No window matched (app might have no window) — return app-only entry
            return OrderedDict(hwnd=0, title='', proc=proc, pid=pid, rect=[0, 0, 0, 0])
        except Exception:
            return None

    def get_cursor_pos():
        # CGEventGetLocation: top-left origin, matches screenshot space
        try:
            ev = CGEventCreate(None)
            loc = CGEventGetLocation(ev)
            return [int(loc.x), int(loc.y)]
        except Exception:
            return [0, 0]

    def get_monitors():
        # pyobjc signature: CGGetActiveDisplayList(maxDisplays, None, None)
        #   -> (err, ids_tuple, count)
        try:
            err, display_ids, count = CGGetActiveDisplayList(16, None, None)
            if err != 0:
                return []
        except Exception:
            return []
        main_id = CGMainDisplayID()
        monitors = []
        for i, did in enumerate(display_ids[:count]):
            try:
                b = CGDisplayBounds(did)
                monitors.append(OrderedDict(
                    idx=i,
                    x=int(b.origin.x), y=int(b.origin.y),
                    w=int(b.size.width), h=int(b.size.height),
                    primary=(did == main_id),
                ))
            except Exception:
                continue
        return monitors


# ============================================================================
# Windows implementation (Win32 via ctypes)
# ============================================================================
else:
    import ctypes
    import ctypes.wintypes as wt

    user32 = ctypes.windll.user32
    kernel32 = ctypes.windll.kernel32

    WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
    MONITORENUMPROC = ctypes.WINFUNCTYPE(
        ctypes.c_int, wt.HMONITOR, wt.HDC, ctypes.POINTER(wt.RECT), wt.LPARAM
    )
    MONITOR_DEFAULTTONEAREST = 2
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000

    def get_window_text(hwnd: int) -> str:
        buf = ctypes.create_unicode_buffer(512)
        user32.GetWindowTextW(hwnd, buf, 512)
        return buf.value

    def get_window_rect(hwnd: int):
        rect = wt.RECT()
        if user32.GetWindowRect(hwnd, ctypes.byref(rect)):
            return [rect.left, rect.top, rect.right, rect.bottom]
        return [0, 0, 0, 0]

    def is_visible(hwnd: int) -> bool:
        return bool(user32.IsWindowVisible(hwnd))

    def is_minimized(hwnd: int) -> bool:
        return bool(user32.IsIconic(hwnd))

    def get_pid(hwnd: int) -> int:
        pid = wt.DWORD(0)
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        return pid.value

    def get_process_name(pid: int) -> str:
        try:
            h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
            if h:
                buf = ctypes.create_unicode_buffer(260)
                size = wt.DWORD(260)
                ok = kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size))
                kernel32.CloseHandle(h)
                if ok:
                    return os.path.basename(buf.value)
        except Exception:
            pass
        try:
            import psutil
            return psutil.Process(pid).name()
        except Exception:
            return ""

    def enum_windows():
        results = []
        def _cb(hwnd, _lparam):
            try:
                if not is_visible(hwnd):
                    return True
                title = get_window_text(hwnd)
                if not title:
                    return True
                pid = get_pid(hwnd)
                results.append(OrderedDict(
                    hwnd=hwnd, title=title, proc=get_process_name(pid),
                    pid=pid, rect=get_window_rect(hwnd), min=is_minimized(hwnd),
                ))
            except Exception:
                pass
            return True
        user32.EnumWindows(WNDENUMPROC(_cb), 0)
        return results

    def get_foreground_info():
        hwnd = user32.GetForegroundWindow()
        if not hwnd:
            return None
        try:
            pid = get_pid(hwnd)
            return OrderedDict(
                hwnd=hwnd, title=get_window_text(hwnd),
                proc=get_process_name(pid), pid=pid, rect=get_window_rect(hwnd),
            )
        except Exception:
            return None

    def get_cursor_pos():
        pt = wt.POINT()
        user32.GetCursorPos(ctypes.byref(pt))
        return [pt.x, pt.y]

    def get_monitors():
        monitors = []
        def _cb(hmon, hdc, lprect, lparam):
            try:
                mi = type("MONITORINFOEX", (ctypes.Structure,), {
                    "_fields_": [
                        ("cbSize", wt.DWORD), ("rcMonitor", wt.RECT),
                        ("rcWork", wt.RECT), ("dwFlags", wt.DWORD),
                        ("szDevice", ctypes.c_wchar * 32),
                    ]
                })()
                mi.cbSize = ctypes.sizeof(mi)
                user32.GetMonitorInfoW(hmon, ctypes.byref(mi))
                r = mi.rcMonitor
                monitors.append(OrderedDict(
                    idx=len(monitors), x=r.left, y=r.top,
                    w=r.right - r.left, h=r.bottom - r.top,
                    primary=bool(mi.dwFlags & 1),
                ))
            except Exception:
                pass
            return 1
        user32.EnumDisplayMonitors(None, None, MONITORENUMPROC(_cb), 0)
        return monitors


# ============================================================================
# Snapshot & diff (cross-platform)
# ============================================================================

def take_snapshot():
    return OrderedDict(
        ts=int(time.time()),
        fg=get_foreground_info(),
        windows=enum_windows(),
        monitors=get_monitors(),
        cursor=get_cursor_pos(),
    )


def snapshot_fingerprint(snap):
    fg_id = snap["fg"]["hwnd"] if snap["fg"] else 0
    fg_title = snap["fg"]["title"] if snap["fg"] else ""
    win_ids = tuple((w["hwnd"], w["title"], w["min"]) for w in snap["windows"])
    cx = snap["cursor"][0] // 5
    cy = snap["cursor"][1] // 5
    return (fg_id, fg_title, win_ids, cx, cy)


def main():
    parser = argparse.ArgumentParser(description="Cross-platform desktop state monitor")
    parser.add_argument("--mode", choices=["stdout", "file", "once"], default="stdout")
    args = parser.parse_args()

    # 'once' mode: dump a single snapshot and exit (useful for testing)
    if args.mode == "once":
        snap = take_snapshot()
        print(json.dumps(snap, ensure_ascii=False))
        return

    file_path = None
    if args.mode == "file":
        file_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_screen_state.json")

    prev_fp = None
    last_output_time = 0.0
    heartbeat_interval = 2.0
    poll_interval = 0.2

    while True:
        try:
            snap = take_snapshot()
            fp = snapshot_fingerprint(snap)
            now = time.monotonic()

            changed = fp != prev_fp
            heartbeat_due = (now - last_output_time) >= heartbeat_interval

            if changed or heartbeat_due:
                snap["ts"] = int(time.time())
                line = json.dumps(snap, ensure_ascii=False)

                if args.mode == "file" and file_path:
                    try:
                        tmp = file_path + ".tmp"
                        with open(tmp, "w", encoding="utf-8") as f:
                            f.write(line)
                        os.replace(tmp, file_path)
                    except Exception:
                        pass
                else:
                    print(line)
                    sys.stdout.flush()

                prev_fp = fp
                last_output_time = now

        except KeyboardInterrupt:
            break
        except Exception:
            pass

        time.sleep(poll_interval)


if __name__ == "__main__":
    main()
