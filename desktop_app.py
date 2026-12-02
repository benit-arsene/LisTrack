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
from tkinter import ttk, messagebox
from datetime import datetime, timezone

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

# OAuth2 client config — same client_id as the Chrome extension
GOOGLE_CLIENT_ID = "268748947158-7djicsjlgiapan6q9u63h5ljo248rgbv.apps.googleusercontent.com"
GOOGLE_CLIENT_SECRET = ""  # installed apps don't use a secret with oob flow
GOOGLE_SCOPES = ["https://www.googleapis.com/auth/userinfo.email"]

CONFIG_DIR = os.path.join(os.path.expanduser("~"), ".lisTrack")
CONFIG_FILE = os.path.join(CONFIG_DIR, "config.json")
TOKEN_FILE = os.path.join(CONFIG_DIR, "token.json")

IGNORED_APPS = {
    "", "desktop", "program manager", "task switching", "start",
    "windows explorer", "explorer.exe",
}

# ─── State ──────────────────────────────────────────────────────────────────
running = True
tracker_thread = None
icon = None
root_window = None

credentials = None  # google.oauth2.credentials.Credentials


# ─── Config / Token Helpers ─────────────────────────────────────────────────

def ensure_config_dir():
    os.makedirs(CONFIG_DIR, exist_ok=True)


def load_token():
    global credentials
    ensure_config_dir()
    if not os.path.exists(TOKEN_FILE):
        return None
    try:
        with open(TOKEN_FILE, "r") as f:
            data = json.load(f)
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

app_usage = {}   # app_name -> duration_ms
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
        active = get_active_window_title()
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
    global tracker_thread
    if tracker_thread and tracker_thread.is_alive():
        return
    tracker_thread = threading.Thread(target=tracking_loop, daemon=True)
    tracker_thread.start()
    flush_thread = threading.Thread(target=flush_loop, daemon=True)
    flush_thread.start()


# ─── OAuth Login ────────────────────────────────────────────────────────────

def do_oauth_login():
    """Run the Google OAuth installed-app flow in a background thread."""
    if InstalledAppFlow is None:
        messagebox.showerror(
            "Missing dependency",
            "google-auth-oauthlib is not installed. Please reinstall LisTrack.",
        )
        return False

    try:
        flow = InstalledAppFlow.from_client_config(
            {
                "installed": {
                    "client_id": GOOGLE_CLIENT_ID,
                    "client_secret": GOOGLE_CLIENT_SECRET,
                    "auth_uri": "https://accounts.google.com/o/oauth2/v2/auth",
                    "token_uri": "https://oauth2.googleapis.com/token",
                    "redirect_uris": ["urn:ietf:wg:oauth:2.0:oob", "http://localhost"],
                }
            },
            scopes=GOOGLE_SCOPES,
        )
        # Run local server flow — opens browser automatically
        creds = flow.run_local_server(port=0, open_browser=True, success_message="You are signed in to LisTrack. You can close this window.")
        save_token(creds)
        return True
    except Exception as e:
        messagebox.showerror("Sign-in failed", str(e))
        return False


# ─── System Tray ────────────────────────────────────────────────────────────

def create_tray_image():
    """Create a simple tray icon image."""
    image = Image.new("RGB", (64, 64), color=(79, 70, 229))
    draw = ImageDraw.Draw(image)
    draw.rectangle([16, 16, 48, 48], fill=(255, 255, 255))
    return image


def tray_open_dashboard():
    token = get_access_token()
    if not token:
        show_login()
        return
    webbrowser.open(f"{SERVER_URL}/dashboard?access_token={token}")


def tray_logout():
    clear_token()
    if icon:
        icon.title = "LisTrack — Not signed in"


def tray_exit():
    global running, icon
    running = False
    try:
        if icon:
            icon.stop()
    except Exception:
        pass
    try:
        root_window.quit()
        root_window.destroy()
    except Exception:
        pass
    os._exit(0)


def tray_setup(icon_obj):
    global icon
    icon = icon_obj
    icon.title = "LisTrack"
    icon.menu = pystray.Menu(
        pystray.MenuItem("Open Dashboard", lambda _: tray_open_dashboard()),
        pystray.MenuItem("Sign in / Sign out", lambda _: toggle_auth()),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem("Exit", lambda _: tray_exit()),
    )


def toggle_auth():
    if get_access_token():
        tray_logout()
    else:
        show_login()


def show_login():
    """Show the login window (or bring it to front)."""
    global root_window
    if root_window is None:
        root_window = tk.Tk()
        root_window.withdraw()  # Hide the root, we use Toplevel

    login_win = tk.Toplevel(root_window)
    login_win.title("LisTrack — Sign in")
    login_win.geometry("400x300")
    login_win.resizable(False, False)

    # Center on screen
    login_win.update_idletasks()
    x = (login_win.winfo_screenwidth() // 2) - 200
    y = (login_win.winfo_screenheight() // 2) - 150
    login_win.geometry(f"400x300+{x}+{y}")

    frame = ttk.Frame(login_win, padding="30")
    frame.pack(fill=tk.BOTH, expand=True)

    ttk.Label(frame, text="LisTrack", font=("Segoe UI", 16, "bold")).pack(pady=(0, 10))
    ttk.Label(
        frame,
        text="Sign in with Google to track your application usage.",
        wraplength=340,
        justify="center",
    ).pack(pady=(0, 25))

    def on_signin():
        login_win.destroy()
        threading.Thread(target=lambda: do_oauth_login(), daemon=True).start()

    btn = ttk.Button(frame, text="Sign in with Google", command=on_signin)
    btn.pack(pady=(0, 10), ipady=5, ipadx=10)

    ttk.Label(
        frame,
        text="LisTrack is running in the background.\nIt tracks which apps you use and for how long.",
        wraplength=340,
        justify="center",
        font=("Segoe UI", 9),
        foreground="gray",
    ).pack(pady=(20, 0))

    login_win.transient(root_window)
    login_win.grab_set()
    root_window.wait_window(login_win)


# ─── Main ───────────────────────────────────────────────────────────────────

def main():
    global running

    if requests is None or gw is None or pystray is None:
        print("Missing dependencies. Run: pip install pygetwindow requests pystray pillow")
        sys.exit(1)

    # Load existing token if any
    load_token()

    # Start tracking if signed in
    if get_access_token():
        start_tracking()

    # Set up system tray
    tray_image = create_tray_image()
    tray_icon = pystray.Icon("lisTrack", tray_image, "LisTrack", menu=pystray.Menu(
        pystray.MenuItem("Open Dashboard", lambda _: tray_open_dashboard()),
        pystray.MenuItem("Sign in / Sign out", lambda _: toggle_auth()),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem("Exit", lambda _: tray_exit()),
    ))

    # Run tray in a thread so it doesn't block
    tray_thread = threading.Thread(target=tray_icon.run, daemon=True)
    tray_thread.start()

    # Show login if not signed in
    if not get_access_token():
        # Small delay so tray appears first
        root_window = tk.Tk()
        root_window.withdraw()
        root_window.after(500, show_login)
        root_window.mainloop()
    else:
        # Keep the process alive
        try:
            while running:
                time.sleep(1)
        except KeyboardInterrupt:
            tray_exit()


if __name__ == "__main__":
    main()
