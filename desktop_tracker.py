#!/usr/bin/env python3
"""
LisTrack Desktop Application Tracker
====================================
Monitors the active desktop window and sends application usage
to the LisTrack server via POST /api/app-time.

Usage:
    pip install pygetwindow requests
    LISTRACK_SERVER=http://localhost:3000 \
    LISTRACK_TOKEN=<google_oauth_access_token> \
    python desktop_tracker.py

The tracker polls the active window every second, accumulates time
per application, and flushes to the server every 30 seconds.
"""

import os
import sys
import time
import json
import uuid
import signal
import threading
from datetime import datetime, timezone

try:
    import pygetwindow as gw
except ImportError:
    gw = None

try:
    import requests
except ImportError:
    requests = None

# ─── Configuration ──────────────────────────────────────────────────────────
SERVER_URL = os.environ.get("LISTRACK_SERVER", "https://listrack-2.onrender.com")
API_TOKEN = os.environ.get("LISTRACK_TOKEN", "")
FLUSH_INTERVAL = int(os.environ.get("LISTRACK_FLUSH_INTERVAL", "30"))
POLL_INTERVAL = float(os.environ.get("LISTRACK_POLL_INTERVAL", "1.0"))
IGNORED_APPS = {
    "", "desktop", "program manager", "task switching", "start",
    "windows explorer", "explorer.exe",
}

# ─── State ──────────────────────────────────────────────────────────────────
running = True
lock = threading.Lock()
# app_name -> { duration_ms, last_seen_ts }
app_usage = {}
current_app = None
current_app_start = None


def signal_handler(signum, frame):
    global running
    running = False


def get_active_window():
    """Return the title of the currently active window, or None."""
    if gw is None:
        return None
    try:
        win = gw.getActiveWindow()
        if win is None:
            return None
        title = win.title or ""
        if not title.strip():
            return None
        # Return the app name from the window title
        return title.strip()
    except Exception:
        return None


def normalize_app_name(name):
    """Normalize an application name for grouping/dedup."""
    if not name:
        return ""
    return " ".join(name.split()).strip()


def flush_to_server():
    """Send accumulated app usage to the server."""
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
            duration_seconds = duration_ms / 1000.0
            payloads.append({
                "app_name": app_name,
                "durationSeconds": round(duration_seconds, 3),
                "timestamp": now,
                "seq_id": str(uuid.uuid4()),
                "recovered": False,
            })
        app_usage = {}

    if not payloads or requests is None:
        return

    headers = {
        "Content-Type": "application/json",
    }
    if API_TOKEN:
        headers["Authorization"] = f"Bearer {API_TOKEN}"

    for payload in payloads:
        try:
            resp = requests.post(
                f"{SERVER_URL}/api/app-time",
                headers=headers,
                json=payload,
                timeout=10,
            )
            if resp.status_code in (200, 201):
                print(f"[app-tracker] Sent: {payload['app_name']} ({payload['durationSeconds']}s)")
            else:
                print(f"[app-tracker] Server returned {resp.status_code} for {payload['app_name']}")
        except Exception as e:
            print(f"[app-tracker] Failed to send {payload['app_name']}: {e}")


def flush_loop():
    """Periodically flush accumulated usage to the server."""
    while running:
        time.sleep(FLUSH_INTERVAL)
        if running:
            flush_to_server()


def tracking_loop():
    """Poll the active window and accumulate time per application."""
    global current_app, current_app_start

    while running:
        now = time.time()
        active = get_active_window()
        app_name = normalize_app_name(active) if active else None

        with lock:
            # If app changed (or became None), close out the previous session
            if current_app is not None and current_app_start is not None:
                elapsed_ms = (now - current_app_start) * 1000
                if elapsed_ms > 0 and current_app not in IGNORED_APPS:
                    entry = app_usage.setdefault(current_app, {"duration_ms": 0, "last_seen_ts": now})
                    entry["duration_ms"] += elapsed_ms
                    entry["last_seen_ts"] = now

            # Start new session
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


def main():
    global running

    if requests is None:
        print("ERROR: 'requests' module is required. Install with: pip install requests pygetwindow")
        sys.exit(1)

    if gw is None:
        print("WARNING: 'pygetwindow' not installed. Window tracking will not work.")
        print("Install with: pip install pygetwindow")
        sys.exit(1)

    signal.signal(signal.SIGINT, signal_handler)
    signal.signal(signal.SIGTERM, signal_handler)

    print(f"[app-tracker] LisTrack Desktop Tracker starting...")
    print(f"[app-tracker] Server: {SERVER_URL}")
    print(f"[app-tracker] Flush interval: {FLUSH_INTERVAL}s")
    print(f"[app-tracker] Poll interval: {POLL_INTERVAL}s")
    print(f"[app-tracker] Press Ctrl+C to stop")

    # Start the flush thread
    flush_thread = threading.Thread(target=flush_loop, daemon=True)
    flush_thread.start()

    # Run the tracking loop in the main thread
    try:
        tracking_loop()
    except KeyboardInterrupt:
        running = False

    flush_thread.join(timeout=5)
    print("[app-tracker] Stopped.")


if __name__ == "__main__":
    main()
