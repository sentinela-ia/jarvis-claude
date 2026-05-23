# -*- coding: utf-8 -*-
#!/usr/bin/env python3
"""
JARVIS Clipboard Intelligence Daemon (cross-platform).
Windows: Win32 OpenClipboard/GetClipboardData/GetClipboardSequenceNumber.
macOS:   NSPasteboard via pyobjc (generalPasteboard + changeCount).

Outputs JSON lines to stdout with content classification and suggestions.
"""

import sys
import json
import re
import time
import signal

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")


# ============================================================================
# Platform-specific clipboard access
# ============================================================================
if sys.platform == 'darwin':
    try:
        from AppKit import NSPasteboard
    except ImportError:
        print(json.dumps({
            "error": "pyobjc_not_installed",
            "hint": "pip install pyobjc-core pyobjc-framework-Cocoa"
        }))
        sys.exit(1)

    _pb = NSPasteboard.generalPasteboard()

    def get_clipboard_sequence():
        return int(_pb.changeCount())

    def get_clipboard_text():
        # 'public.utf8-plain-text' = NSPasteboardTypeString moderno
        try:
            text = _pb.stringForType_('public.utf8-plain-text')
            if text:
                return str(text)
            text = _pb.stringForType_('NSStringPboardType')
            return str(text) if text else None
        except Exception:
            return None

else:
    import ctypes
    import ctypes.wintypes as wintypes

    user32 = ctypes.windll.user32
    kernel32 = ctypes.windll.kernel32

    CF_UNICODETEXT = 13

    OpenClipboard = user32.OpenClipboard
    OpenClipboard.argtypes = [wintypes.HWND]
    OpenClipboard.restype = wintypes.BOOL

    CloseClipboard = user32.CloseClipboard
    CloseClipboard.argtypes = []
    CloseClipboard.restype = wintypes.BOOL

    GetClipboardData = user32.GetClipboardData
    GetClipboardData.argtypes = [wintypes.UINT]
    GetClipboardData.restype = wintypes.HANDLE

    GetClipboardSequenceNumber = user32.GetClipboardSequenceNumber
    GetClipboardSequenceNumber.argtypes = []
    GetClipboardSequenceNumber.restype = wintypes.DWORD

    GlobalLock = kernel32.GlobalLock
    GlobalLock.argtypes = [wintypes.HANDLE]
    GlobalLock.restype = ctypes.c_void_p

    GlobalUnlock = kernel32.GlobalUnlock
    GlobalUnlock.argtypes = [wintypes.HANDLE]
    GlobalUnlock.restype = wintypes.BOOL

    def get_clipboard_sequence():
        return GetClipboardSequenceNumber()

    def get_clipboard_text():
        if not OpenClipboard(None):
            return None
        try:
            handle = GetClipboardData(CF_UNICODETEXT)
            if not handle:
                return None
            ptr = GlobalLock(handle)
            if not ptr:
                return None
            try:
                return ctypes.wstring_at(ptr)
            finally:
                GlobalUnlock(handle)
        finally:
            CloseClipboard()


# ============================================================================
# Pattern detection (cross-platform)
# ============================================================================
RE_URL = re.compile(
    r"https?://[^\s<>\"']+|www\.[^\s<>\"']+\.[a-z]{2,}[^\s<>\"']*",
    re.IGNORECASE,
)
RE_EMAIL = re.compile(r"[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}")
RE_PHONE = re.compile(
    r"(?:\+?\d{1,3}[\s\-]?)?\(?\d{2,3}\)?[\s\-]?\d{4,5}[\s\-]?\d{4}"
)
RE_ADDRESS = re.compile(
    r"(?:Rua|Av\.?|Avenida|Alameda|Travessa|Praça|Estrada|Rod\.?|Rodovia|Street|St\.?|Avenue|Ave\.?|Boulevard|Blvd\.?|Road|Rd\.?|Drive|Dr\.?|Lane|Ln\.?)"
    r"\s+.{5,}",
    re.IGNORECASE,
)
RE_CURRENCY = re.compile(
    r"(?:R\$|US\$|\$|EUR|€|£)\s*[\d.,]+|[\d.,]+\s*(?:reais|dollars|euros|pounds)",
    re.IGNORECASE,
)
RE_NUMBER = re.compile(r"^[\s]*[\-+]?[\d.,]+[\s]*$")
RE_JSON = re.compile(r"^\s*[\[{]")
RE_CODE_HINTS = re.compile(
    r"(?:def |class |function |const |let |var |import |from |#include|public |private |void |int |return |\{.*\}|=>|\.map\(|\.filter\(|console\.log|print\(|System\.out)",
    re.MULTILINE,
)

LANG_HINTS = {
    "python": re.compile(r"(?:def |import |from .+ import|print\(|class .+:)", re.M),
    "javascript": re.compile(r"(?:const |let |var |=>|console\.|require\(|module\.exports)", re.M),
    "typescript": re.compile(r"(?:interface |type |:\s*(?:string|number|boolean))", re.M),
    "java": re.compile(r"(?:public class|System\.out|private |protected )", re.M),
    "c": re.compile(r"(?:#include|printf\(|int main|void |malloc)", re.M),
    "cpp": re.compile(r"(?:std::|cout|cin|#include <iostream>|namespace)", re.M),
    "csharp": re.compile(r"(?:using System|namespace |Console\.Write)", re.M),
    "html": re.compile(r"(?:<html|<div|<span|<body|<!DOCTYPE)", re.IGNORECASE | re.M),
    "css": re.compile(r"(?:\{[^}]*(?:color|margin|padding|display)\s*:)", re.M),
    "sql": re.compile(r"(?:SELECT |INSERT |UPDATE |DELETE |CREATE TABLE|ALTER TABLE)", re.IGNORECASE | re.M),
    "bash": re.compile(r"(?:#!/bin/|echo |grep |awk |sed |chmod )", re.M),
    "rust": re.compile(r"(?:fn |let mut |impl |pub fn |use std::)", re.M),
    "go": re.compile(r"(?:func |package |import \(|fmt\.Print)", re.M),
}

RE_ENGLISH = re.compile(r"\b(?:the|is|are|was|were|have|has|been|will|would|could|should|with|that|this|from|they|their|about|which|when|there|been|into|more|than|also|just|only|very|much|such|even|most|some|other|after|before|between|because|through|during|without)\b", re.IGNORECASE)


def detect_language(text):
    for lang, pattern in LANG_HINTS.items():
        if pattern.search(text):
            return lang
    return None


def analyze(text):
    stripped = text.strip()

    m = RE_URL.search(stripped)
    if m and len(stripped) < 2048:
        return {"type": "url", "content": m.group(), "suggest": "open_browser"}

    m = RE_EMAIL.search(stripped)
    if m and len(stripped) < 200:
        return {"type": "email", "content": m.group(), "suggest": "send_email"}

    m = RE_PHONE.search(stripped)
    if m and len(stripped) < 50:
        return {"type": "phone", "content": m.group().strip(), "suggest": "call"}

    m = RE_ADDRESS.search(stripped)
    if m and len(stripped) < 300:
        return {"type": "address", "content": stripped, "suggest": "open_maps"}

    if RE_JSON.match(stripped):
        try:
            json.loads(stripped)
            return {"type": "data", "format": "json", "content": stripped[:500], "suggest": "format"}
        except (json.JSONDecodeError, ValueError):
            pass

    if RE_CODE_HINTS.search(stripped):
        lang = detect_language(stripped) or "unknown"
        return {"type": "code", "lang": lang, "content": stripped[:500], "suggest": "run_or_explain"}

    m = RE_CURRENCY.search(stripped)
    if m:
        return {"type": "number", "content": m.group().strip(), "suggest": "calculate"}

    if RE_NUMBER.match(stripped):
        return {"type": "number", "content": stripped.strip(), "suggest": "calculate"}

    words = stripped.split()
    if len(words) >= 5:
        english_hits = len(RE_ENGLISH.findall(stripped))
        ratio = english_hits / len(words)
        if ratio > 0.15:
            return {"type": "foreign_text", "lang": "en", "content": stripped[:500], "suggest": "translate"}

    return {"type": "text", "content": stripped[:500], "word_count": len(words)}


def build_output(text, analysis):
    preview = text[:200].replace("\n", " ").strip()
    return {
        "ts": int(time.time()),
        "clipboard": text[:1000],
        "analysis": analysis,
        "preview": preview,
    }


def emit(data):
    try:
        sys.stdout.write(json.dumps(data, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except Exception:
        pass


def main():
    # Modo 'once': analisa clipboard atual, imprime JSON, sai.
    if len(sys.argv) > 1 and sys.argv[1] == 'once':
        text = get_clipboard_text()
        if not text or not text.strip():
            emit({"ts": int(time.time()), "event": "empty"})
            return
        emit(build_output(text, analyze(text)))
        return

    running = [True]

    def stop(sig, frame):
        running[0] = False

    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)

    last_seq = get_clipboard_sequence()

    emit({
        "ts": int(time.time()),
        "event": "daemon_start",
        "message": "Clipboard Intelligence daemon started",
        "platform": sys.platform,
    })

    while running[0]:
        try:
            seq = get_clipboard_sequence()
            if seq != last_seq:
                last_seq = seq
                text = get_clipboard_text()
                if text and text.strip():
                    emit(build_output(text, analyze(text)))
        except Exception as e:
            emit({"ts": int(time.time()), "event": "error", "message": str(e)})

        time.sleep(0.5)

    emit({
        "ts": int(time.time()),
        "event": "daemon_stop",
        "message": "Clipboard Intelligence daemon stopped",
    })


if __name__ == "__main__":
    main()
