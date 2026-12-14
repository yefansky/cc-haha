#!/usr/bin/env python3
"""Windows Computer Use helper — same JSON protocol as mac_helper.py.

Uses win32gui / win32api / win32process / psutil / pyperclip / screeninfo
to replicate macOS-specific Quartz/AppKit functionality on Windows.
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import subprocess
import sys
import time
from io import BytesIO
from pathlib import Path
from typing import Any

import mss
from PIL import Image

os.environ.setdefault("PYTHONDONTWRITEBYTECODE", "1")
os.environ.setdefault("PYAUTOGUI_HIDE_SUPPORT_PROMPT", "1")

import pyautogui  # noqa: E402

# The desktop app decodes helper stdout as UTF-8. On Windows, redirected Python
# stdout defaults to the active ANSI code page (for example GBK), which mangles
# localized app names from the registry. Force UTF-8 at process start so JSON
# responses stay stable regardless of the user's system locale.
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="strict")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

pyautogui.FAILSAFE = False
pyautogui.PAUSE = 0

# ---------------------------------------------------------------------------
# Key mapping — Windows uses 'win' instead of 'command'
# ---------------------------------------------------------------------------
KEY_MAP = {
    "a": "a", "b": "b", "c": "c", "d": "d", "e": "e",
    "f": "f", "g": "g", "h": "h", "i": "i", "j": "j",
    "k": "k", "l": "l", "m": "m", "n": "n", "o": "o",
    "p": "p", "q": "q", "r": "r", "s": "s", "t": "t",
    "u": "u", "v": "v", "w": "w", "x": "x", "y": "y",
    "z": "z",
    "0": "0", "1": "1", "2": "2", "3": "3", "4": "4",
    "5": "5", "6": "6", "7": "7", "8": "8", "9": "9",
    # Modifier keys — map macOS names to Windows equivalents
    "cmd": "win",
    "command": "win",
    "meta": "win",
    "super": "win",
    "ctrl": "ctrl",
    "control": "ctrl",
    "shift": "shift",
    "alt": "alt",
    "option": "alt",
    "opt": "alt",
    "fn": "fn",
    # Navigation / editing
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
    # Function keys
    "f1": "f1", "f2": "f2", "f3": "f3", "f4": "f4",
    "f5": "f5", "f6": "f6", "f7": "f7", "f8": "f8",
    "f9": "f9", "f10": "f10", "f11": "f11", "f12": "f12",
    # Symbols
    "-": "-", "=": "=", "[": "[", "]": "]", "\\": "\\",
    ";": ";", "'": "'", ",": ",", ".": ".", "/": "/", "`": "`",
}


def normalize_key(name: str) -> str:
    key = name.strip().lower()
    if key not in KEY_MAP:
        raise ValueError(f"Unsupported key: {name}")
    return KEY_MAP[key]


# ---------------------------------------------------------------------------
# JSON output helpers
# ---------------------------------------------------------------------------

# Host-owned input ledger. No model argument can select this path or owner.
_legacy_state_path = os.environ.get("CC_HAHA_LEGACY_INPUT_STATE")
_legacy_owner = os.environ.get("CC_HAHA_LEGACY_INPUT_OWNER", "")
_legacy_cancel_file = os.environ.get("CC_HAHA_LEGACY_CANCEL_FILE")
_legacy_state = {"version": 1, "owner": _legacy_owner, "keys": [], "buttons": []}
_legacy_release_confirmed = True
_legacy_ignore_cancel = False


class LegacyCancelled(RuntimeError):
    pass


class LegacyTargetChanged(RuntimeError):
    pass


def window_input_identity(hwnd: int) -> dict[str, Any]:
    """Identity of the live process instance owning this root HWND; no titles."""
    import win32gui
    import win32process
    import psutil
    root = win32gui.GetAncestor(hwnd, 2)
    if not root or not win32gui.IsWindow(root):
        raise LegacyTargetChanged("The input target window no longer exists")
    _, pid = win32process.GetWindowThreadProcessId(root)
    process = psutil.Process(pid)
    identity = {"pid": pid, "rootHwnd": str(root),
                "executable": os.path.normcase(os.path.realpath(process.exe())),
                "processCreated": str(process.create_time())}
    if win32process.GetWindowThreadProcessId(root)[1] != pid:
        raise LegacyTargetChanged("The input target window changed ownership")
    return identity


class LegacyInputUnavailable(RuntimeError):
    pass


class LegacyInputNotDelivered(LegacyInputUnavailable):
    """The input API explicitly accepted no events, so no release is pending."""


def cursor_position() -> tuple[int, int]:
    """Use the checked Win32 binding; PyAutoGUI discards GetCursorPos failure."""
    import win32gui
    try:
        x, y = win32gui.GetCursorPos()
        return int(x), int(y)
    except Exception as exc:
        raise LegacyInputUnavailable(
            "Windows cursor could not be read on this input desktop; input effect cannot be confirmed. "
            "Check the automation process desktop/session and integrity level; do not retry input blindly."
        ) from exc


def move_pointer(x: int, y: int) -> None:
    import ctypes
    check_cancelled()
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.SetCursorPos.argtypes = [ctypes.c_int, ctypes.c_int]
    user32.SetCursorPos.restype = ctypes.c_int
    if not user32.SetCursorPos(x, y):
        raise LegacyInputUnavailable(f"Windows SetCursorPos failed (Win32 error {ctypes.get_last_error()}); no click or wheel event was sent.")
    actual = cursor_position()
    if actual != (x, y):
        raise LegacyInputUnavailable(
            f"Windows pointer movement not verified: requested {(x, y)}, observed {actual}. "
            "No click or wheel event followed this movement. Check input desktop access, "
            "cursor clipping, and concurrent user input before another attempt."
        )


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
    try:
        send_mouse_input({"left": 0x0002, "right": 0x0008, "middle": 0x0020}[button])
    except LegacyInputNotDelivered:
        _legacy_state["buttons"].remove(button)
        save_owned_input()
        raise


def owned_mouse_up(button: str = "left") -> None:
    if button not in _legacy_state["buttons"]:
        return
    send_mouse_input({"left": 0x0004, "right": 0x0010, "middle": 0x0040}[button])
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
    except LegacyInputNotDelivered:
        _legacy_state["opaqueInputPending"] = False
        save_owned_input()
        raise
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


# ---------------------------------------------------------------------------
# Display / Monitor helpers (via screeninfo + ctypes)
# ---------------------------------------------------------------------------

def get_displays() -> list[dict[str, Any]]:
    """Enumerate monitors via screeninfo, with DPI scale from ctypes."""
    from screeninfo import get_monitors

    displays: list[dict[str, Any]] = []
    for idx, m in enumerate(get_monitors()):
        scale_factor = _get_monitor_scale(m)
        name = m.name or f"Display {idx + 1}"
        displays.append({
            "id": idx,
            "displayId": idx,
            "width": m.width,
            "height": m.height,
            "scaleFactor": scale_factor,
            "originX": m.x,
            "originY": m.y,
            "isPrimary": m.is_primary if hasattr(m, "is_primary") else (idx == 0),
            "name": name,
            "label": name,
        })
    return displays


def _get_monitor_scale(monitor: Any) -> float:
    """Get the DPI scale factor for a monitor. Returns 1.0 on failure."""
    try:
        import ctypes
        # SetProcessDPIAware so we get real pixel values
        ctypes.windll.user32.SetProcessDPIAware()
        # Get DPI for the primary — simplified; per-monitor DPI is complex
        hdc = ctypes.windll.user32.GetDC(0)
        dpi = ctypes.windll.gdi32.GetDeviceCaps(hdc, 88)  # LOGPIXELSX
        ctypes.windll.user32.ReleaseDC(0, hdc)
        return dpi / 96.0
    except Exception:
        return 1.0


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


# ---------------------------------------------------------------------------
# Screen capture (mss — cross-platform, identical to mac_helper)
# ---------------------------------------------------------------------------

def capture_display(display_id: int | None, resize: tuple[int, int] | None = None) -> dict[str, Any]:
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
    with mss.mss() as sct:
        raw = sct.grab(region)
        image = Image.frombytes("RGB", raw.size, raw.rgb)
    if resize:
        image = image.resize(resize, Image.Resampling.LANCZOS)
    buffer = BytesIO()
    image.save(buffer, format="JPEG", quality=75, optimize=True)
    base64_data = base64.b64encode(buffer.getvalue()).decode("ascii")
    return {"base64": base64_data, "width": image.width, "height": image.height}


# ---------------------------------------------------------------------------
# Window management (win32gui)
# ---------------------------------------------------------------------------

def list_windows() -> list[dict[str, Any]]:
    """List visible on-screen windows with their bounds."""
    import win32gui

    results: list[dict[str, Any]] = []

    def _enum_cb(hwnd: int, _: Any) -> None:
        if not win32gui.IsWindowVisible(hwnd):
            return
        title = win32gui.GetWindowText(hwnd)
        try:
            left, top, right, bottom = win32gui.GetWindowRect(hwnd)
        except Exception:
            return
        width = right - left
        height = bottom - top
        if width <= 1 or height <= 1:
            return
        # Get the process name as owner
        owner = _get_window_process_name(hwnd)
        results.append({
            "ownerName": owner,
            "title": title,
            "bounds": {"x": left, "y": top, "width": width, "height": height},
        })

    win32gui.EnumWindows(_enum_cb, None)
    return results


def _get_window_process_name(hwnd: int) -> str:
    """Get the exe name of the process owning a window handle."""
    try:
        import win32process
        import psutil
        _, pid = win32process.GetWindowThreadProcessId(hwnd)
        proc = psutil.Process(pid)
        return proc.name()
    except Exception:
        return ""


# ---------------------------------------------------------------------------
# Application management
# ---------------------------------------------------------------------------

def _get_exe_path_for_pid(pid: int) -> str | None:
    try:
        import psutil
        return psutil.Process(pid).exe()
    except Exception:
        return None


def installed_apps() -> list[dict[str, Any]]:
    """List installed programs from Windows registry and Start Menu shortcuts."""
    import winreg

    results: dict[str, dict[str, Any]] = {}
    reg_paths = [
        (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"),
        (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"),
        (winreg.HKEY_CURRENT_USER, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"),
    ]

    for hive, sub_key in reg_paths:
        try:
            key = winreg.OpenKey(hive, sub_key)
        except OSError:
            continue
        try:
            i = 0
            while True:
                try:
                    name = winreg.EnumKey(key, i)
                    i += 1
                except OSError:
                    break
                try:
                    app_key = winreg.OpenKey(key, name)
                except OSError:
                    continue
                try:
                    display_name = winreg.QueryValueEx(app_key, "DisplayName")[0]
                except OSError:
                    winreg.CloseKey(app_key)
                    continue
                # Use the registry key name as a stable identifier (like bundleId)
                try:
                    install_location = winreg.QueryValueEx(app_key, "InstallLocation")[0]
                except OSError:
                    install_location = ""
                try:
                    display_icon = winreg.QueryValueEx(app_key, "DisplayIcon")[0]
                except OSError:
                    display_icon = ""
                normalized_icon = str(display_icon).split(",")[0].strip().strip('"')
                normalized_install_location = str(install_location).strip().strip('"')

                bundle_id = name
                for candidate in (normalized_icon, normalized_install_location):
                    if not candidate:
                        continue
                    candidate_path = Path(candidate)
                    if candidate_path.suffix.lower() == ".exe":
                        bundle_id = candidate_path.stem
                        break

                app_path = normalized_icon or normalized_install_location or ""
                if bundle_id not in results:
                    results[bundle_id] = {
                        "bundleId": bundle_id,
                        "displayName": str(display_name),
                        "path": app_path,
                    }
                winreg.CloseKey(app_key)
        finally:
            winreg.CloseKey(key)

    return sorted(results.values(), key=lambda item: item["displayName"].lower())


def running_apps() -> list[dict[str, Any]]:
    """List running GUI applications."""
    import psutil

    apps: list[dict[str, Any]] = []
    seen: set[str] = set()

    for proc in psutil.process_iter(["pid", "name", "exe"]):
        try:
            name = proc.info["name"] or ""
            exe_path = proc.info["exe"] or ""
            if not name or name in seen:
                continue
            # Skip system/background processes (no window)
            if not exe_path:
                continue
            seen.add(name)
            # Use exe name (without .exe) as bundleId
            bundle_id = Path(exe_path).stem if exe_path else name
            apps.append({"bundleId": bundle_id, "displayName": name})
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            continue

    return sorted(apps, key=lambda item: item["displayName"].lower())


def app_display_name(bundle_id: str) -> str | None:
    """Find display name for a given bundleId (exe stem or registry key)."""
    import psutil
    for proc in psutil.process_iter(["name", "exe"]):
        try:
            exe = proc.info["exe"] or ""
            if exe and Path(exe).stem == bundle_id:
                return proc.info["name"]
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            continue
    return None


def frontmost_app() -> dict[str, Any] | None:
    """Get the currently focused (foreground) application."""
    import win32gui
    import psutil

    hwnd = win32gui.GetForegroundWindow()
    if not hwnd:
        return None
    try:
        identity = window_input_identity(hwnd)
        proc = psutil.Process(identity["pid"])
        executable = proc.exe()
        name = proc.name()
        if window_input_identity(hwnd) != identity:
            return None
        return {
            "bundleId": Path(executable).stem,
            "displayName": name,
            "windowsInputIdentity": identity,
        }
    except Exception:
        return None


def app_under_point(x: int, y: int) -> dict[str, Any] | None:
    """Find the app whose window is under the given screen coordinate."""
    import win32gui
    import psutil

    hwnd = win32gui.WindowFromPoint((x, y))
    if not hwnd:
        return None
    # Bind the same root HWND that the physical-input gate will verify.
    root = win32gui.GetAncestor(hwnd, 2)  # Match the actual hit root, including owned popups.
    if root:
        hwnd = root
    try:
        identity = window_input_identity(hwnd)
        proc = psutil.Process(identity["pid"])
        executable = proc.exe()
        name = proc.name()
        if window_input_identity(hwnd) != identity:
            return None
        return {
            "bundleId": Path(executable).stem,
            "displayName": name,
            "windowsInputIdentity": identity,
        }
    except Exception:
        return None


def find_window_displays(bundle_ids: list[str]) -> list[dict[str, Any]]:
    """For each bundleId, find which display(s) its windows are on."""
    if not bundle_ids:
        return []

    displays = get_displays()
    windows = list_windows()

    # Build exe-stem -> ownerName mapping
    names_by_bundle: dict[str, str | None] = {}
    for bid in bundle_ids:
        names_by_bundle[bid] = app_display_name(bid)

    result = []
    for bundle_id in bundle_ids:
        target_name = names_by_bundle.get(bundle_id)
        display_ids: set[int] = set()
        for window in windows:
            owner = window["ownerName"]
            if not owner:
                continue
            # Match by exe name
            owner_stem = Path(owner).stem if owner.endswith(".exe") else owner
            if target_name and owner != target_name and owner_stem != bundle_id:
                continue
            if not target_name and owner_stem != bundle_id and owner != bundle_id:
                continue
            # Check which displays this window overlaps
            wx = window["bounds"]["x"]
            wy = window["bounds"]["y"]
            ww = window["bounds"]["width"]
            wh = window["bounds"]["height"]
            for display in displays:
                dx = display["originX"]
                dy = display["originY"]
                dw = display["width"]
                dh = display["height"]
                # Check rectangle intersection
                if wx < dx + dw and wx + ww > dx and wy < dy + dh and wy + wh > dy:
                    display_ids.add(int(display["displayId"]))
        result.append({"bundleId": bundle_id, "displayIds": sorted(display_ids)})
    return result


def restore_running_app(bundle_id: str) -> dict[str, Any] | None:
    """Find an existing top-level app window, including a hidden tray window."""
    import ctypes
    import psutil
    import win32gui
    import win32process

    requested = Path(bundle_id).stem.casefold()
    pids = set()
    for process in psutil.process_iter(["pid", "name", "exe"]):
        try:
            info = process.info
            names = [Path(str(info.get(key) or "")).stem.casefold() for key in ("name", "exe")]
            if requested in names:
                pids.add(info["pid"])
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            continue
    if not pids:
        return None

    windows = []
    def collect(hwnd: int, _: Any) -> None:
        if win32process.GetWindowThreadProcessId(hwnd)[1] in pids:
            left, top, right, bottom = win32gui.GetWindowRect(hwnd)
            if right > left and bottom > top:
                windows.append(hwnd)
    win32gui.EnumWindows(collect, None)
    if not windows:
        return None
    foreground = win32gui.GetForegroundWindow()
    window = foreground if foreground in windows else next(
        (hwnd for hwnd in windows if win32gui.IsWindowVisible(hwnd)), windows[0])
    needs_restore = not win32gui.IsWindowVisible(window) or win32gui.IsIconic(window)
    if not needs_restore and foreground == window:
        return {"status": "restored", "windowHwnd": str(window), "foreground": True}
    if needs_restore:
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        user32.ShowWindowAsync.argtypes = [ctypes.c_void_p, ctypes.c_int]
        user32.ShowWindowAsync.restype = ctypes.c_int
        user32.ShowWindowAsync(window, 9)  # SW_RESTORE also exposes a hidden tray window.
    try:
        win32gui.SetForegroundWindow(window)
    except Exception:
        # The restore request may succeed while Windows declines activation.
        pass
    focused = win32gui.GetForegroundWindow() == window
    restored = bool(win32gui.IsWindowVisible(window)) and not win32gui.IsIconic(window) and focused
    return {"status": "restored" if restored else "activation_unconfirmed",
            "windowHwnd": str(window), "foreground": focused}


def open_app(bundle_id: str) -> dict[str, Any]:
    """Restore an existing application window, otherwise request a launch."""
    restored = restore_running_app(bundle_id)
    if restored is not None:
        return restored
    # Resolve an installed executable only when the app is not already visible/hidden.
    import winreg
    exe_path = None

    reg_paths = [
        (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"),
        (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"),
        (winreg.HKEY_CURRENT_USER, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"),
    ]
    for hive, sub_key in reg_paths:
        try:
            key = winreg.OpenKey(hive, sub_key)
            i = 0
            while True:
                try:
                    name = winreg.EnumKey(key, i)
                    i += 1
                except OSError:
                    break
                try:
                    app_key = winreg.OpenKey(key, name)
                except OSError:
                    continue
                try:
                    display_icon = winreg.QueryValueEx(app_key, "DisplayIcon")[0]
                except OSError:
                    display_icon = ""
                try:
                    install_location = winreg.QueryValueEx(app_key, "InstallLocation")[0]
                except OSError:
                    install_location = ""

                normalized_icon = str(display_icon).split(",")[0].strip().strip('"')
                normalized_install_location = str(install_location).strip().strip('"')

                derived_bundle_id = name
                for candidate in (normalized_icon, normalized_install_location):
                    if not candidate:
                        continue
                    candidate_path = Path(candidate)
                    if candidate_path.suffix.lower() == ".exe":
                        derived_bundle_id = candidate_path.stem
                        break

                if name == bundle_id or derived_bundle_id == bundle_id:
                    exe_path = normalized_icon or normalized_install_location or None
                    winreg.CloseKey(app_key)
                    break
                winreg.CloseKey(app_key)
            winreg.CloseKey(key)
            if exe_path:
                break
        except OSError:
            continue

    if exe_path:
        restored = restore_running_app(exe_path)
        if restored is not None:
            return restored
    if exe_path and Path(exe_path).exists():
        os.startfile(exe_path)
    else:
        # Fallback: try to run it directly
        try:
            subprocess.Popen([bundle_id], shell=True)
        except Exception:
            raise RuntimeError(f"App not found for identifier: {bundle_id}")
    return {"status": "launched"}


# ---------------------------------------------------------------------------
# Clipboard (pyperclip — cross-platform)
# ---------------------------------------------------------------------------

def with_clipboard_access(operation: Any) -> Any:
    import win32clipboard
    import win32gui
    # EmptyClipboard followed by SetClipboardData requires a real owner HWND.
    # A private message-only window does not take focus or display UI.
    window = win32gui.CreateWindowEx(0, "STATIC", "", 0, 0, 0, 0, 0, -3, 0, 0, None)
    try:
        win32clipboard.OpenClipboard(window)
        try:
            return operation()
        finally:
            win32clipboard.CloseClipboard()
    finally:
        win32gui.DestroyWindow(window)


def clipboard_sequence() -> int:
    import ctypes
    return int(ctypes.windll.user32.GetClipboardSequenceNumber())


def snapshot_clipboard_formats() -> list[dict[str, Any]]:
    import win32clipboard
    formats = []
    current = 0
    total = 0
    while True:
        current = win32clipboard.EnumClipboardFormats(current)
        if not current:
            return formats
        value = win32clipboard.GetClipboardData(current)
        if not isinstance(value, (bytes, str)):
            raise RuntimeError("Clipboard contains a non-copyable format; temporary paste was not started")
        total += len(value.encode("utf-8") if isinstance(value, str) else value)
        if total > 16 * 1024 * 1024 or len(formats) >= 128:
            raise RuntimeError("Clipboard snapshot exceeds the bounded temporary-paste limit")
        formats.append({"format": current, "kind": "text" if isinstance(value, str) else "bytes",
                        "data": value if isinstance(value, str) else base64.b64encode(value).decode("ascii")})


def replace_clipboard_formats(value: Any) -> None:
    import win32clipboard
    if isinstance(value, str):
        win32clipboard.EmptyClipboard()
        win32clipboard.SetClipboardData(13, value)  # CF_UNICODETEXT
    else:
        # Decode all formats before changing the current clipboard.
        entries = [(entry["format"], entry["data"] if entry["kind"] == "text" else base64.b64decode(entry["data"])) for entry in value]
        win32clipboard.EmptyClipboard()
        for kind, data in entries:
            win32clipboard.SetClipboardData(kind, data)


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
    import pyperclip
    try:
        return pyperclip.paste() or ""
    except Exception:
        return ""


def write_clipboard(text: str) -> None:
    import pyperclip
    pyperclip.copy(text)


def paste_clipboard() -> None:
    key_action("ctrl+v")


# ---------------------------------------------------------------------------
# Permissions — Windows doesn't have macOS-style TCC
# ---------------------------------------------------------------------------

def check_permissions() -> dict[str, bool | None]:
    """Windows does not require explicit accessibility/screen-recording
    permissions like macOS TCC. Always report as granted."""
    return {
        "accessibility": True,
        "screenRecording": True,
    }


# ---------------------------------------------------------------------------
# Input actions (pyautogui — identical to mac_helper)
# ---------------------------------------------------------------------------

def click(x: int, y: int, button: str, count: int, modifiers: list[str] | None) -> None:
    check_cancelled()
    if button in _legacy_state["buttons"]:
        raise RuntimeError("Release the owned mouse button before clicking it")
    move_pointer(x, y)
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
    move_pointer(x, y)
    if delta_y:
        check_cancelled()
        send_mouse_input(0x0800, int(delta_y) * 120)  # MOUSEEVENTF_WHEEL
    if delta_x:
        check_cancelled()
        send_mouse_input(0x1000, int(delta_x) * 120)  # MOUSEEVENTF_HWHEEL


def key_action(sequence: str, repeat: int = 1) -> None:
    parts = [normalize_key(part) for part in sequence.split("+") if part.strip()]
    for _ in range(max(1, repeat)):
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


def windows_input_types() -> tuple[Any, Any, Any]:
    """The shared Win32 INPUT ABI used by mouse and Unicode keyboard events."""
    import ctypes

    class KeyboardInput(ctypes.Structure):
        _fields_ = [("wVk", ctypes.c_uint16), ("wScan", ctypes.c_uint16),
                    ("dwFlags", ctypes.c_uint32), ("time", ctypes.c_uint32),
                    ("dwExtraInfo", ctypes.c_size_t)]

    class MouseInput(ctypes.Structure):
        _fields_ = [("dx", ctypes.c_int32), ("dy", ctypes.c_int32),
                    ("mouseData", ctypes.c_uint32), ("dwFlags", ctypes.c_uint32),
                    ("time", ctypes.c_uint32), ("dwExtraInfo", ctypes.c_size_t)]

    class InputUnion(ctypes.Union):
        _fields_ = [("ki", KeyboardInput), ("mi", MouseInput)]

    class Input(ctypes.Structure):
        _anonymous_ = ("data",)
        _fields_ = [("type", ctypes.c_uint32), ("data", InputUnion)]

    return KeyboardInput, MouseInput, Input


def send_mouse_input(flags: int, data: int = 0) -> None:
    import ctypes
    _, MouseInput, Input = windows_input_types()
    packets = (Input * 1)()
    packets[0].type = 0  # INPUT_MOUSE, relative event with no pointer motion.
    packets[0].mi = MouseInput(0, 0, ctypes.c_uint32(data).value, flags, 0, 0)
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.SendInput.argtypes = [ctypes.c_uint32, ctypes.POINTER(Input), ctypes.c_int]
    user32.SendInput.restype = ctypes.c_uint32
    sent = user32.SendInput(1, packets, ctypes.sizeof(Input))
    if sent != 1:
        error_type = LegacyInputNotDelivered if sent == 0 else LegacyInputUnavailable
        raise error_type(f"SendInput accepted {sent} of 1 mouse events; application effect is unverified.")


def send_unicode_character(character: str) -> None:
    """Send UTF-16 keyboard packets; this does not read or modify the clipboard."""
    import ctypes
    KeyboardInput, _, Input = windows_input_types()
    encoded = character.encode("utf-16-le")
    units = [int.from_bytes(encoded[index:index + 2], "little")
             for index in range(0, len(encoded), 2)]
    packets = (Input * (2 * len(units)))()
    for index, unit in enumerate(units):
        packets[2 * index].type = packets[2 * index + 1].type = 1  # INPUT_KEYBOARD
        packets[2 * index].ki = KeyboardInput(0, unit, 0x0004, 0, 0)  # KEYEVENTF_UNICODE
        packets[2 * index + 1].ki = KeyboardInput(0, unit, 0x0004 | 0x0002, 0, 0)
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.SendInput.argtypes = [ctypes.c_uint32, ctypes.POINTER(Input), ctypes.c_int]
    user32.SendInput.restype = ctypes.c_uint32
    sent = user32.SendInput(len(packets), packets, ctypes.sizeof(Input))
    if sent != len(packets):
        error_type = LegacyInputNotDelivered if sent == 0 else LegacyInputUnavailable
        raise error_type(
            f"SendInput delivered {sent} of {len(packets)} Unicode keyboard events. "
            "The operating system did not accept the complete input; application text is unverified."
        )


def type_text(text: str) -> None:
    for character in text.replace("\r\n", "\n"):
        check_cancelled()
        if character in {"\r", "\n", "\t"}:
            key_action("tab" if character == "\t" else "return")
            continue
        if character.isascii():
            opaque_input(lambda: pyautogui.write(character, interval=0))
        else:
            opaque_input(lambda: send_unicode_character(character))
        cooperative_sleep(0.008)


def drag_to(from_point: dict[str, Any] | None, to_point: dict[str, Any]) -> None:
    check_cancelled()
    if "left" in _legacy_state["buttons"]:
        raise RuntimeError("Release the owned mouse button before starting a new drag")
    if from_point:
        x, y = int(from_point["x"]), int(from_point["y"])
        move_pointer(x, y)
    start_x, start_y = cursor_position()
    try:
        owned_mouse_down("left")
        for step in range(1, 21):
            check_cancelled()
            move_pointer(round(start_x + (int(to_point["x"]) - start_x) * step / 20),
                         round(start_y + (int(to_point["y"]) - start_y) * step / 20))
            cooperative_sleep(0.01)
    finally:
        owned_mouse_up("left")


def input_batch(actions: list[dict[str, Any]]) -> dict[str, Any]:
    """Execute a known input sequence in this helper without replay or screenshots."""
    completed = []
    for index, action in enumerate(actions):
        command = action["command"]
        payload = action["payload"]
        try:
            check_cancelled()
            if index:
                cooperative_sleep(0.01)
            if command == "click":
                click(int(payload["x"]), int(payload["y"]), str(payload.get("button") or "left"), int(payload.get("count") or 1), payload.get("modifiers"))
            elif command == "type":
                type_text(str(payload.get("text") or ""))
            elif command == "key":
                key_action(str(payload["keySequence"]), int(payload.get("repeat") or 1))
            elif command == "move_mouse":
                move_pointer(int(payload["x"]), int(payload["y"]))
            elif command == "scroll":
                scroll(int(payload["x"]), int(payload["y"]), int(payload.get("deltaX") or 0), int(payload.get("deltaY") or 0))
            elif command == "wait":
                cooperative_sleep(int(payload["durationMs"]) / 1000)
            else:
                raise ValueError(f"Unknown input batch command: {command}")
        except Exception as error:
            message = str(error)
            try:
                release_owned_input()
            except Exception as release_error:
                message += "; " + str(release_error)
            return {"completed": completed, "failed": {"index": index, "command": command, "error": message},
                    "remaining": len(actions) - index - 1}
        completed.append({"index": index, "command": command})
    return {"completed": completed, "remaining": 0}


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
        if command == "input_batch":
            json_output({"ok": True, "result": input_batch(payload["actions"])})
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
            x, y = int(payload["x"]), int(payload["y"])
            move_pointer(x, y)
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
            x, y = cursor_position()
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
            result = open_app(str(payload["bundleId"]))
            json_output({"ok": True, "result": result})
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
        error_output(str(exc), code="cancelled" if isinstance(exc, LegacyCancelled) else
                     "target_changed" if isinstance(exc, LegacyTargetChanged) else "runtime_error")
        return 1
    finally:
        close_input_gate(gate)


if __name__ == "__main__":
    raise SystemExit(main())
