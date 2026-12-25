#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
AI-KM Linux computer-use helper. Line-delimited JSON over stdio.

No third-party Python packages are required. The helper uses:
  - libX11 / libXtst via ctypes for X11 window discovery, screenshots and XTest input;
  - AT-SPI2 through PyGObject when python3-gi + gir1.2-atspi-2.0 are installed
    (accessibility reads / invoke / setValue);
  - xdotool (optional) for non-ASCII text and wtype (optional) on Wayland.

Pure Wayland deliberately does not pretend to provide per-window control: Wayland
has no protocol for arbitrary window enumeration/screenshots. This backend handles
X11 sessions and XWayland windows (the normal DISPLAY available in a Wayland session).
"""
import base64
import binascii
import ctypes
import json
import os
import shutil
import struct
import subprocess
import sys
import time
import uuid
import zlib
from collections import OrderedDict
from ctypes import (
    CFUNCTYPE, POINTER, Structure, byref, c_char_p, c_int, c_long, c_ubyte,
    c_uint, c_ulong, c_ulonglong, c_ushort, c_void_p, cast, string_at,
)


class CuaFailure(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def fail(code, message):
    raise CuaFailure(code, str(message))


try:
    import gi
    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi
    ATSPI_IMPORT_ERROR = ""
except Exception as _exc:  # optional: screenshot/X11 still work without AT-SPI
    Atspi = None
    ATSPI_IMPORT_ERROR = str(_exc)


METHODS = [
    "listApps", "findApps", "getWindows", "getAccessibilityTree", "getScreenshot",
    "invoke", "setValue", "click", "clickElement", "drag", "scroll", "pressKey",
    "typeText", "mouseMove", "activate", "show", "launch", "getRect",
]


class XWindowAttributes(Structure):
    _fields_ = [
        ("x", c_int), ("y", c_int), ("width", c_int), ("height", c_int),
        ("border_width", c_int), ("depth", c_int), ("visual", c_void_p),
        ("root", c_ulong), ("c_class", c_int), ("bit_gravity", c_int),
        ("win_gravity", c_int), ("backing_store", c_int),
        ("backing_planes", c_ulong), ("backing_pixel", c_ulong),
        ("save_under", c_int), ("colormap", c_ulong), ("map_installed", c_int),
        ("map_state", c_int), ("all_event_masks", c_long),
        ("your_event_mask", c_long), ("do_not_propagate_mask", c_long),
        ("override_redirect", c_int), ("screen", c_void_p),
    ]


class XImage(Structure):
    _fields_ = [
        ("width", c_int), ("height", c_int), ("xoffset", c_int), ("format", c_int),
        ("data", c_void_p), ("byte_order", c_int), ("bitmap_unit", c_int),
        ("bitmap_bit_order", c_int), ("bitmap_pad", c_int), ("depth", c_int),
        ("bytes_per_line", c_int), ("bits_per_pixel", c_int),
        ("red_mask", c_ulong), ("green_mask", c_ulong), ("blue_mask", c_ulong),
        ("obdata", c_void_p), ("f", c_void_p * 8),
    ]


def _proto(lib, name, restype, argtypes):
    fn = getattr(lib, name)
    fn.restype = restype
    fn.argtypes = argtypes
    return fn


class X11:
    def __init__(self):
        try:
            self.x = ctypes.CDLL("libX11.so.6")
        except Exception as e:
            fail("DISPLAY_UNAVAILABLE", "libX11.so.6 is not available: %s" % e)
        try:
            self.xt = ctypes.CDLL("libXtst.so.6")
        except Exception:
            self.xt = None

        self.atoms = {}
        self.last_xerror = 0
        self._error_cb = CFUNCTYPE(c_int, c_void_p, c_void_p)(self._on_xerror)

        x = self.x
        _proto(x, "XOpenDisplay", c_void_p, [c_char_p])
        _proto(x, "XCloseDisplay", c_int, [c_void_p])
        _proto(x, "XDefaultRootWindow", c_ulong, [c_void_p])
        _proto(x, "XInternAtom", c_ulong, [c_void_p, c_char_p, c_int])
        _proto(x, "XFree", c_int, [c_void_p])
        _proto(x, "XFlush", c_int, [c_void_p])
        _proto(x, "XSync", c_int, [c_void_p, c_int])
        _proto(x, "XSetErrorHandler", c_void_p, [c_void_p])
        _proto(x, "XGetWindowProperty", c_int, [
            c_void_p, c_ulong, c_ulong, c_long, c_long, c_int, c_ulong,
            POINTER(c_ulong), POINTER(c_int), POINTER(c_ulong),
            POINTER(c_ulong), POINTER(c_void_p),
        ])
        _proto(x, "XGetWindowAttributes", c_int, [c_void_p, c_ulong, POINTER(XWindowAttributes)])
        _proto(x, "XTranslateCoordinates", c_int, [
            c_void_p, c_ulong, c_ulong, c_int, c_int,
            POINTER(c_int), POINTER(c_int), POINTER(c_ulong),
        ])
        _proto(x, "XQueryTree", c_int, [
            c_void_p, c_ulong, POINTER(c_ulong), POINTER(c_ulong),
            POINTER(POINTER(c_ulong)), POINTER(c_uint),
        ])
        _proto(x, "XFetchName", c_int, [c_void_p, c_ulong, POINTER(c_char_p)])
        _proto(x, "XMapRaised", c_int, [c_void_p, c_ulong])
        _proto(x, "XRaiseWindow", c_int, [c_void_p, c_ulong])
        _proto(x, "XSetInputFocus", c_int, [c_void_p, c_ulong, c_int, c_ulong])
        _proto(x, "XGetInputFocus", c_int, [c_void_p, POINTER(c_ulong), POINTER(c_int)])
        _proto(x, "XStringToKeysym", c_ulong, [c_char_p])
        _proto(x, "XKeysymToKeycode", c_uint, [c_void_p, c_ulong])
        _proto(x, "XkbKeycodeToKeysym", c_ulong, [c_void_p, c_uint, c_int, c_int])
        _proto(x, "XQueryPointer", c_int, [
            c_void_p, c_ulong, POINTER(c_ulong), POINTER(c_ulong),
            POINTER(c_int), POINTER(c_int), POINTER(c_int), POINTER(c_int),
            POINTER(c_uint),
        ])
        _proto(x, "XGetImage", c_void_p, [
            c_void_p, c_ulong, c_int, c_int, c_uint, c_uint, c_ulong, c_int,
        ])
        _proto(x, "XDestroyImage", c_int, [c_void_p])
        x.XSetErrorHandler(cast(self._error_cb, c_void_p))

        self.dpy = x.XOpenDisplay(None)
        if not self.dpy:
            fail("DISPLAY_UNAVAILABLE", "Cannot open X11 display (is DISPLAY set? Wayland-only sessions are not supported)")
        self.root = x.XDefaultRootWindow(self.dpy)
        self.input_available = self.xt is not None
        if self.xt is not None:
            _proto(self.xt, "XTestFakeMotionEvent", c_int, [c_void_p, c_int, c_int, c_int, c_ulong])
            _proto(self.xt, "XTestFakeButtonEvent", c_int, [c_void_p, c_uint, c_int, c_ulong])
            _proto(self.xt, "XTestFakeKeyEvent", c_int, [c_void_p, c_uint, c_int, c_ulong])
            if hasattr(self.xt, "XTestFakeRelativeMotionEvent"):
                _proto(self.xt, "XTestFakeRelativeMotionEvent", c_int, [c_void_p, c_int, c_int, c_ulong])
            else:
                self.input_available = False

    def _on_xerror(self, _display, _event):
        self.last_xerror += 1
        return 0

    def atom(self, name):
        if name not in self.atoms:
            self.atoms[name] = int(self.x.XInternAtom(self.dpy, name.encode("utf-8"), 0))
        return self.atoms[name]

    def get_prop(self, win, name, want_type=0):
        atom = self.atom(name)
        actual_type = c_ulong()
        actual_format = c_int()
        nitems = c_ulong()
        bytes_after = c_ulong()
        prop = c_void_p()
        self.last_xerror = 0
        status = self.x.XGetWindowProperty(
            self.dpy, win, atom, 0, 1024 * 1024, 0, want_type,
            byref(actual_type), byref(actual_format), byref(nitems), byref(bytes_after), byref(prop),
        )
        if status != 0 or not prop.value:
            if prop.value:
                self.x.XFree(prop)
            return None, 0
        try:
            fmt = int(actual_format.value)
            n = int(nitems.value)
            if fmt == 8:
                return string_at(prop.value, n), fmt
            if fmt == 16:
                arr = cast(prop.value, POINTER(c_ushort))
                return [int(arr[i]) for i in range(n)], fmt
            if fmt == 32:
                arr = cast(prop.value, POINTER(c_ulong))
                return [int(arr[i]) for i in range(n)], fmt
            return None, fmt
        finally:
            self.x.XFree(prop)

    def prop_text(self, win, name):
        value, fmt = self.get_prop(win, name)
        if value is None or fmt != 8:
            return ""
        if isinstance(value, bytes):
            return value.split(b"\0", 1)[0].decode("utf-8", "replace")
        return ""

    def window_title(self, win):
        title = self.prop_text(win, "_NET_WM_NAME").strip()
        if title:
            return title
        name = c_char_p()
        self.last_xerror = 0
        if self.x.XFetchName(self.dpy, win, byref(name)) and name.value:
            try:
                return name.value.decode("utf-8", "replace")
            finally:
                self.x.XFree(cast(name, c_void_p))
        return self.prop_text(win, "WM_NAME").strip()

    def window_pid(self, win):
        value, fmt = self.get_prop(win, "_NET_WM_PID")
        if value and fmt == 32:
            return int(value[0])
        return 0

    def window_class(self, win):
        value, fmt = self.get_prop(win, "WM_CLASS")
        if value and fmt == 8 and isinstance(value, bytes):
            parts = [p.decode("utf-8", "replace") for p in value.split(b"\0") if p]
            if parts:
                return parts[-1]
        return ""

    def attrs(self, win):
        attrs = XWindowAttributes()
        self.last_xerror = 0
        if not self.x.XGetWindowAttributes(self.dpy, win, byref(attrs)):
            return None
        return attrs

    def geometry(self, win):
        attrs = self.attrs(win)
        if attrs is None:
            fail("WINDOW_NOT_FOUND", "The selected window no longer exists")
        rx = c_int(0)
        ry = c_int(0)
        child = c_ulong(0)
        self.x.XTranslateCoordinates(self.dpy, win, self.root, 0, 0, byref(rx), byref(ry), byref(child))
        return int(rx.value), int(ry.value), int(attrs.width), int(attrs.height)

    def query_children(self, win):
        root_ret = c_ulong()
        parent_ret = c_ulong()
        children = POINTER(c_ulong)()
        count = c_uint()
        self.last_xerror = 0
        if not self.x.XQueryTree(self.dpy, win, byref(root_ret), byref(parent_ret), byref(children), byref(count)):
            return []
        try:
            return [int(children[i]) for i in range(int(count.value))]
        finally:
            if children:
                self.x.XFree(cast(children, c_void_p))

    def parent(self, win):
        root_ret = c_ulong()
        parent_ret = c_ulong()
        children = POINTER(c_ulong)()
        count = c_uint()
        self.last_xerror = 0
        if not self.x.XQueryTree(self.dpy, win, byref(root_ret), byref(parent_ret), byref(children), byref(count)):
            return 0
        if children:
            self.x.XFree(cast(children, c_void_p))
        return int(parent_ret.value)

    def all_windows(self):
        clients, fmt = self.get_prop(self.root, "_NET_CLIENT_LIST")
        if clients and fmt == 32:
            out = []
            for w in clients:
                attrs = self.attrs(w)
                if attrs is not None and not attrs.override_redirect:
                    out.append(int(w))
            return out
        out = []
        for w in self.query_children(self.root):
            attrs = self.attrs(w)
            if attrs is not None and attrs.map_state == 2 and not attrs.override_redirect:
                out.append(int(w))
        return out

    def is_hidden(self, win):
        value, fmt = self.get_prop(win, "_NET_WM_STATE")
        if value and fmt == 32:
            return self.atom("_NET_WM_STATE_HIDDEN") in value
        return False

    def window_info(self, win):
        pid = self.window_pid(win)
        x, y, width, height = self.geometry(win)
        attrs = self.attrs(win)
        hidden = self.is_hidden(win)
        transient, transient_fmt = self.get_prop(win, "WM_TRANSIENT_FOR")
        owned = bool(transient and transient_fmt == 32 and transient[0])
        return {
            "windowId": str(win),
            "title": self.window_title(win),
            "className": self.window_class(win),
            "pid": pid,
            "x": x, "y": y, "width": width, "height": height,
            "isVisible": bool(attrs is not None and attrs.map_state == 2 and not hidden),
            "isMinimized": hidden,
            "isOwned": owned,
            "isCloaked": False,
            "hasContent": True,
        }

    def hwnd(self, req):
        try:
            h = int(str(req.get("windowId", "")))
        except Exception:
            fail("INVALID_ARGUMENT", "windowId is required")
        if h <= 0:
            fail("INVALID_ARGUMENT", "windowId is required")
        attrs = self.attrs(h)
        if attrs is None:
            fail("WINDOW_NOT_FOUND", "The selected window no longer exists")
        app_id = str(req.get("appId", ""))
        if app_id and not window_matches_app(h, app_id):
            fail("WINDOW_APP_MISMATCH", "The selected window does not belong to the authorized application")
        return h

    def ensure_input(self):
        if not self.input_available:
            fail("INPUT_UNAVAILABLE", "libXtst.so.6 with XTest is required for mouse and keyboard input")

    def focus_window(self):
        focus = c_ulong(0)
        revert = c_int(0)
        self.x.XGetInputFocus(self.dpy, byref(focus), byref(revert))
        return int(focus.value)

    def top_window(self, win):
        cur = int(win)
        for _ in range(64):
            if cur == 0 or cur == self.root:
                return cur
            p = self.parent(cur)
            if p == 0 or p == self.root:
                return cur
            cur = p
        return cur

    def ensure_foreground(self, win):
        focus = self.focus_window()
        if focus in (0, 1) or self.top_window(focus) != self.top_window(win):
            fail("TARGET_NOT_FOREGROUND", "The target window must be in the foreground for system input; call window.activate() first")

    def activate(self, win):
        attrs = self.attrs(win)
        if attrs is None:
            fail("WINDOW_NOT_FOUND", "The selected window no longer exists")
        if attrs.map_state != 2:
            self.x.XMapRaised(self.dpy, win)
        self.x.XRaiseWindow(self.dpy, win)
        self.x.XSetInputFocus(self.dpy, win, 2, 0)
        self.x.XFlush(self.dpy)
        time.sleep(0.08)
        return {"dispatched": True, "foregroundChanged": self.top_window(self.focus_window()) == self.top_window(win), "windowId": str(win)}

    def show(self, win):
        attrs = self.attrs(win)
        if attrs is None:
            fail("WINDOW_NOT_FOUND", "The selected window no longer exists")
        self.x.XMapRaised(self.dpy, win)
        self.x.XFlush(self.dpy)
        time.sleep(0.05)
        return {"dispatched": True, "windowId": str(win), "foregroundChanged": None}

    def pointer(self):
        root_ret = c_ulong(0)
        child_ret = c_ulong(0)
        rx = c_int(0)
        ry = c_int(0)
        wx = c_int(0)
        wy = c_int(0)
        mask = c_uint(0)
        self.x.XQueryPointer(self.dpy, self.root, byref(root_ret), byref(child_ret), byref(rx), byref(ry), byref(wx), byref(wy), byref(mask))
        return int(rx.value), int(ry.value)

    def flush(self):
        self.x.XFlush(self.dpy)
        time.sleep(0.015)

    def screenshot(self, req):
        win = self.hwnd(req)
        attrs = self.attrs(win)
        if attrs is None:
            fail("WINDOW_NOT_FOUND", "The selected window no longer exists")
        if attrs.map_state != 2 or self.is_hidden(win):
            fail("WINDOW_MINIMIZED", "Restore the window before taking a screenshot")
        width, height = int(attrs.width), int(attrs.height)
        if width <= 0 or height <= 0:
            fail("WINDOW_NOT_FOUND", "Window has empty bounds")
        max_edge = max(256, min(4096, int(req.get("maxEdge") or 2048)))
        max_bytes = max(65536, min(8 * 1024 * 1024, int(req.get("maxBytes") or 2 * 1024 * 1024)))
        self.last_xerror = 0
        img_ptr = self.x.XGetImage(self.dpy, win, 0, 0, width, height, c_ulong(-1).value, 2)
        if not img_ptr:
            fail("SCREENSHOT_FAILED", "XGetImage failed; the window may be on a compositor/Wayland surface that does not allow X11 capture")
        try:
            img = cast(img_ptr, POINTER(XImage)).contents
            bpp = int(img.bits_per_pixel)
            stride = int(img.bytes_per_line)
            byte_order = int(img.byte_order)
            raw = string_at(img.data, stride * height)
            rgb = _ximage_to_rgb(raw, width, height, stride, bpp, byte_order, int(img.red_mask), int(img.green_mask), int(img.blue_mask))
        finally:
            self.x.XDestroyImage(img_ptr)

        scale = min(1.0, float(max_edge) / float(max(width, height)))
        out_w = max(1, int(round(width * scale)))
        out_h = max(1, int(round(height * scale)))
        data = rgb if (out_w == width and out_h == height) else _downscale_rgb(rgb, width, height, out_w, out_h)
        png = _png_encode(data, out_w, out_h)
        loop = 0
        while len(png) > max_bytes and loop < 6:
            loop += 1
            scale = min(0.85, (float(max_bytes) / max(1, len(png))) ** 0.5 * 0.95)
            nw = max(1, int(out_w * scale))
            nh = max(1, int(out_h * scale))
            if nw == out_w and nh == out_h:
                nw, nh = max(1, out_w - 1), max(1, out_h - 1)
            data = _downscale_rgb(data, out_w, out_h, nw, nh)
            out_w, out_h = nw, nh
            png = _png_encode(data, out_w, out_h)
        return {
            "mime": "image/png",
            "data": base64.b64encode(png).decode("ascii"),
            "width": out_w, "height": out_h,
            "sourceWidth": width, "sourceHeight": height,
        }

    def click(self, req, already_checked=False):
        self.ensure_input()
        win = int(req["_checkedWindow"]) if already_checked and "_checkedWindow" in req else self.hwnd(req)
        x = int(req.get("x", 0))
        y = int(req.get("y", 0))
        wx, wy, width, height = self.geometry(win)
        if not (0 <= x < width and 0 <= y < height):
            fail("INVALID_ARGUMENT", "Coordinates are outside the window bounds")
        self.ensure_foreground(win)
        button = {"left": 1, "middle": 2, "right": 3}.get(str(req.get("button", "left")), 1)
        count = max(1, min(3, int(req.get("clickCount", 1))))
        hold = max(0, min(5000, int(req.get("holdMs", 0))))
        mods = _modifier_keycodes(self, req.get("modifiers"))
        self.xt.XTestFakeMotionEvent(self.dpy, -1, wx + x, wy + y, 0)
        _send_mods(self, mods, True)
        for _ in range(count):
            self.xt.XTestFakeButtonEvent(self.dpy, button, 1, 0)
            self.x.XFlush(self.dpy)
            if hold > 0:
                time.sleep(hold / 1000.0)
            self.xt.XTestFakeButtonEvent(self.dpy, button, 0, 0)
            self.x.XFlush(self.dpy)
            time.sleep(0.03)
        _send_mods(self, mods, False)
        self.flush()
        return {"dispatched": True, "hoverRoute": "system-pointer", "foregroundChanged": None}

    def drag(self, req):
        self.ensure_input()
        win = self.hwnd(req)
        wx, wy, width, height = self.geometry(win)
        x1, y1 = int(req.get("fromX", 0)), int(req.get("fromY", 0))
        x2, y2 = int(req.get("toX", 0)), int(req.get("toY", 0))
        if not (0 <= x1 < width and 0 <= y1 < height and 0 <= x2 < width and 0 <= y2 < height):
            fail("INVALID_ARGUMENT", "Coordinates are outside the window bounds")
        self.ensure_foreground(win)
        button = {"left": 1, "middle": 2, "right": 3}.get(str(req.get("button", "left")), 1)
        self.xt.XTestFakeMotionEvent(self.dpy, -1, wx + x1, wy + y1, 0)
        self.x.XFlush(self.dpy)
        self.xt.XTestFakeButtonEvent(self.dpy, button, 1, 0)
        self.x.XFlush(self.dpy)
        for i in range(1, 13):
            px = x1 + int((x2 - x1) * i / 12)
            py = y1 + int((y2 - y1) * i / 12)
            self.xt.XTestFakeMotionEvent(self.dpy, -1, wx + px, wy + py, 0)
            self.x.XFlush(self.dpy)
            time.sleep(0.008)
        self.xt.XTestFakeButtonEvent(self.dpy, button, 0, 0)
        self.flush()
        return {"dispatched": True, "hoverRoute": "system-pointer"}

    def scroll(self, req):
        self.ensure_input()
        win = self.hwnd(req)
        wx, wy, width, height = self.geometry(win)
        x, y = int(req.get("x", 0)), int(req.get("y", 0))
        if not (0 <= x < width and 0 <= y < height):
            fail("INVALID_ARGUMENT", "Coordinates are outside the window bounds")
        self.ensure_foreground(win)
        self.xt.XTestFakeMotionEvent(self.dpy, -1, wx + x, wy + y, 0)
        self.x.XFlush(self.dpy)
        dy = int(round(float(req.get("deltaLinesY") or 0)))
        dx = int(round(float(req.get("deltaLinesX") or 0)))
        if abs(dy) > 100 or abs(dx) > 100:
            fail("INVALID_ARGUMENT", "Scroll delta is limited to 100 lines per call")
        for _ in range(abs(dy)):
            b = 4 if dy > 0 else 5
            self.xt.XTestFakeButtonEvent(self.dpy, b, 1, 0)
            self.xt.XTestFakeButtonEvent(self.dpy, b, 0, 0)
            self.x.XFlush(self.dpy)
            time.sleep(0.008)
        for _ in range(abs(dx)):
            b = 7 if dx > 0 else 6
            self.xt.XTestFakeButtonEvent(self.dpy, b, 1, 0)
            self.xt.XTestFakeButtonEvent(self.dpy, b, 0, 0)
            self.x.XFlush(self.dpy)
            time.sleep(0.008)
        self.flush()
        return {"dispatched": True, "hoverRoute": "system-pointer"}

    def press_key(self, req):
        self.ensure_input()
        win = self.hwnd(req)
        self.ensure_foreground(win)
        mods = _modifier_keycodes(self, req.get("modifiers"))
        key = str(req.get("key", ""))
        keycode, auto_shift = _keycode(self, key)
        if auto_shift:
            mods.append(int(self.x.XKeysymToKeycode(self.dpy, int(self.x.XStringToKeysym(b"Shift_L")))))
        _send_mods(self, mods, True)
        self.xt.XTestFakeKeyEvent(self.dpy, keycode, 1, 0)
        self.xt.XTestFakeKeyEvent(self.dpy, keycode, 0, 0)
        _send_mods(self, mods, False)
        self.flush()
        return {"dispatched": True, "foregroundChanged": None}

    def type_text(self, req):
        self.ensure_input()
        win = self.hwnd(req)
        self.ensure_foreground(win)
        text = str(req.get("text", ""))
        if not text:
            return {"dispatched": True, "foregroundChanged": None}
        non_ascii = any(ord(ch) > 127 for ch in text)
        if non_ascii:
            exe = shutil.which("xdotool")
            if exe:
                r = subprocess.run([exe, "type", "--clearmodifiers", "--delay", "20", "--", text], env=os.environ.copy(), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=120)
                if r.returncode == 0:
                    return {"dispatched": True, "foregroundChanged": None, "route": "xdotool"}
                fail("TEXT_INPUT_FAILED", "xdotool type failed: " + r.stderr.decode("utf-8", "replace")[:300])
            wtype = shutil.which("wtype")
            if wtype and os.environ.get("WAYLAND_DISPLAY"):
                r = subprocess.run([wtype, "--", text], env=os.environ.copy(), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=120)
                if r.returncode == 0:
                    return {"dispatched": True, "foregroundChanged": None, "route": "wtype"}
            fail("TEXT_INPUT_UNAVAILABLE", "Non-ASCII typing on Linux needs xdotool (X11/XWayland) or wtype (Wayland); install xdotool or use ASCII/setValue")
        for ch in text:
            key, auto_shift = _keycode(self, ch)
            shift_code = int(self.x.XKeysymToKeycode(self.dpy, int(self.x.XStringToKeysym(b"Shift_L"))))
            if auto_shift:
                self.xt.XTestFakeKeyEvent(self.dpy, shift_code, 1, 0)
            self.xt.XTestFakeKeyEvent(self.dpy, key, 1, 0)
            self.xt.XTestFakeKeyEvent(self.dpy, key, 0, 0)
            if auto_shift:
                self.xt.XTestFakeKeyEvent(self.dpy, shift_code, 0, 0)
            self.x.XFlush(self.dpy)
            time.sleep(0.002)
        self.flush()
        return {"dispatched": True, "foregroundChanged": None, "route": "xtest"}

    def mouse_move(self, req):
        self.ensure_input()
        win = self.hwnd(req)
        self.ensure_foreground(win)
        x, y = int(req.get("x", 0)), int(req.get("y", 0))
        if bool(req.get("moveBy")):
            self.xt.XTestFakeRelativeMotionEvent(self.dpy, x, y, 0)
        else:
            wx, wy, width, height = self.geometry(win)
            if not (0 <= x < width and 0 <= y < height):
                fail("INVALID_ARGUMENT", "Coordinates are outside the window bounds")
            self.xt.XTestFakeMotionEvent(self.dpy, -1, wx + x, wy + y, 0)
        self.flush()
        return {"dispatched": True, "systemPointerMoved": True}


def _modifier_keycodes(x, modifiers):
    names = {"ctrl": "Control_L", "control": "Control_L", "alt": "Alt_L", "shift": "Shift_L", "win": "Super_L", "super": "Super_L"}
    out = []
    for m in (modifiers or []):
        symname = names.get(str(m).lower())
        if not symname:
            continue
        sym = int(x.x.XStringToKeysym(symname.encode("ascii")))
        code = int(x.x.XKeysymToKeycode(x.dpy, sym))
        if code:
            out.append(code)
    return out


def _send_mods(x, codes, down):
    order = codes if down else list(reversed(codes))
    for code in order:
        x.xt.XTestFakeKeyEvent(x.dpy, code, 1 if down else 0, 0)
    if codes:
        x.x.XFlush(x.dpy)


KEY_ALIASES = {
    "enter": "Return", "return": "Return", "esc": "Escape", "escape": "Escape",
    "tab": "Tab", "space": "space", "backspace": "BackSpace", "delete": "Delete",
    "insert": "Insert", "home": "Home", "end": "End", "pageup": "Prior",
    "pagedown": "Next", "left": "Left", "right": "Right", "up": "Up", "down": "Down",
    "ctrl": "Control_L", "control": "Control_L", "shift": "Shift_L", "alt": "Alt_L",
    "win": "Super_L", "super": "Super_L", "winleft": "Super_L", "superleft": "Super_L",
    "print": "Print", "printscreen": "Print", "pause": "Pause", "capslock": "Caps_Lock",
}


def _keycode(x, key):
    k = str(key or "").strip()
    if not k:
        fail("INVALID_ARGUMENT", "key is required")
    if len(k) == 1:
        ch = k
        if ch == "\n":
            k = "Return"
        elif ch == "\t":
            k = "Tab"
        elif ch == " ":
            k = "space"
        else:
            code_point = ord(ch)
            # Latin-1 keysyms equal their code point; non-ASCII uses the Unicode keysym range.
            want = code_point if code_point < 128 else (0x01000000 | code_point)
            code = int(x.x.XKeysymToKeycode(x.dpy, want))
            if not code:
                alt = x.x.XStringToKeysym(ch.encode("utf-8"))
                if alt:
                    want = int(alt)
                    code = int(x.x.XKeysymToKeycode(x.dpy, want))
            if not code:
                fail("INVALID_ARGUMENT", "No keycode for character: %r" % ch)
            # Determine whether the symbol is produced only with Shift on the current layout.
            unshift = int(x.x.XkbKeycodeToKeysym(x.dpy, code, 0, 0))
            auto_shift = (unshift != want)
            return code, bool(auto_shift)
    else:
        k = KEY_ALIASES.get(k.lower(), k)
        if len(k) >= 2 and k[0].lower() == "f" and k[1:].isdigit():
            k = "F" + k[1:]
        sym = x.x.XStringToKeysym(k.encode("utf-8"))
        if not sym:
            # allow lowercase aliases such as "return" after mapping
            sym = x.x.XStringToKeysym(k.capitalize().encode("utf-8"))
        if not sym:
            fail("INVALID_ARGUMENT", "Unknown key name: " + k)
        code = int(x.x.XKeysymToKeycode(x.dpy, int(sym)))
        if not code:
            fail("INVALID_ARGUMENT", "Key is not mapped on the current layout: " + k)
        unshift = int(x.x.XkbKeycodeToKeysym(x.dpy, code, 0, 0))
        return code, bool(unshift != int(sym))
    return _keycode(x, k)


def _ximage_to_rgb(raw, width, height, stride, bpp, byte_order, red_mask, green_mask, blue_mask):
    if bpp not in (16, 24, 32):
        fail("SCREENSHOT_FAILED", "Unsupported X11 pixel format: %s bpp" % bpp)
    step = bpp // 8
    out = bytearray(width * height * 3)
    shifts = []
    for mask in (red_mask, green_mask, blue_mask):
        if not mask:
            shifts.append(None)
        else:
            shift = (mask & -mask).bit_length() - 1
            shifts.append((shift, mask >> shift))
    pos = 0
    for y in range(height):
        row = y * stride
        for x in range(width):
            off = row + x * step
            if bpp == 32:
                value = raw[off] | (raw[off + 1] << 8) | (raw[off + 2] << 16) | (raw[off + 3] << 24)
                if byte_order != 0:
                    value = int.from_bytes(raw[off:off + 4], "big")
            elif bpp == 24:
                if byte_order == 0:
                    value = raw[off] | (raw[off + 1] << 8) | (raw[off + 2] << 16)
                else:
                    value = (raw[off] << 16) | (raw[off + 1] << 8) | raw[off + 2]
            else:
                value = int.from_bytes(raw[off:off + 2], "little" if byte_order == 0 else "big")
            for i, sm in enumerate(shifts):
                if sm is None:
                    out[pos + i] = 0
                else:
                    shift, mask = sm
                    out[pos + i] = ((value >> shift) & mask) * 255 // max(1, mask)
            pos += 3
    return out


def _downscale_rgb(rgb, w, h, nw, nh):
    out = bytearray(nw * nh * 3)
    for y in range(nh):
        sy = min(h - 1, y * h // nh)
        src = sy * w * 3
        dst = y * nw * 3
        for x in range(nw):
            sx = min(w - 1, x * w // nw)
            s = src + sx * 3
            d = dst + x * 3
            out[d:d + 3] = rgb[s:s + 3]
    return out


def _png_chunk(tag, data):
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", binascii.crc32(tag + data) & 0xFFFFFFFF)


def _png_encode(rgb, width, height):
    raw = bytearray()
    stride = width * 3
    for y in range(height):
        raw.append(0)
        raw.extend(rgb[y * stride:(y + 1) * stride])
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
        + _png_chunk(b"IDAT", zlib.compress(bytes(raw), 6))
        + _png_chunk(b"IEND", b"")
    )


def _proc_exe(pid):
    if not pid:
        return ""
    try:
        exe = os.readlink("/proc/%d/exe" % pid)
        if exe.endswith(" (deleted)"):
            exe = exe[:-10]
        return exe
    except Exception:
        try:
            with open("/proc/%d/cmdline" % pid, "rb") as f:
                cmd = f.read().split(b"\0", 1)[0].decode("utf-8", "replace")
            return cmd if os.path.isabs(cmd) else ""
        except Exception:
            return ""


def _proc_name(pid):
    try:
        with open("/proc/%d/comm" % pid, "r", encoding="utf-8", errors="replace") as f:
            name = f.read().strip()
            if name:
                return name
    except Exception:
        pass
    return os.path.basename(_proc_exe(pid))


def _same_path(a, b):
    if not a or not b:
        return False
    try:
        return os.path.realpath(a) == os.path.realpath(b)
    except Exception:
        return os.path.normpath(a) == os.path.normpath(b)


def window_matches_app(win, app_id):
    pid = X.window_pid(win)
    if app_id.startswith("pid:"):
        try:
            return pid == int(app_id[4:])
        except Exception:
            return False
    exe = _proc_exe(pid)
    return _same_path(exe, app_id)


def _visible_windows():
    out = []
    for w in X.all_windows():
        info = X.window_info(w)
        if info["isVisible"]:
            out.append((w, info))
    # Main windows first; transient dialogs/tooltips stay available but do not become windows[0].
    return sorted(out, key=lambda pair: 1 if (pair[1].get("isOwned") or not pair[1].get("title")) else 0)


def _running_apps():
    apps = OrderedDict()
    for w, info in _visible_windows():
        pid = info["pid"]
        exe = _proc_exe(pid)
        if not exe:
            continue
        key = os.path.realpath(exe)
        if key in apps:
            apps[key]["windowCount"] += 1
            if not apps[key].get("title"):
                apps[key]["title"] = info["title"]
            continue
        name = _proc_name(pid) or os.path.basename(exe)
        apps[key] = {
            "id": key, "name": name, "displayName": name, "exePath": key,
            "isRunning": True, "windowCount": 1, "title": info["title"], "identity": None,
        }
    return sorted(apps.values(), key=lambda a: str(a.get("name", "")).lower())


def list_apps(_req):
    return {"apps": _running_apps()}


def find_apps(req):
    query = str(req.get("query", "")).strip()
    max_matches = max(1, min(200, int(req.get("maxAppMatches") or 20)))
    all_apps = _running_apps()
    hits = []
    qpath = ""
    if os.path.isabs(query):
        try:
            qpath = os.path.realpath(query)
        except Exception:
            qpath = ""
    for app in all_apps:
        if not query or query.lower() in str(app["id"]).lower() or query.lower() in str(app["name"]).lower():
            hits.append(app)
        elif qpath and _same_path(qpath, app["exePath"]):
            hits.append(app)
    if qpath and os.path.isfile(qpath) and not any(_same_path(qpath, a["id"]) for a in hits):
        name = os.path.basename(qpath)
        hits.append({"id": qpath, "name": os.path.splitext(name)[0], "displayName": os.path.splitext(name)[0], "exePath": qpath, "isRunning": False, "windowCount": 0, "title": "", "identity": None})
    if len(hits) > max_matches:
        fail("AMBIGUOUS_APP", "Too many matching applications; refine the query")
    return {"apps": hits}


def get_windows(req):
    app_id = str(req.get("appId", ""))
    if not app_id:
        fail("INVALID_ARGUMENT", "appId is required")
    rows = []
    for w, info in _visible_windows():
        if window_matches_app(w, app_id):
            rows.append(info)
    return {"windows": rows}


def launch_app(req):
    exe = str(req.get("exePath", ""))
    if not exe or not os.path.isfile(exe) or not os.access(exe, os.X_OK):
        fail("APP_NOT_FOUND", "Executable not found or not executable: " + exe)
    try:
        subprocess.Popen([exe], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    except Exception as e:
        fail("LAUNCH_FAILED", str(e))
    return {"launched": True}


def activate(req):
    h = X.hwnd(req)
    return X.activate(h)


def show_win(req):
    h = X.hwnd(req)
    return X.show(h)


def get_rect(req):
    h = X.hwnd(req)
    x, y, w, hh = X.geometry(h)
    return {"x": x, "y": y, "width": w, "height": hh}


def click(req):
    return X.click(req)


def drag(req):
    return X.drag(req)


def scroll(req):
    return X.scroll(req)


def press_key(req):
    return X.press_key(req)


def type_text(req):
    return X.type_text(req)


def mouse_move(req):
    return X.mouse_move(req)


# ---------------- accessibility (AT-SPI2) ----------------

SNAPSHOT_SEQ = 0
SNAPSHOTS = OrderedDict()


def _atspi_ready():
    if Atspi is None:
        fail("AX_UNAVAILABLE", "Linux accessibility needs python3-gi and gir1.2-atspi-2.0 (%s)" % ATSPI_IMPORT_ERROR)


def _atspi_apps():
    desktop = Atspi.get_desktop(0)
    if desktop is None:
        return []
    out = []
    try:
        n = int(desktop.get_child_count())
    except Exception:
        n = 0
    for i in range(n):
        try:
            app = desktop.get_child_at_index(i)
            if app is not None:
                out.append(app)
        except Exception:
            continue
    return out


def _atspi_name(node):
    try:
        return str(node.get_name() or "")
    except Exception:
        return ""


def _atspi_role(node):
    try:
        return str(node.get_role_name() or "")
    except Exception:
        return ""


def _atspi_pid(node):
    try:
        return int(node.get_process_id())
    except Exception:
        return -1


def _find_atspi_window(win):
    info = X.window_info(win)
    title = str(info.get("title") or "")
    pid = int(info.get("pid") or 0)
    apps = _atspi_apps()
    ordered = [a for a in apps if _atspi_pid(a) == pid] + [a for a in apps if _atspi_pid(a) != pid]
    for app in ordered:
        try:
            if _atspi_pid(app) != pid:
                continue
            n = int(app.get_child_count())
        except Exception:
            continue
        fallback = None
        for i in range(n):
            try:
                child = app.get_child_at_index(i)
            except Exception:
                continue
            if child is None:
                continue
            role = _atspi_role(child).lower()
            if role in ("frame", "dialog", "window", "file chooser", "alert"):
                if fallback is None:
                    fallback = child
                if title and _atspi_name(child) == title:
                    return child
        if fallback is not None:
            return fallback
    fail("AX_UNAVAILABLE", "This window was not exposed on the AT-SPI accessibility bus (enable desktop accessibility bridge and install gir1.2-atspi-2.0; X11-only apps such as Tk/Electron need accessibility enabled)")


def _atspi_text(node):
    try:
        if node.get_text_iface() is not None:
            s = node.get_text(0, -1)
            if s is not None:
                return str(s)
    except Exception:
        pass
    try:
        if node.get_value_iface() is not None:
            v = float(node.get_current_value())
            return str(int(v)) if v.is_integer() else ("%.4g" % v)
    except Exception:
        pass
    return ""


def _atspi_actions(node):
    out = []
    try:
        n = int(node.get_n_actions())
    except Exception:
        return out
    for i in range(min(n, 8)):
        try:
            out.append(str(node.get_action_name(i) or ""))
        except Exception:
            pass
    return out


def _clean(s, max_len=160):
    s = " ".join(str(s or "").replace("\r", " ").replace("\n", " ").split())
    return s[:max_len] + ("…" if len(s) > max_len else "")


def _atspi_state(node, state):
    try:
        return bool(node.get_state_set().contains(state))
    except Exception:
        return False


def _describe_atspi(node, idx, depth):
    typ = _clean(_atspi_role(node), 80) or "unknown"
    name = _clean(_atspi_name(node), 160).replace('"', "'")
    b = ("  " * depth) + ('- [e%d] %s "' % (idx, typ)) + name + '"'
    try:
        desc = _clean(node.get_description(), 100)
        if desc and desc != name:
            b += " desc=" + json.dumps(desc, ensure_ascii=False)
    except Exception:
        pass
    val = _clean(_atspi_text(node), 160)
    if val:
        b += " value=" + json.dumps(val, ensure_ascii=False)
    actions = _atspi_actions(node)
    if actions:
        b += " actions=[" + ",".join(_clean(a, 24).replace("]", "") for a in actions) + "]"
    if not _atspi_state(node, Atspi.StateType.ENABLED):
        b += " [disabled]"
    if not _atspi_state(node, Atspi.StateType.SHOWING):
        b += " [offscreen]"
    if _atspi_state(node, Atspi.StateType.CHECKED):
        b += " [checked]"
    if _atspi_state(node, Atspi.StateType.SELECTED):
        b += " [selected]"
    if _atspi_state(node, Atspi.StateType.EXPANDED):
        b += " [expanded]"
    return b


def _walk_atspi(node, depth, nodes, lines, max_depth, max_elements):
    if len(nodes) >= max_elements:
        return
    nodes.append(node)
    idx = len(nodes)
    try:
        lines.append(_describe_atspi(node, idx, depth))
    except Exception as e:
        lines.append("  " * depth + "- [e%d] [unreadable: %s]" % (idx, _clean(str(e), 80)))
    if depth >= max_depth:
        return
    try:
        n = int(node.get_child_count())
    except Exception:
        return
    for i in range(n):
        if len(nodes) >= max_elements:
            break
        try:
            child = node.get_child_at_index(i)
        except Exception:
            lines.append("  " * (depth + 1) + "[One child could not be read.]")
            continue
        if child is None:
            lines.append("  " * (depth + 1) + "[One child could not be read.]")
            continue
        _walk_atspi(child, depth + 1, nodes, lines, max_depth, max_elements)


def get_accessibility_tree(req):
    _atspi_ready()
    win = X.hwnd(req)
    max_elements = max(1, min(5000, int(req.get("maxElements") or 2000)))
    max_depth = max(1, min(50, int(req.get("maxDepth") or 25)))
    root = _find_atspi_window(win)
    nodes = []
    lines = []
    _walk_atspi(root, 0, nodes, lines, max_depth, max_elements)
    global SNAPSHOT_SEQ
    SNAPSHOT_SEQ += 1
    snap_id = "snap-%d-%s" % (SNAPSHOT_SEQ, uuid.uuid4().hex[:8])
    SNAPSHOTS[snap_id] = {"win": str(win), "nodes": nodes}
    while len(SNAPSHOTS) > 12:
        SNAPSHOTS.popitem(last=False)
    return {
        "snapshotId": snap_id, "tree": "\n".join(lines), "elementCount": len(nodes),
        "truncated": len(nodes) >= max_elements,
    }


def _element(req):
    sid = str(req.get("snapshotId", ""))
    snap = SNAPSHOTS.get(sid)
    if not snap:
        fail("STALE_SNAPSHOT", "The accessibility snapshot is no longer valid; read a new tree")
    if snap["win"] != str(req.get("windowId", "")):
        fail("STALE_SNAPSHOT", "This snapshot belongs to another window")
    eid = str(req.get("elementId", ""))
    if not eid.startswith("e"):
        fail("STALE_SNAPSHOT", "Unknown element id: " + eid)
    try:
        idx = int(eid[1:]) - 1
    except Exception:
        fail("STALE_SNAPSHOT", "Unknown element id: " + eid)
    if idx < 0 or idx >= len(snap["nodes"]):
        fail("STALE_SNAPSHOT", "Unknown element id: " + eid)
    return snap["nodes"][idx]


def invoke(req):
    _atspi_ready()
    node = _element(req)
    names = _atspi_actions(node)
    if not names:
        return {"dispatched": False, "reason": "NO_DEFAULT_ACTION", "message": "This accessibility element exposes no action; use a screenshot and coordinate click, pressKey or typeText instead."}
    preferred = ("press", "activate", "click", "toggle", "checked", "check", "select")
    idx = 0
    lower = [n.lower() for n in names]
    for want in preferred:
        if want in lower:
            idx = lower.index(want)
            break
    try:
        ok = node.do_action(idx)
    except Exception as e:
        fail("ACTION_FAILED", str(e))
    if ok is False:
        fail("ACTION_FAILED", "AT-SPI action returned false")
    return {"dispatched": True, "action": names[idx] if idx < len(names) else "invoke"}


def set_value(req):
    _atspi_ready()
    node = _element(req)
    value = str(req.get("value", ""))
    try:
        if node.get_editable_text_iface() is not None:
            node.set_text_contents(value)
            return {"dispatched": True, "via": "editable-text"}
    except Exception:
        pass
    try:
        if node.get_value_iface() is not None:
            node.set_current_value(float(value))
            return {"dispatched": True, "via": "value"}
    except Exception:
        pass
    return {"dispatched": False, "reason": "VALUE_NOT_SUPPORTED", "message": "This accessibility element does not expose EditableText or a numeric Value interface; use coordinate click, pressKey and typeText instead."}


def click_element(req):
    _atspi_ready()
    node = _element(req)
    if str(req.get("button", "left")) != "left" or int(req.get("clickCount", 1)) != 1:
        return {"dispatched": False, "reason": "ACTION_NOT_SUPPORTED", "message": "Non-left/multi-click on an accessibility element needs a screenshot plus coordinate click."}
    names = _atspi_actions(node)
    if not names:
        return {"dispatched": False, "reason": "NO_DEFAULT_ACTION", "message": "This element has no default AT-SPI action; use a screenshot and coordinate click, pressKey or typeText instead."}
    lower = [n.lower() for n in names]
    idx = 0
    for want in ("press", "activate", "click", "toggle", "check", "select"):
        if want in lower:
            idx = lower.index(want)
            break
    try:
        node.do_action(idx)
    except Exception as e:
        fail("ACTION_FAILED", str(e))
    return {"dispatched": True, "action": names[idx], "hoverRoute": "at-spi"}


# ---------------- dispatch ----------------

def capabilities(_req):
    atspi_ok = Atspi is not None
    session_type = str(os.environ.get("XDG_SESSION_TYPE") or "").lower()
    if not session_type:
        session_type = "wayland" if os.environ.get("WAYLAND_DISPLAY") else "x11"
    result = {
        "platform": "linux",
        "methods": METHODS,
        "keyboard": ["system"],
        "appAccessibility": atspi_ok,
        "systemInput": bool(X.input_available),
        "windowInput": False,
        "sessionType": session_type,
        "display": os.environ.get("DISPLAY") or "",
        "atspi": atspi_ok,
    }
    if not atspi_ok:
        result["accessibilityHint"] = "Install python3-gi and gir1.2-atspi-2.0 to read/invoke UI elements"
    if session_type == "wayland":
        result["waylandHint"] = "X11/XWayland windows only; native Wayland windows are not enumerable or controllable without the desktop portal"
    return result


HANDLERS = {
    "capabilities": capabilities,
    "listApps": list_apps,
    "findApps": find_apps,
    "getWindows": get_windows,
    "getAccessibilityTree": get_accessibility_tree,
    "getScreenshot": lambda req: X.screenshot(req),
    "invoke": invoke,
    "setValue": set_value,
    "click": click,
    "clickElement": click_element,
    "drag": drag,
    "scroll": scroll,
    "pressKey": press_key,
    "typeText": type_text,
    "mouseMove": mouse_move,
    "activate": activate,
    "show": show_win,
    "launch": launch_app,
    "getRect": get_rect,
}


def respond(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def main():
    global X
    X = None
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = ""
        try:
            req = json.loads(line)
            req_id = req.get("id", "")
            method = str(req.get("method", ""))
            if method not in HANDLERS:
                fail("UNKNOWN_METHOD", "Unknown helper method: " + method)
            if method == "capabilities":
                # capabilities must work even when there is no DISPLAY; open lazily for the rest.
                try:
                    if X is None:
                        X = X11()
                except Exception as e:
                    respond({"ok": True, "id": req_id, "platform": "linux", "methods": METHODS, "keyboard": ["system"], "appAccessibility": Atspi is not None, "systemInput": False, "windowInput": False, "sessionType": (os.environ.get("XDG_SESSION_TYPE") or "").lower() or ("wayland" if os.environ.get("WAYLAND_DISPLAY") else "x11"), "error": str(e)})
                    continue
            if X is None:
                X = X11()
            result = HANDLERS[method](req)
            out = {"id": req_id}
            if isinstance(result, dict):
                out.update(result)
            out["ok"] = True
            respond(out)
        except CuaFailure as e:
            respond({"id": req_id, "ok": False, "code": e.code, "error": str(e)})
        except Exception as e:
            respond({"id": req_id, "ok": False, "code": "NATIVE_ERROR", "error": "%s: %s" % (type(e).__name__, e)})
    return 0


if __name__ == "__main__":
    sys.exit(main())
