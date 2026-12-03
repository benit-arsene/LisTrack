#!/usr/bin/env python3
"""
LisTrack Desktop Application Tracker — Windows GUI
==================================================
Background app that tracks active application usage and sends it to the
LisTrack server. Designed for non-technical users:

* Installs once, auto-starts on login
* Runs in the system tray (no console window)
* One-click Google sign-in
* Silently uploads application usage to the server

Architecture:
  * pystray runs on the MAIN thread (owns the Windows tray message loop)
  * tkinter shows the sign-in window when no account is connected
  * Tracking, flushing, and OAuth all run in background daemon threads
  * Native Windows MessageBoxW is used for errors from background threads

Requirements:
    pip install pygetwindow requests pystray pillow google-auth-oauthlib google-auth
"""

import os
import sys
import json
import time
import uuid
import threading
import webbrowser
import tkinter as tk
from ctypes import wintypes
from tkinter import ttk, messagebox
from datetime import datetime, timezone
import ctypes

try:
    import pygetwindow as gw
except ImportError:
    gw = None

try:
    import requests
except ImportError:
    requests = None

try:
    import pystray
    from PIL import Image, ImageDraw
except ImportError:
    pystray = None

try:
    from google_auth_oauthlib.flow import InstalledAppFlow
    from google.auth.transport.requests import Request as GoogleRequest
    from google.oauth2.credentials import Credentials
except ImportError:
    InstalledAppFlow = None
    GoogleRequest = None
    Credentials = None

# ─── Configuration ──────────────────────────────────────────────────────────
SERVER_URL = os.environ.get("LISTRACK_SERVER", "https://listrack-2.onrender.com")
API_BASE = SERVER_URL + "/api"
FLUSH_INTERVAL = int(os.environ.get("LISTRACK_FLUSH_INTERVAL", "30"))
POLL_INTERVAL = float(os.environ.get("LISTRACK_POLL_INTERVAL", "1.0"))

GOOGLE_CLIENT_ID = "268748947158-49un9sds3vtc755kbnnn1e01sn4gschu.apps.googleusercontent.com"
GOOGLE_CLIENT_SECRET = os.environ.get("LISTRACK_GOOGLE_CLIENT_SECRET")
GOOGLE_SCOPES = ["https://www.googleapis.com/auth/userinfo.email", "openid"]

CONFIG_DIR = os.path.join(os.path.expanduser("~"), ".lisTrack")
TOKEN_FILE = os.path.join(CONFIG_DIR, "token.json")
OAUTH_CLIENT_FILE = os.path.join(CONFIG_DIR, "client_secrets.json")

IGNORED_APPS = {
    "", "desktop", "program manager", "task switching", "start",
    "windows explorer", "explorer.exe", "listrack.exe", "python.exe", "pythonw.exe",
}

# ─── Global State ───────────────────────────────────────────────────────────
running = True
tracker_thread = None
flush_thread = None
icon = None
credentials = None


# ─── Config / Token Helpers ─────────────────────────────────────────────────

def ensure_config_dir():
    os.makedirs(CONFIG_DIR, exist_ok=True)


def load_token():
    global credentials
    ensure_config_dir()
    if not os.path.exists(TOKEN_FILE):
        return None
    try:
        credentials = Credentials.from_authorized_user_file(TOKEN_FILE, GOOGLE_SCOPES)
        return credentials
    except Exception:
        credentials = None
        return None


def save_token(creds):
    global credentials
    ensure_config_dir()
    credentials = creds
    with open(TOKEN_FILE, "w") as f:
        f.write(creds.to_json())


def clear_token():
    global credentials
    credentials = None
    try:
        if os.path.exists(TOKEN_FILE):
            os.remove(TOKEN_FILE)
    except Exception:
        pass


def load_oauth_client_config():
    if os.path.exists(OAUTH_CLIENT_FILE):
        with open(OAUTH_CLIENT_FILE, "r", encoding="utf-8") as f:
            client_config = json.load(f)
        installed = client_config.get("installed")
        if not isinstance(installed, dict):
            raise ValueError("The OAuth client file must contain an 'installed' client.")
        if installed.get("client_id") != GOOGLE_CLIENT_ID:
            raise ValueError("The OAuth client file does not match this LisTrack build.")
        if not installed.get("client_secret"):
            raise ValueError("The OAuth client file is missing its client_secret.")
        return client_config

    if GOOGLE_CLIENT_SECRET:
        return {
            "installed": {
                "client_id": GOOGLE_CLIENT_ID,
                "client_secret": GOOGLE_CLIENT_SECRET,
                "auth_uri": "https://accounts.google.com/o/oauth2/v2/auth",
                "token_uri": "https://oauth2.googleapis.com/token",
                "redirect_uris": ["http://127.0.0.1"],
            }
        }

    raise FileNotFoundError(
        f"Download the Desktop OAuth client JSON and save it as {OAUTH_CLIENT_FILE}"
    )


def get_access_token():
    """Return a valid access token, refreshing if needed."""
    global credentials
    if credentials is None:
        load_token()
    if credentials is None or not credentials.valid:
        if credentials and credentials.expired and credentials.refresh_token:
            try:
                credentials.refresh(GoogleRequest())
                save_token(credentials)
                return credentials.token
            except Exception:
                clear_token()
                return None
        return None
    return credentials.token


def authed_headers():
    token = get_access_token()
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return headers


# ─── Tracking Logic ─────────────────────────────────────────────────────────

app_usage = {}
lock = threading.Lock()
current_app = None
current_app_start = None


def normalize_app_name(name):
    if not name:
        return ""
    return " ".join(str(name).split()).strip()


def get_active_window_title():
    if gw is None:
        return None
    try:
        win = gw.getActiveWindow()
        if win is None:
            return None
        title = win.title or ""
        if not title.strip():
            return None
        return title.strip()
    except Exception:
        return None


def get_active_application_name():
    if os.name != "nt":
        return get_active_window_title()

    try:
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        user32.GetForegroundWindow.restype = wintypes.HWND
        user32.GetWindowThreadProcessId.argtypes = (
            wintypes.HWND,
            ctypes.POINTER(wintypes.DWORD),
        )
        user32.GetWindowThreadProcessId.restype = wintypes.DWORD
        kernel32.OpenProcess.argtypes = (
            wintypes.DWORD,
            wintypes.BOOL,
            wintypes.DWORD,
        )
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.QueryFullProcessImageNameW.argtypes = (
            wintypes.HANDLE,
            wintypes.DWORD,
            wintypes.LPWSTR,
            ctypes.POINTER(wintypes.DWORD),
        )
        kernel32.QueryFullProcessImageNameW.restype = wintypes.BOOL
        kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
        kernel32.CloseHandle.restype = wintypes.BOOL

        hwnd = user32.GetForegroundWindow()
        if not hwnd:
            return get_active_window_title()

        process_id = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(process_id))
        if not process_id.value:
            return get_active_window_title()

        process = kernel32.OpenProcess(0x1000, False, process_id.value)
        if not process:
            return get_active_window_title()

        try:
            path_buffer = ctypes.create_unicode_buffer(32768)
            path_length = wintypes.DWORD(len(path_buffer))
            if not kernel32.QueryFullProcessImageNameW(
                process, 0, path_buffer, ctypes.byref(path_length)
            ):
                return get_active_window_title()
            process_name = os.path.basename(path_buffer.value).lower()
            if process_name == "applicationframehost.exe":
                return get_active_window_title() or process_name
            return process_name
        finally:
            kernel32.CloseHandle(process)
    except (AttributeError, OSError):
        return get_active_window_title()


def flush_to_server():
    global app_usage
    with lock:
        if not app_usage:
            return
        payloads = []
        now = datetime.now(timezone.utc).isoformat()
        for app_name, data in list(app_usage.items()):
            duration_ms = data["duration_ms"]
            if duration_ms <= 0:
                continue
            payloads.append({
                "app_name": app_name,
                "durationSeconds": round(duration_ms / 1000.0, 3),
                "timestamp": now,
                "seq_id": str(uuid.uuid4()),
                "recovered": False,
            })
        app_usage = {}

    if not payloads or requests is None:
        return

    headers = authed_headers()
    if not headers.get("Authorization"):
        return  # Not signed in — can't send

    for payload in payloads:
        try:
            resp = requests.post(f"{API_BASE}/app-time", headers=headers, json=payload, timeout=10)
            if resp.status_code in (200, 201):
                print(f"[lisTrack] Sent: {payload['app_name']} ({payload['durationSeconds']}s)")
            elif resp.status_code == 401:
                print("[lisTrack] Token invalid — signing out")
                clear_token()
                if icon:
                    icon.title = "LisTrack — Not signed in"
                break
            else:
                print(f"[lisTrack] Server returned {resp.status_code} for {payload['app_name']}")
        except Exception as e:
            print(f"[lisTrack] Failed to send {payload['app_name']}: {e}")


def flush_loop():
    while running:
        time.sleep(FLUSH_INTERVAL)
        if running:
            flush_to_server()


def tracking_loop():
    global current_app, current_app_start

    while running:
        now = time.time()
        active = get_active_application_name()
        app_name = normalize_app_name(active) if active else None

        with lock:
            if current_app is not None and current_app_start is not None:
                elapsed_ms = (now - current_app_start) * 1000
                if elapsed_ms > 0 and current_app not in IGNORED_APPS:
                    entry = app_usage.setdefault(current_app, {"duration_ms": 0, "last_seen_ts": now})
                    entry["duration_ms"] += elapsed_ms
                    entry["last_seen_ts"] = now

            if app_name and app_name not in IGNORED_APPS:
                current_app = app_name
                current_app_start = now
            else:
                current_app = None
                current_app_start = None

        time.sleep(POLL_INTERVAL)

    # Final flush on exit
    with lock:
        if current_app is not None and current_app_start is not None:
            elapsed_ms = (time.time() - current_app_start) * 1000
            if elapsed_ms > 0 and current_app not in IGNORED_APPS:
                entry = app_usage.setdefault(current_app, {"duration_ms": 0, "last_seen_ts": time.time()})
                entry["duration_ms"] += elapsed_ms
    flush_to_server()


def start_tracking():
    global tracker_thread, flush_thread
    if tracker_thread and tracker_thread.is_alive():
        return
    tracker_thread = threading.Thread(target=tracking_loop, daemon=True)
    tracker_thread.start()
    flush_thread = threading.Thread(target=flush_loop, daemon=True)
    flush_thread.start()


# ─── OAuth Login ────────────────────────────────────────────────────────────

def do_oauth_login():
    """Run the Google OAuth installed-app flow (background thread)."""
    if InstalledAppFlow is None:
        ctypes.windll.user32.MessageBoxW(
            0,
            "google-auth-oauthlib is not installed. Please reinstall LisTrack.",
            "Missing dependency",
            0x10,
        )
        return False

    try:
        flow = InstalledAppFlow.from_client_config(
            load_oauth_client_config(),
            scopes=GOOGLE_SCOPES,
            autogenerate_code_verifier=True,
        )
        creds = flow.run_local_server(host="127.0.0.1", port=0, open_browser=True,
                                      success_message="You are signed in to LisTrack. You can close this window.")
        save_token(creds)

        # Update tray title (pystray is thread-safe for this)
        if icon:
            icon.title = "LisTrack — Signed in"

        # Show success via native message box (thread-safe)
        ctypes.windll.user32.MessageBoxW(
            0,
            "Signed in successfully! LisTrack is now tracking your application usage.",
            "LisTrack",
            0x40,
        )

        start_tracking()
        return True
    except Exception as e:
        ctypes.windll.user32.MessageBoxW(
            0,
            f"Sign-in failed:\n\n{e}",
            "Sign-in failed",
            0x10,
        )
        return False


# ─── System Tray ────────────────────────────────────────────────────────────

def create_tray_image():
    """Create a simple tray icon image."""
    image = Image.new("RGB", (64, 64), color=(79, 70, 229))
    draw = ImageDraw.Draw(image)
    draw.rectangle([16, 16, 48, 48], fill=(255, 255, 255))
    return image


def tray_open_dashboard(icon, item):
    """Pystray callback — runs on the main thread."""
    token = get_access_token()
    if not token:
        _show_login()
        return
    webbrowser.open(f"{SERVER_URL}/dashboard?access_token={token}")


def tray_toggle_auth(icon, item):
    """Pystray callback — runs on the main thread."""
    if get_access_token():
        clear_token()
        if icon:
            icon.title = "LisTrack — Not signed in"
        ctypes.windll.user32.MessageBoxW(
            0,
            "Signed out.",
            "LisTrack",
            0x40,
        )
    else:
        _show_login()


def tray_exit(icon, item):
    """Pystray callback — runs on the main thread."""
    global running
    running = False
    try:
        icon.stop()
    except Exception:
        pass
    os._exit(0)


def _show_login():
    """Show the sign-in window."""
    root = tk.Tk()
    root.title("LisTrack — Sign in")
    root.geometry("400x320")
    root.resizable(False, False)

    # Center on screen
    root.update_idletasks()
    x = (root.winfo_screenwidth() // 2) - 200
    y = (root.winfo_screenheight() // 2) - 160
    root.geometry(f"400x320+{x}+{y}")

    frame = ttk.Frame(root, padding="30")
    frame.pack(fill=tk.BOTH, expand=True)

    ttk.Label(frame, text="LisTrack", font=("Segoe UI", 16, "bold")).pack(pady=(0, 10))
    ttk.Label(
        frame,
        text="Sign in with Google to track your application usage.",
        wraplength=340,
        justify="center",
    ).pack(pady=(0, 25))

    def on_signin():
        root.destroy()
        threading.Thread(target=do_oauth_login, daemon=True).start()

    btn = ttk.Button(frame, text="Sign in with Google", command=on_signin)
    btn.pack(pady=(0, 10), ipady=5, ipadx=10)

    ttk.Label(
        frame,
        text="LisTrack runs in the background.\nIt tracks which apps you use and for how long.",
        wraplength=340,
        justify="center",
        font=("Segoe UI", 9),
        foreground="gray",
    ).pack(pady=(20, 0))

    root.mainloop()


# ─── Main ───────────────────────────────────────────────────────────────────

def main():
    global running, icon

    if requests is None or gw is None or pystray is None:
        ctypes.windll.user32.MessageBoxW(
            0,
            "Missing dependencies. Please reinstall LisTrack or run:\n"
            "pip install pygetwindow requests pystray pillow",
            "LisTrack — Startup Error",
            0x10,
        )
        sys.exit(1)

    # Load existing token if any
    load_token()

    # Set up system tray
    tray_image = create_tray_image()
    tray_icon = pystray.Icon(
        "lisTrack",
        tray_image,
        "LisTrack",
        menu=pystray.Menu(
            pystray.MenuItem("Open Dashboard", tray_open_dashboard),
            pystray.MenuItem("Sign in / Sign out", tray_toggle_auth),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("Exit", tray_exit),
        ),
    )
    icon = tray_icon

    # Set initial tray title
    if get_access_token():
        icon.title = "LisTrack — Signed in"
        start_tracking()
    else:
        icon.title = "LisTrack — Not signed in"
        _show_login()

    # pystray runs on the MAIN thread and blocks here
    tray_icon.run()


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        import traceback
        tb = traceback.format_exc()
        try:
            ensure_config_dir()
            with open(os.path.join(CONFIG_DIR, "error.log"), "a") as f:
                f.write(f"[{datetime.now(timezone.utc).isoformat()}] {e}\n{tb}\n")
        except Exception:
            pass
        ctypes.windll.user32.MessageBoxW(
            0,
            f"LisTrack failed to start:\n\n{e}",
            "LisTrack — Startup Error",
            0x10,
        )
        sys.exit(1)
