#!/usr/bin/env python3
from __future__ import annotations

import argparse
import base64
import ctypes
import json
import os
import subprocess
import sys
import time
from io import BytesIO
from pathlib import Path
from typing import Any

import mss
from AppKit import NSWorkspace, NSPasteboard, NSPasteboardTypeString, NSURL
from PIL import Image
from Quartz import (
    CGDisplayBounds,
    CGDisplayIsMain,
    CGDisplayModeGetPixelHeight,
    CGDisplayModeGetPixelWidth,
    CGDisplayPixelsHigh,
    CGDisplayPixelsWide,
    CGGetActiveDisplayList,
    CGMainDisplayID,
    CGWindowListCopyWindowInfo,
    CGRectContainsPoint,
    CGRectIntersection,
    CGPointMake,
    CGPreflightScreenCaptureAccess,
    kCGNullWindowID,
    kCGWindowBounds,
    kCGWindowIsOnscreen,
    kCGWindowLayer,
    kCGWindowListExcludeDesktopElements,
    kCGWindowListOptionOnScreenOnly,
    kCGWindowName,
    kCGWindowOwnerName,
)

os.environ.setdefault("PYTHONDONTWRITEBYTECODE", "1")
os.environ.setdefault("PYAUTOGUI_HIDE_SUPPORT_PROMPT", "1")

import pyautogui  # noqa: E402

pyautogui.FAILSAFE = False
pyautogui.PAUSE = 0

KEY_MAP = {
    "a": "a",
    "b": "b",
    "c": "c",
    "d": "d",
    "e": "e",
    "f": "f",
    "g": "g",
    "h": "h",
    "i": "i",
    "j": "j",
    "k": "k",
    "l": "l",
    "m": "m",
    "n": "n",
    "o": "o",
    "p": "p",
    "q": "q",
    "r": "r",
    "s": "s",
    "t": "t",
    "u": "u",
    "v": "v",
    "w": "w",
    "x": "x",
    "y": "y",
    "z": "z",
    "0": "0",
    "1": "1",
    "2": "2",
    "3": "3",
    "4": "4",
    "5": "5",
    "6": "6",
    "7": "7",
    "8": "8",
    "9": "9",
    "cmd": "command",
    "command": "command",
    "meta": "command",
    "super": "command",
    "ctrl": "ctrl",
    "control": "ctrl",
    "shift": "shift",
    "alt": "option",
    "option": "option",
    "opt": "option",
    "fn": "fn",
    "escape": "esc",
    "esc": "esc",
    "enter": "enter",
    "return": "enter",
    "tab": "tab",
    "space": "space",
    "backspace": "backspace",
    "delete": "delete",
    "forwarddelete": "delete",
    "up": "up",
    "down": "down",
    "left": "left",
    "right": "right",
    "home": "home",
    "end": "end",
    "pageup": "pageup",
    "pagedown": "pagedown",
    "capslock": "capslock",
    "f1": "f1",
    "f2": "f2",
    "f3": "f3",
    "f4": "f4",
    "f5": "f5",
    "f6": "f6",
    "f7": "f7",
    "f8": "f8",
    "f9": "f9",
    "f10": "f10",
    "f11": "f11",
    "f12": "f12",
    "-": "minus",
    "=": "equals",
    "[": "[",
    "]": "]",
    "\\": "\\",
    ";": ";",
    "'": "'",
    ",": ",",
    ".": ".",
    "/": "/",
    "`": "`",
}


def normalize_key(name: str) -> str:
    key = name.strip().lower()
    if key not in KEY_MAP:
        raise ValueError(f"Unsupported key: {name}")
    return KEY_MAP[key]


# Host-owned input ledger. No model argument can select this path or owner.
_legacy_state_path = os.environ.get("CC_HAHA_LEGACY_INPUT_STATE")
_legacy_owner = os.environ.get("CC_HAHA_LEGACY_INPUT_OWNER", "")
_legacy_cancel_file = os.environ.get("CC_HAHA_LEGACY_CANCEL_FILE")
_legacy_state = {"version": 1, "owner": _legacy_owner, "keys": [], "buttons": []}
_legacy_release_confirmed = True
_legacy_ignore_cancel = False


class LegacyCancelled(RuntimeError):
    pass


def check_cancelled() -> None:
    if not _legacy_ignore_cancel and any(value and Path(value).exists() for value in
            (_legacy_cancel_file, os.environ.get("CC_HAHA_LEGACY_TURN_CANCEL_FILE"))):
        raise LegacyCancelled("Computer Use request cancelled")


def cooperative_sleep(seconds: float) -> None:
    deadline = time.monotonic() + max(0.0, seconds)
    while True:
        check_cancelled()
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return
        time.sleep(min(0.01, remaining))


def load_owned_input() -> None:
    global _legacy_state, _legacy_release_confirmed
    if not _legacy_state_path:
        return
    try:
        value = json.loads(Path(_legacy_state_path).read_text(encoding="utf-8"))
    except Exception:
        _legacy_release_confirmed = False
        raise
    if (not isinstance(value, dict) or value.get("version") != 1 or value.get("owner") != _legacy_owner
            or not isinstance(value.get("keys"), list) or not isinstance(value.get("buttons"), list)
            or any(not isinstance(x, str) for x in value["keys"] + value["buttons"])
            or len(value["keys"]) > 64 or any(x not in {"left", "middle", "right"} for x in value["buttons"])
            or not isinstance(value.get("opaqueInputPending", False), bool)):
        _legacy_release_confirmed = False
        raise RuntimeError("Invalid host-owned input ledger")
    _legacy_state = value


def save_owned_input() -> None:
    global _legacy_release_confirmed
    if not _legacy_state_path:
        return
    target = Path(_legacy_state_path)
    temporary = target.with_name(target.name + "." + str(os.getpid()) + ".tmp")
    try:
        with temporary.open("x", encoding="utf-8") as stream:
            json.dump(_legacy_state, stream)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, target)
    except Exception:
        _legacy_release_confirmed = False
        raise
    finally:
        try:
            temporary.unlink(missing_ok=True)
        except OSError:
            pass


def key_is_down(key: str) -> bool:
    mapping = getattr(getattr(pyautogui, "platformModule", None), "keyboardMapping", {})
    code = mapping.get(key)
    if not isinstance(code, int) or code < 0:
        raise RuntimeError("Cannot establish input ownership for key: " + key)
    if sys.platform == "win32":
        import ctypes
        return bool(ctypes.windll.user32.GetAsyncKeyState(code & 0xff) & 0x8000)
    if sys.platform == "darwin":
        import Quartz
        return bool(Quartz.CGEventSourceKeyState(Quartz.kCGEventSourceStateCombinedSessionState, code))
    raise RuntimeError("Input ownership probe is unavailable on this platform")


def mouse_is_down(button: str) -> bool:
    if sys.platform == "win32":
        import ctypes
        code = {"left": 1, "right": 2, "middle": 4}[button]
        return bool(ctypes.windll.user32.GetAsyncKeyState(code) & 0x8000)
    if sys.platform == "darwin":
        import Quartz
        code = {"left": 0, "right": 1, "middle": 2}[button]
        return bool(Quartz.CGEventSourceButtonState(Quartz.kCGEventSourceStateCombinedSessionState, code))
    raise RuntimeError("Input ownership probe is unavailable on this platform")


def owned_key_down(key: str) -> None:
    check_cancelled()
    if key in _legacy_state["keys"]:
        raise RuntimeError("The request already owns key: " + key)
    if key_is_down(key):
        raise RuntimeError("Key is already pressed outside this request: " + key)
    _legacy_state["keys"].append(key)
    save_owned_input()  # Ownership is recorded before an OS input can be sent.
    pyautogui.keyDown(key)


def owned_key_up(key: str) -> None:
    if key not in _legacy_state["keys"]:
        return
    pyautogui.keyUp(key)
    _legacy_state["keys"].remove(key)
    save_owned_input()


def owned_mouse_down(button: str = "left") -> None:
    check_cancelled()
    if button in _legacy_state["buttons"]:
        return  # Repeated down is idempotent for this host-owned turn.
    if mouse_is_down(button):
        raise RuntimeError("Mouse button is already pressed outside this request: " + button)
    _legacy_state["buttons"].append(button)
    save_owned_input()
    pyautogui.mouseDown(button=button)


def owned_mouse_up(button: str = "left") -> None:
    if button not in _legacy_state["buttons"]:
        return
    pyautogui.mouseUp(button=button)
    _legacy_state["buttons"].remove(button)
    save_owned_input()


def release_owned_input() -> None:
    global _legacy_release_confirmed
    failures = []
    for key in list(reversed(_legacy_state["keys"])):
        try:
            owned_key_up(key)
        except Exception as error:
            failures.append(str(error))
    for button in list(reversed(_legacy_state["buttons"])):
        try:
            owned_mouse_up(button)
        except Exception as error:
            failures.append(str(error))
    try:
        restore_temporary_clipboard()
    except Exception as error:
        failures.append(str(error))
    if _legacy_state.get("opaqueInputPending", False):
        failures.append("A library-level input call has no confirmed completion; do not guess its released state")
    if failures:
        _legacy_release_confirmed = False
        raise RuntimeError("Owned input release is unconfirmed: " + "; ".join(failures))


def opaque_input(operation: Any) -> Any:
    global _legacy_release_confirmed
    check_cancelled()
    _legacy_state["opaqueInputPending"] = True
    save_owned_input()
    try:
        result = operation()
    except Exception:
        _legacy_release_confirmed = False
        raise
    _legacy_state["opaqueInputPending"] = False
    save_owned_input()
    return result


def input_receipt() -> dict[str, Any] | None:
    if not _legacy_state_path:
        return None
    return {"owner": _legacy_owner, "releaseConfirmed": _legacy_release_confirmed and not _legacy_state.get("opaqueInputPending", False),
            "keys": list(_legacy_state["keys"]), "buttons": list(_legacy_state["buttons"]),
            "clipboardPending": bool(_legacy_state.get("clipboard"))}


def open_windows_handle(filename: str, access: int, share: int) -> int | None:
    import ctypes
    from ctypes import wintypes
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    kernel.CreateFileW.restype = wintypes.HANDLE
    handle = kernel.CreateFileW(filename, access, share, None, 3, 0x80, None)
    if handle == wintypes.HANDLE(-1).value:
        if ctypes.get_last_error() in (32, 33):
            return None
        raise OSError(ctypes.get_last_error(), "Cannot acquire owned input lock")
    return handle


def close_windows_handle(handle: int) -> None:
    import ctypes
    from ctypes import wintypes
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel.CloseHandle(handle)


def try_input_gate() -> Any:
    filename = os.environ.get("CC_HAHA_LEGACY_EXECUTION_GATE")
    if not filename:
        return ("none", None)
    if sys.platform == "win32":
        handle = open_windows_handle(filename, 0x80000000 | 0x40000000, 0)
        return None if handle is None else ("windows", handle)
    import fcntl
    descriptor = os.open(filename, os.O_RDWR | getattr(os, "O_CLOEXEC", 0))
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(descriptor)
        return None
    return ("posix", descriptor)


def acquire_input_gate() -> Any:
    while True:
        check_cancelled()
        gate = try_input_gate()
        if gate is not None:
            return gate
        time.sleep(0.01)


def close_input_gate(gate: Any) -> None:
    if gate is None or gate[0] == "none":
        return
    if gate[0] == "windows":
        close_windows_handle(gate[1])
    else:
        os.close(gate[1])


def acquire_legacy_host_lock() -> int | None:
    if sys.platform != "win32":
        return None
    filename = os.environ.get("CC_HAHA_LEGACY_LOCK_PATH")
    owner = os.environ.get("CC_HAHA_LEGACY_LOCK_OWNER")
    host = os.environ.get("CC_HAHA_LEGACY_HOST_PID")
    if not filename or not owner or not host:
        raise RuntimeError("Windows input owner requires the host-issued shared lock identity")
    handle = open_windows_handle(filename, 0x80000000, 1)  # FILE_SHARE_READ only: old hosts cannot delete or write.
    if handle is None:
        raise RuntimeError("Computer Use shared lock is held by another owner")
    try:
        import ctypes
        from ctypes import wintypes
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.ReadFile.argtypes = [wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), wintypes.LPVOID]
        buffer = ctypes.create_string_buffer(16384)
        length = wintypes.DWORD()
        if not kernel.ReadFile(handle, buffer, len(buffer), ctypes.byref(length), None):
            raise RuntimeError("Cannot read the owned Computer Use lock")
        value = json.loads(buffer.raw[:length.value].decode("utf-8"))
        if value.get("sessionId") != owner or value.get("pid") != int(host):
            raise RuntimeError("Computer Use lock identity changed before the input owner became ready")
        return handle
    except Exception:
        close_windows_handle(handle)
        raise


def cleanup_owner_main() -> int:
    global _legacy_ignore_cancel, _legacy_release_confirmed
    if not _legacy_state_path or not _legacy_owner or not os.environ.get("CC_HAHA_LEGACY_EXECUTION_GATE"):
        raise RuntimeError("Cleanup owner requires a host-owned input ledger and execution gate")
    shared_lock = acquire_legacy_host_lock()
    gate = None
    try:
        json_output({"ok": True, "event": "ready", "owner": _legacy_owner})
        # Only the host keeps this anonymous pipe's write end. EOF is a kernel lifetime signal.
        for line in sys.stdin:
            if line.strip() == "close":
                break
        try:
            turn_cancel = os.environ.get("CC_HAHA_LEGACY_TURN_CANCEL_FILE")
            if not turn_cancel:
                raise RuntimeError("Cleanup owner has no turn cancellation marker")
            Path(turn_cancel).write_text("cancelled", encoding="utf-8")
            _legacy_ignore_cancel = True
            gate = acquire_input_gate()  # Late helpers see cancellation after acquiring this same gate.
            load_owned_input()
            release_owned_input()
        except Exception as error:
            _legacy_release_confirmed = False
            try:
                error_output(str(error), code="input_release_unconfirmed")
            except OSError:
                pass  # Host EOF may also close stdout; keep ownership regardless.
            # Keep the shared lock and gate while exact release remains unknown.
            while True:
                time.sleep(1)
        json_output({"ok": True, "event": "released", "owner": _legacy_owner, "result": True})
        return 0
    finally:
        close_input_gate(gate)
        if shared_lock is not None:
            close_windows_handle(shared_lock)


def json_output(payload: dict[str, Any]) -> None:
    if payload.get("ok"):
        check_cancelled()
    receipt = input_receipt()
    if receipt is not None:
        payload["legacyInput"] = receipt
    sys.stdout.write(json.dumps(payload, ensure_ascii=False))
    sys.stdout.write("\n")
    sys.stdout.flush()


def error_output(message: str, code: str = "runtime_error") -> None:
    json_output({"ok": False, "error": {"code": code, "message": message}})


def bool_env(name: str, default: bool = False) -> bool:
    value = os.environ.get(name)
    if value is None:
        return default
    return value not in {"0", "false", "False", ""}


def run_osascript(script: str) -> str:
    check_cancelled()
    child = subprocess.Popen(["osascript", "-e", script], text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    while True:
        try:
            stdout, stderr = child.communicate(timeout=0.05)
            break
        except subprocess.TimeoutExpired:
            try:
                check_cancelled()
            except LegacyCancelled:
                try:
                    child.terminate()
                except ProcessLookupError:
                    pass
                try:
                    child.communicate(timeout=1.0)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.communicate(timeout=1.0)
                raise
    if child.returncode != 0:
        raise RuntimeError(stderr.strip() or stdout.strip() or "osascript failed")
    return stdout.strip()


def applescript_modifier(name: str) -> str:
    if name == "command":
        return "command down"
    if name == "option":
        return "option down"
    if name == "shift":
        return "shift down"
    if name == "ctrl":
        return "control down"
    if name == "fn":
        return "fn down"
    raise ValueError(f"Unsupported AppleScript modifier: {name}")


def send_keystroke_via_osascript(character: str, modifiers: list[str] | None = None) -> None:
    escaped = character.replace("\\", "\\\\").replace('"', '\\"')
    if modifiers:
        modifier_expr = ", ".join(applescript_modifier(m) for m in modifiers)
        script = (
            'tell application "System Events" to keystroke '
            f'"{escaped}" using {{{modifier_expr}}}'
        )
    else:
        script = f'tell application "System Events" to keystroke "{escaped}"'
    opaque_input(lambda: run_osascript(script))


def get_displays() -> list[dict[str, Any]]:
    max_displays = 32
    err, active, count = CGGetActiveDisplayList(max_displays, None, None)
    if err != 0:
        raise RuntimeError(f"CGGetActiveDisplayList failed: {err}")
    displays: list[dict[str, Any]] = []
    main_id = CGMainDisplayID()
    for idx, display_id in enumerate(active[:count]):
        bounds = CGDisplayBounds(display_id)
        mode = None
        try:
            from Quartz import CGDisplayCopyDisplayMode
            mode = CGDisplayCopyDisplayMode(display_id)
        except Exception:
            mode = None
        physical_width = int(CGDisplayPixelsWide(display_id))
        physical_height = int(CGDisplayPixelsHigh(display_id))
        logical_width = int(bounds.size.width)
        logical_height = int(bounds.size.height)
        if mode is not None:
            mode_w = int(CGDisplayModeGetPixelWidth(mode))
            mode_h = int(CGDisplayModeGetPixelHeight(mode))
            physical_width = mode_w or physical_width
            physical_height = mode_h or physical_height
        scale_factor = physical_width / logical_width if logical_width else 1
        name = f"Display {idx + 1}"
        displays.append(
            {
                "id": int(display_id),
                "displayId": int(display_id),
                "width": logical_width,
                "height": logical_height,
                "scaleFactor": scale_factor,
                "originX": int(bounds.origin.x),
                "originY": int(bounds.origin.y),
                "isPrimary": bool(display_id == main_id or CGDisplayIsMain(display_id)),
                "name": name,
                "label": name,
            }
        )
    return displays


def choose_display(display_id: int | None) -> dict[str, Any]:
    displays = get_displays()
    if not displays:
        raise RuntimeError("No active displays found")
    if display_id is None:
        for display in displays:
            if display["isPrimary"]:
                return display
        return displays[0]
    for display in displays:
        if display["displayId"] == display_id or display["id"] == display_id:
            return display
    raise RuntimeError(f"Unknown display: {display_id}")


def ensure_screen_recording_permission() -> None:
    """No-op: CGPreflightScreenCaptureAccess is unreliable for child processes
    (returns False even when the parent app has TCC permission), and any actual
    capture attempt triggers a macOS popup on newer versions. Let the actual
    capture call handle errors instead."""
    pass


def capture_display(display_id: int | None, resize: tuple[int, int] | None = None) -> dict[str, Any]:
    ensure_screen_recording_permission()
    display = choose_display(display_id)
    monitor = {
        "left": display["originX"],
        "top": display["originY"],
        "width": display["width"],
        "height": display["height"],
    }
    with mss.mss() as sct:
        raw = sct.grab(monitor)
        image = Image.frombytes("RGB", raw.size, raw.rgb)
    if resize:
        image = image.resize(resize, Image.Resampling.LANCZOS)
    buffer = BytesIO()
    image.save(buffer, format="JPEG", quality=75, optimize=True)
    base64_data = base64.b64encode(buffer.getvalue()).decode("ascii")
    return {
        "base64": base64_data,
        "width": image.width,
        "height": image.height,
        "displayWidth": display["width"],
        "displayHeight": display["height"],
        "displayId": display["displayId"],
        "originX": display["originX"],
        "originY": display["originY"],
        "display": display,
    }


def capture_region(region: dict[str, int], resize: tuple[int, int] | None = None) -> dict[str, Any]:
    ensure_screen_recording_permission()
    with mss.mss() as sct:
        raw = sct.grab(region)
        image = Image.frombytes("RGB", raw.size, raw.rgb)
    if resize:
        image = image.resize(resize, Image.Resampling.LANCZOS)
    buffer = BytesIO()
    image.save(buffer, format="JPEG", quality=75, optimize=True)
    base64_data = base64.b64encode(buffer.getvalue()).decode("ascii")
    return {"base64": base64_data, "width": image.width, "height": image.height}


def list_windows() -> list[dict[str, Any]]:
    windows = CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID,
    )
    out: list[dict[str, Any]] = []
    for window in windows or []:
        if int(window.get(kCGWindowLayer, 0)) != 0:
            continue
        if not bool(window.get(kCGWindowIsOnscreen, True)):
            continue
        bounds = window.get(kCGWindowBounds) or {}
        width = int(bounds.get("Width", 0))
        height = int(bounds.get("Height", 0))
        if width <= 1 or height <= 1:
            continue
        out.append(
            {
                "ownerName": window.get(kCGWindowOwnerName, "") or "",
                "title": window.get(kCGWindowName, "") or "",
                "bounds": {
                    "x": int(bounds.get("X", 0)),
                    "y": int(bounds.get("Y", 0)),
                    "width": width,
                    "height": height,
                },
            }
        )
    return out


def bundle_id_to_app(bundle_id: str):
    return NSWorkspace.sharedWorkspace().URLForApplicationWithBundleIdentifier_(bundle_id)


def installed_apps() -> list[dict[str, Any]]:
    search_roots = [
        Path("/Applications"),
        Path.home() / "Applications",
        Path("/System/Applications"),
        Path("/System/Applications/Utilities"),
    ]
    results: dict[str, dict[str, Any]] = {}
    workspace = NSWorkspace.sharedWorkspace()
    for root in search_roots:
        if not root.exists():
            continue
        for app in root.rglob("*.app"):
            try:
                bundle = workspace.bundleIdentifierForURL_(NSURL.fileURLWithPath_(str(app)))
            except Exception:
                bundle = None
            if not bundle:
                try:
                    url = workspace.URLForApplicationWithBundleIdentifier_(str(app))
                    bundle = workspace.bundleIdentifierForURL_(url) if url else None
                except Exception:
                    bundle = None
            info_plist = app / "Contents/Info.plist"
            display_name = app.stem
            if info_plist.exists():
                try:
                    import plistlib
                    with info_plist.open("rb") as f:
                        plist = plistlib.load(f)
                    bundle = bundle or plist.get("CFBundleIdentifier")
                    display_name = plist.get("CFBundleDisplayName") or plist.get("CFBundleName") or display_name
                except Exception:
                    pass
            if not bundle or bundle in results:
                continue
            results[bundle] = {
                "bundleId": str(bundle),
                "displayName": str(display_name),
                "path": str(app),
            }
    return sorted(results.values(), key=lambda item: item["displayName"].lower())


def running_apps() -> list[dict[str, Any]]:
    apps = []
    seen = set()
    for app in NSWorkspace.sharedWorkspace().runningApplications() or []:
        bundle_id = app.bundleIdentifier()
        if not bundle_id or bundle_id in seen:
            continue
        seen.add(bundle_id)
        name = app.localizedName() or bundle_id
        apps.append({"bundleId": str(bundle_id), "displayName": str(name)})
    return sorted(apps, key=lambda item: item["displayName"].lower())


def app_display_name(bundle_id: str) -> str | None:
    for app in NSWorkspace.sharedWorkspace().runningApplications() or []:
        if app.bundleIdentifier() == bundle_id:
            return str(app.localizedName() or bundle_id)
    for app in installed_apps():
        if app["bundleId"] == bundle_id:
            return str(app["displayName"])
    return None


def frontmost_app() -> dict[str, str] | None:
    app = NSWorkspace.sharedWorkspace().frontmostApplication()
    if not app:
        return None
    bundle_id = app.bundleIdentifier()
    if not bundle_id:
        return None
    return {
        "bundleId": str(bundle_id),
        "displayName": str(app.localizedName() or bundle_id),
    }


def app_under_point(x: int, y: int) -> dict[str, str] | None:
    point = CGPointMake(x, y)
    running_by_name = {
        str(app.localizedName() or app.bundleIdentifier()): str(app.bundleIdentifier())
        for app in NSWorkspace.sharedWorkspace().runningApplications() or []
        if app.bundleIdentifier()
    }
    for window in list_windows():
        bounds = window["bounds"]
        rect = ((bounds["x"], bounds["y"]), (bounds["width"], bounds["height"]))
        if CGRectContainsPoint(rect, point):
            owner = window["ownerName"]
            bundle = running_by_name.get(owner)
            if bundle:
                return {"bundleId": bundle, "displayName": str(owner)}
    return frontmost_app()


def find_window_displays(bundle_ids: list[str]) -> list[dict[str, Any]]:
    if not bundle_ids:
        return []
    displays = get_displays()
    names_by_bundle = {
        bundle_id: app_display_name(bundle_id) or bundle_id for bundle_id in bundle_ids
    }
    windows = list_windows()
    result = []
    for bundle_id in bundle_ids:
        target_name = names_by_bundle.get(bundle_id)
        display_ids: set[int] = set()
        for window in windows:
            owner = window["ownerName"]
            if not owner:
                continue
            if target_name and owner != target_name:
                continue
            if not target_name and owner != bundle_id:
                continue
            wx = window["bounds"]["x"]
            wy = window["bounds"]["y"]
            ww = window["bounds"]["width"]
            wh = window["bounds"]["height"]
            window_rect = ((wx, wy), (ww, wh))
            for display in displays:
                display_rect = ((display["originX"], display["originY"]), (display["width"], display["height"]))
                intersection = CGRectIntersection(window_rect, display_rect)
                if intersection.size.width > 0 and intersection.size.height > 0:
                    display_ids.add(int(display["displayId"]))
        result.append({"bundleId": bundle_id, "displayIds": sorted(display_ids)})
    return result


def open_app(bundle_id: str) -> None:
    url = bundle_id_to_app(bundle_id)
    if not url:
        raise RuntimeError(f"App not found for bundle identifier: {bundle_id}")
    ok, err = NSWorkspace.sharedWorkspace().launchApplicationAtURL_options_configuration_error_(url, 0, {}, None)
    if not ok:
        raise RuntimeError(str(err) if err else f"Failed to open app {bundle_id}")


def with_clipboard_access(operation: Any) -> Any:
    return operation()


def clipboard_sequence() -> int:
    return int(NSPasteboard.generalPasteboard().changeCount())


def snapshot_clipboard_formats() -> list[list[dict[str, str]]]:
    pb = NSPasteboard.generalPasteboard()
    sequence = int(pb.changeCount())
    snapshots = []
    total = 0
    for item in pb.pasteboardItems() or []:
        formats = []
        for kind in item.types() or []:
            data = item.dataForType_(kind)
            if data is None:
                raise RuntimeError("Clipboard contains an unavailable format; temporary paste was not started")
            raw = bytes(data)
            total += len(raw)
            if total > 16 * 1024 * 1024 or sum(len(x) for x in snapshots) + len(formats) >= 128:
                raise RuntimeError("Clipboard snapshot exceeds the bounded temporary-paste limit")
            formats.append({"format": str(kind), "data": base64.b64encode(raw).decode("ascii")})
        snapshots.append(formats)
    if int(pb.changeCount()) != sequence:
        raise RuntimeError("Clipboard changed during snapshot; temporary paste was not started")
    return snapshots


def replace_clipboard_formats(value: Any) -> None:
    from AppKit import NSPasteboardItem
    from Foundation import NSData
    pb = NSPasteboard.generalPasteboard()
    if isinstance(value, str):
        pb.clearContents()
        if not pb.setString_forType_(value, NSPasteboardTypeString):
            raise RuntimeError("Temporary clipboard write failed")
    else:
        items = []
        for formats in value:
            item = NSPasteboardItem.alloc().init()
            for entry in formats:
                raw = base64.b64decode(entry["data"])
                if not item.setData_forType_(NSData.dataWithBytes_length_(raw, len(raw)), entry["format"]):
                    raise RuntimeError("Clipboard snapshot format could not be prepared")
            items.append(item)
        pb.clearContents()
        if items and not pb.writeObjects_(items):
            raise RuntimeError("Clipboard snapshot restoration failed")


def begin_temporary_clipboard(text: str) -> None:
    check_cancelled()
    if not _legacy_state_path or _legacy_state.get("clipboard"):
        raise RuntimeError("Temporary clipboard requires an unused host-owned turn")
    def begin() -> None:
        snapshot = snapshot_clipboard_formats()
        _legacy_state["clipboard"] = {"snapshot": snapshot, "sequence": None}
        save_owned_input()  # Persist ownership before changing any clipboard contents.
        replace_clipboard_formats(text)
        _legacy_state["clipboard"]["sequence"] = clipboard_sequence()
        save_owned_input()
    with_clipboard_access(begin)


def restore_temporary_clipboard() -> None:
    saved = _legacy_state.get("clipboard")
    if not saved:
        return
    def restore() -> None:
        sequence = saved.get("sequence")
        if sequence is None:
            raise RuntimeError("Temporary clipboard write completion is unconfirmed")
        if clipboard_sequence() == sequence:
            replace_clipboard_formats(saved["snapshot"])
        # A newer sequence belongs to an external writer and must remain untouched.
        _legacy_state.pop("clipboard", None)
        save_owned_input()
    with_clipboard_access(restore)


def read_clipboard() -> str:
    pb = NSPasteboard.generalPasteboard()
    value = pb.stringForType_(NSPasteboardTypeString)
    return "" if value is None else str(value)


def write_clipboard(text: str) -> None:
    pb = NSPasteboard.generalPasteboard()
    pb.clearContents()
    pb.setString_forType_(text, NSPasteboardTypeString)


def paste_clipboard() -> None:
    send_keystroke_via_osascript("v", ["command"])


def detect_screen_recording_permission() -> bool | None:
    """Best-effort passive screen-recording probe with no system prompt.

    `CGPreflightScreenCaptureAccess()` is fast and explicit when it returns
    True, but on child processes launched by a TCC-authorized app bundle it can
    still return False. As a fallback, inspect the visible window list: Apple
    only exposes other apps' window titles when Screen Recording access is
    granted. If we can see at least one title, treat the permission as granted.
    If we can inspect visible windows but every title is blank, treat it as not
    granted. If window enumeration itself is unavailable, return None.
    """

    try:
        if CGPreflightScreenCaptureAccess():
            return True
    except Exception:
        pass

    try:
        windows = CGWindowListCopyWindowInfo(
            kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
            kCGNullWindowID,
        )
    except Exception:
        return None

    eligible_windows = 0
    for window in windows or []:
        if int(window.get(kCGWindowLayer, 0)) != 0:
            continue
        if not bool(window.get(kCGWindowIsOnscreen, True)):
            continue

        bounds = window.get(kCGWindowBounds) or {}
        width = int(bounds.get("Width", 0))
        height = int(bounds.get("Height", 0))
        if width <= 1 or height <= 1:
            continue

        eligible_windows += 1
        if (window.get(kCGWindowName, "") or "").strip():
            return True

    if eligible_windows > 0:
        return False
    return None


def detect_accessibility_permission() -> bool:
    """
    Use the official macOS Accessibility trust API.

    The previous System Events / AppleScript probe was too weak: it could
    succeed even when the current helper process was not actually trusted for
    input control, which led the desktop UI to report Accessibility as granted
    while mouse/keyboard control still failed at runtime.
    """
    framework_path = "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices"
    try:
        application_services = ctypes.CDLL(framework_path)
        application_services.AXIsProcessTrusted.restype = ctypes.c_bool
        application_services.AXIsProcessTrusted.argtypes = []
        return bool(application_services.AXIsProcessTrusted())
    except Exception:
        # Fail closed: if the trust API can't be queried, treat accessibility
        # as unavailable instead of reporting a misleading success state.
        return False


def check_permissions() -> dict[str, bool | None]:
    accessibility = detect_accessibility_permission()
    screen_recording = detect_screen_recording_permission()
    return {
        "accessibility": accessibility,
        "screenRecording": screen_recording,
    }


def click(x: int, y: int, button: str, count: int, modifiers: list[str] | None) -> None:
    check_cancelled()
    if button in _legacy_state["buttons"]:
        raise RuntimeError("Release the owned mouse button before clicking it")
    pyautogui.moveTo(x, y)
    try:
        for key in [normalize_key(m) for m in (modifiers or [])]:
            owned_key_down(key)
        for index in range(max(1, count)):
            owned_mouse_down(button)
            owned_mouse_up(button)
            if index + 1 < count:
                cooperative_sleep(0.08)
    finally:
        for key in list(reversed(_legacy_state["keys"])):
            owned_key_up(key)
        owned_mouse_up(button)


def scroll(x: int, y: int, delta_x: int, delta_y: int) -> None:
    check_cancelled()
    pyautogui.moveTo(x, y)
    if delta_y:
        check_cancelled()
        pyautogui.scroll(int(delta_y), x=x, y=y)
    if delta_x:
        check_cancelled()
        pyautogui.hscroll(int(delta_x), x=x, y=y)


def key_action(sequence: str, repeat: int = 1) -> None:
    parts = [normalize_key(part) for part in sequence.split("+") if part.strip()]
    for _ in range(max(1, repeat)):
        if parts in (["command", "v"], ["command", "a"], ["command", "c"], ["command", "x"]):
            check_cancelled()
            send_keystroke_via_osascript(parts[1], ["command"])
        else:
            try:
                for key in parts:
                    owned_key_down(key)
                    cooperative_sleep(0.02)
            finally:
                for key in reversed(parts):
                    owned_key_up(key)
        cooperative_sleep(0.01)


def hold_keys(keys: list[str], duration_ms: int) -> None:
    normalized = [normalize_key(k) for k in keys]
    try:
        for key in normalized:
            owned_key_down(key)
        cooperative_sleep(max(duration_ms, 0) / 1000)
    finally:
        for key in reversed(normalized):
            owned_key_up(key)


def type_text(text: str) -> None:
    global _legacy_release_confirmed
    for character in text:
        check_cancelled()
        try:
            opaque_input(lambda: pyautogui.write(character, interval=0))
        except Exception:
            # A library-level partial press cannot be reconstructed from a failed call.
            _legacy_release_confirmed = False
            raise
        cooperative_sleep(0.008)


def drag_to(from_point: dict[str, Any] | None, to_point: dict[str, Any]) -> None:
    check_cancelled()
    if "left" in _legacy_state["buttons"]:
        raise RuntimeError("Release the owned mouse button before starting a new drag")
    if from_point:
        pyautogui.moveTo(int(from_point["x"]), int(from_point["y"]))
    start_x, start_y = pyautogui.position()
    try:
        owned_mouse_down("left")
        for step in range(1, 21):
            check_cancelled()
            pyautogui.moveTo(round(start_x + (int(to_point["x"]) - start_x) * step / 20),
                             round(start_y + (int(to_point["y"]) - start_y) * step / 20))
            cooperative_sleep(0.01)
    finally:
        owned_mouse_up("left")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("command")
    parser.add_argument("--payload", default="{}")
    args = parser.parse_args()
    payload = json.loads(args.payload)

    global _legacy_ignore_cancel, _legacy_release_confirmed
    gate = None
    try:
        command = args.command
        if command == "cleanup_owner":
            return cleanup_owner_main()
        if command in {"release_owned_input", "temporary_clipboard_restore"}:
            _legacy_ignore_cancel = True
        gate = acquire_input_gate()
        load_owned_input()
        if command == "release_owned_input":
            _legacy_ignore_cancel = True
            release_owned_input()
            json_output({"ok": True, "result": True})
            return 0
        if command == "temporary_clipboard_restore":
            restore_temporary_clipboard()
            json_output({"ok": True, "result": True})
            return 0
        check_cancelled()
        if command == "temporary_clipboard_begin":
            begin_temporary_clipboard(str(payload["text"]))
            json_output({"ok": True, "result": True})
            return 0
        if command == "check_permissions":
            perms = check_permissions()
            json_output({"ok": True, "result": perms})
            return 0
        if command == "list_displays":
            json_output({"ok": True, "result": get_displays()})
            return 0
        if command == "get_display_size":
            json_output({"ok": True, "result": choose_display(payload.get("displayId"))})
            return 0
        if command == "screenshot":
            resize = None
            if payload.get("targetWidth") and payload.get("targetHeight"):
                resize = (int(payload["targetWidth"]), int(payload["targetHeight"]))
            result = capture_display(payload.get("displayId"), resize)
            json_output({"ok": True, "result": result})
            return 0
        if command == "resolve_prepare_capture":
            resize = None
            if payload.get("targetWidth") and payload.get("targetHeight"):
                resize = (int(payload["targetWidth"]), int(payload["targetHeight"]))
            result = capture_display(payload.get("preferredDisplayId"), resize)
            result["hidden"] = []
            result["resolvedDisplayId"] = result["displayId"]
            json_output({"ok": True, "result": result})
            return 0
        if command == "zoom":
            resize = None
            if payload.get("targetWidth") and payload.get("targetHeight"):
                resize = (int(payload["targetWidth"]), int(payload["targetHeight"]))
            region = {
                "left": int(payload["x"]),
                "top": int(payload["y"]),
                "width": int(payload["width"]),
                "height": int(payload["height"]),
            }
            json_output({"ok": True, "result": capture_region(region, resize)})
            return 0
        if command == "prepare_for_action":
            json_output({"ok": True, "result": []})
            return 0
        if command == "preview_hide_set":
            json_output({"ok": True, "result": []})
            return 0
        if command == "find_window_displays":
            json_output({"ok": True, "result": find_window_displays(list(payload.get("bundleIds") or []))})
            return 0
        if command == "key":
            key_action(str(payload["keySequence"]), int(payload.get("repeat") or 1))
            json_output({"ok": True, "result": True})
            return 0
        if command == "hold_key":
            hold_keys(list(payload.get("keyNames") or []), int(payload.get("durationMs") or 0))
            json_output({"ok": True, "result": True})
            return 0
        if command == "type":
            type_text(str(payload.get("text") or ""))
            json_output({"ok": True, "result": True})
            return 0
        if command == "click":
            click(int(payload["x"]), int(payload["y"]), str(payload.get("button") or "left"), int(payload.get("count") or 1), payload.get("modifiers"))
            json_output({"ok": True, "result": True})
            return 0
        if command == "drag":
            drag_to(payload.get("from"), payload["to"])
            json_output({"ok": True, "result": True})
            return 0
        if command == "move_mouse":
            pyautogui.moveTo(int(payload["x"]), int(payload["y"]))
            json_output({"ok": True, "result": True})
            return 0
        if command == "scroll":
            scroll(int(payload["x"]), int(payload["y"]), int(payload.get("deltaX") or 0), int(payload.get("deltaY") or 0))
            json_output({"ok": True, "result": True})
            return 0
        if command == "mouse_down":
            owned_mouse_down("left")
            json_output({"ok": True, "result": True})
            return 0
        if command == "mouse_up":
            owned_mouse_up("left")
            json_output({"ok": True, "result": True})
            return 0
        if command == "cursor_position":
            x, y = pyautogui.position()
            json_output({"ok": True, "result": {"x": int(x), "y": int(y)}})
            return 0
        if command == "frontmost_app":
            json_output({"ok": True, "result": frontmost_app()})
            return 0
        if command == "app_under_point":
            json_output({"ok": True, "result": app_under_point(int(payload["x"]), int(payload["y"]))})
            return 0
        if command == "list_installed_apps":
            json_output({"ok": True, "result": installed_apps()})
            return 0
        if command == "list_running_apps":
            json_output({"ok": True, "result": running_apps()})
            return 0
        if command == "open_app":
            open_app(str(payload["bundleId"]))
            json_output({"ok": True, "result": True})
            return 0
        if command == "read_clipboard":
            json_output({"ok": True, "result": read_clipboard()})
            return 0
        if command == "write_clipboard":
            write_clipboard(str(payload.get("text") or ""))
            json_output({"ok": True, "result": True})
            return 0
        if command == "paste_clipboard":
            paste_clipboard()
            json_output({"ok": True, "result": True})
            return 0
        error_output(f"Unknown command: {command}", code="bad_command")
        return 2
    except Exception as exc:
        try:
            if gate is not None:
                release_owned_input()
            else:
                _legacy_release_confirmed = False
        except Exception as release_error:
            error_output(str(exc) + "; " + str(release_error), code="input_release_unconfirmed")
            return 1
        error_output(str(exc), code="cancelled" if isinstance(exc, LegacyCancelled) else "runtime_error")
        return 1
    finally:
        close_input_gate(gate)


if __name__ == "__main__":
    raise SystemExit(main())
