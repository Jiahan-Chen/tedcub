#!/usr/bin/env python3
"""
Tedcub Linux Native Desktop Shell (GTK 3.0 + WebKit2 4.1).

Mirrors shells/macos/Sources/main.swift and shells/windows/Program.cs:
- Hosts the Tedcub web UI in a native GTK 3 + WebKit2GTK window.
- Supervises the local Node.js core server (TEDCUB_SHELL_SUPERVISED=1, exit 75 auto-respawn).
- Binds child process lifetime via PR_SET_PDEATHSIG + process-group cleanup on exit.
- Injects window.TedcubNativeShell bridge for native file dialogs, file manager reveal,
  appearance sync, and reloadApp.
"""

from __future__ import annotations

import argparse
import ctypes
import html
import json
import mimetypes
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
try:
    gi.require_version("WebKit2", "4.1")
except ValueError:
    gi.require_version("WebKit2", "4.0")

from gi.repository import Gdk, GdkPixbuf, Gio, GLib, Gtk, WebKit2  # noqa: E402

APP_VERSION = "__TEDCUB_VERSION__"
APP_BUILD = "__TEDCUB_BUILD__"
CORE_RESTART_EXIT_CODE = 75
DEFAULT_PORT = 3789
SPLASH_URI = "about:blank"
RETRY_URI = "tedcub-retry://boot"

IMAGE_EXTENSIONS = {
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "heic", "heif", "avif"
}


def resolve_app_version_build(prototype_root: str | None) -> tuple[str, str]:
    version = APP_VERSION
    build = APP_BUILD
    if not version.startswith("__TEDCUB_") and not build.startswith("__TEDCUB_"):
        return version, build
    if prototype_root:
        pkg_path = Path(prototype_root) / "package.json"
        if pkg_path.is_file():
            try:
                data = json.loads(pkg_path.read_text(encoding="utf-8"))
                if version.startswith("__TEDCUB_"):
                    version = str(data.get("version") or "0.1.0")
                if build.startswith("__TEDCUB_"):
                    build = str(data.get("tedcubBuild") or "000")
                return version, build
            except Exception:
                pass
    return (
        "0.1.0" if version.startswith("__TEDCUB_") else version,
        "dev" if build.startswith("__TEDCUB_") else build,
    )


def is_stale_dist_shell(current_file: str | Path, prototype_root: str | Path | None) -> bool:
    """Compare a dist/linux shell with the source, ignoring build metadata."""
    if not prototype_root:
        return False
    try:
        current_path = Path(current_file).resolve()
        if current_path.parent.parts[-2:] != ("dist", "linux"):
            return False
        source_path = (Path(prototype_root) / "shells/linux/tedcub_linux_shell.py").resolve()
        if current_path == source_path:
            return False
        current = current_path.read_text(encoding="utf-8")
        source = source_path.read_text(encoding="utf-8")
    except (OSError, RuntimeError, ValueError):
        return False
    metadata_line = re.compile(r"(?m)^APP_(?:VERSION|BUILD)[ \t]*=(?!=)[^\n]*\n?")
    return metadata_line.sub("", current) != metadata_line.sub("", source)


def get_log_dir() -> Path:
    state_home = os.environ.get("XDG_STATE_HOME", "").strip()
    if state_home:
        base = Path(state_home)
    else:
        base = Path.home() / ".local" / "state"
    log_dir = base / "tedcub" / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    return log_dir


def log_shell(message: str) -> None:
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    line = f"[{ts}] {message}\n"
    try:
        with (get_log_dir() / "shell.log").open("a", encoding="utf-8") as fh:
            fh.write(line)
    except Exception:
        pass


def has_server_entry(path: Path) -> bool:
    return (
        (path / "packages" / "server" / "dist" / "server.mjs").is_file()
        or (path / "packages" / "server" / "src" / "index.ts").is_file()
    )


def find_prototype_root() -> str | None:
    env_root = os.environ.get("TEDCUB_PROTOTYPE_DIR", "").strip()
    if env_root:
        candidate = Path(env_root).expanduser().resolve()
        if has_server_entry(candidate):
            return str(candidate)

    script_dir = Path(__file__).resolve().parent
    candidates = [
        script_dir / "app",
        script_dir,
        script_dir.parent,
        script_dir.parent.parent,
        script_dir.parent.parent.parent,
        Path.cwd(),
    ]
    for cand in candidates:
        resolved = cand.resolve()
        if has_server_entry(resolved):
            return str(resolved)
    return None


def find_node_binary() -> str | None:
    env_node = os.environ.get("TEDCUB_NODE_BIN", "").strip()
    if env_node and os.path.isfile(env_node) and os.access(env_node, os.X_OK):
        return env_node

    which_node = shutil.which("node")
    if which_node:
        return which_node

    home = Path.home()
    fallbacks = [
        home / ".volta" / "bin" / "node",
        home / ".local" / "bin" / "node",
        Path("/usr/local/bin/node"),
        Path("/usr/bin/node"),
    ]
    for fb in fallbacks:
        if fb.is_file() and os.access(fb, os.X_OK):
            return str(fb)
    return None


def resolve_data_dir(prototype_root: str) -> str:
    env_data = os.environ.get("TEDCUB_DATA_DIR", "").strip()
    if env_data:
        target = Path(env_data).expanduser().resolve()
        target.mkdir(parents=True, exist_ok=True)
        return str(target)

    sibling_data = Path(prototype_root).resolve().parent / "data"
    if sibling_data.is_dir():
        return str(sibling_data)

    xdg_data = os.environ.get("XDG_DATA_HOME", "").strip()
    base = Path(xdg_data) if xdg_data else (Path.home() / ".local" / "share")
    target = base / "tedcub" / "data"
    target.mkdir(parents=True, exist_ok=True)
    return str(target)


def read_file_tail(file_path: Path, max_chars: int = 1200) -> str:
    try:
        if not file_path.is_file():
            return ""
        text = file_path.read_text(encoding="utf-8", errors="replace")
        return text[-max_chars:] if len(text) > max_chars else text
    except Exception:
        return ""


def infer_mime_type(file_path: Path, is_dir: bool) -> str:
    if is_dir:
        return "inode/directory"
    guessed, _ = mimetypes.guess_type(str(file_path))
    if guessed:
        return guessed
    ext = file_path.suffix.lstrip(".").lower()
    if ext in {"md", "markdown"}:
        return "text/markdown"
    if ext in {"ts", "tsx", "mts", "cts"}:
        return "text/typescript"
    return "application/octet-stream"


def build_local_path_items(raw_paths: list[str], limit: int = 12) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in raw_paths:
        if not raw or not raw.strip():
            continue
        try:
            full = str(Path(raw.strip()).resolve())
        except Exception:
            continue
        if full in seen:
            continue
        p = Path(full)
        is_dir = p.is_dir()
        is_file = not is_dir and p.is_file()
        if not is_dir and not is_file:
            continue
        seen.add(full)
        ext = "" if is_dir else p.suffix.lstrip(".").lower()
        kind = "folder" if is_dir else ("image" if ext in IMAGE_EXTENSIONS else "file")
        size = 0
        if is_file:
            try:
                size = p.stat().st_size
            except Exception:
                size = 0
        items.append({
            "path": full,
            "name": p.name or full,
            "kind": kind,
            "size": size,
            "mimeType": infer_mime_type(p, is_dir),
        })
        if len(items) >= limit:
            break
    return items


def reveal_in_file_manager(target_path: str) -> bool:
    if not target_path or not target_path.strip():
        return False
    p = Path(target_path.strip()).expanduser().resolve()
    if not p.exists():
        parent = p.parent
        if parent.is_dir():
            p = parent
        else:
            return False

    uri = p.as_uri()
    if shutil.which("gdbus"):
        try:
            subprocess.Popen(
                [
                    "gdbus",
                    "call",
                    "--session",
                    "--dest",
                    "org.freedesktop.FileManager1",
                    "--object-path",
                    "/org/freedesktop/FileManager1",
                    "--method",
                    "org.freedesktop.FileManager1.ShowItems",
                    f"['{uri}']",
                    "",
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            return True
        except Exception:
            pass

    target_dir = p if p.is_dir() else p.parent
    try:
        Gio.AppInfo.launch_default_for_uri(target_dir.as_uri(), None)
        return True
    except Exception:
        if shutil.which("xdg-open"):
            try:
                subprocess.Popen(
                    ["xdg-open", str(target_dir)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                return True
            except Exception:
                return False
    return False


def _child_preexec() -> None:
    os.setsid()
    try:
        libc = ctypes.CDLL("libc.so.6")
        libc.prctl(1, signal.SIGTERM)
    except Exception:
        pass


class TedcubLinuxShell:
    def __init__(self, port: int) -> None:
        self.port = port
        self.prototype_root = find_prototype_root()
        self.app_version, self.app_build = resolve_app_version_build(self.prototype_root)
        self.app_path = str(Path(__file__).resolve())
        log_shell(f"Linux shell entry={self.app_path} v{self.app_version} (build {self.app_build})")
        if is_stale_dist_shell(self.app_path, self.prototype_root):
            log_shell("WARNING: Dist Linux shell differs from source. Run bash shells/linux/build-app.sh --skip-js")
        self.is_dev_mode = bool(
            self.prototype_root
            and (Path(self.prototype_root) / "packages" / "server" / "src" / "index.ts").is_file()
        )
        self.health_url = f"http://127.0.0.1:{self.port}/api/health"
        self.target_url = (
            os.environ.get("TEDCUB_APP_URL", "").strip()
            or f"http://127.0.0.1:{self.port}/"
        )
        self.spawned_proc: subprocess.Popen[Any] | None = None
        self.core_log_handle: Any = None
        self.is_closing = False
        self.boot_generation = 0
        self.appearance_mode = "system"
        self.gnome_settings: Gio.Settings | None = None
        self.last_system_appearance = self.detect_system_appearance()
        self._pending_web_recovery = False
        self._web_crash_times: list[float] = []
        self._pending_recovery_url: str | None = None
        self._showing_splash = False

        self.window = Gtk.Window(title="Tedcub")
        self.window.set_default_size(1220, 820)
        self.window.set_size_request(880, 600)
        self.window.set_position(Gtk.WindowPosition.CENTER)
        self.window.set_wmclass("Tedcub", "Tedcub")
        self._load_window_icon()
        self._apply_gtk_theme(self.last_system_appearance)
        self._watch_system_appearance()

        self.ucm, self.webview = self._create_webview()
        self.window.add(self.webview)
        self.window.connect("delete-event", self._on_window_delete)
        self.window.connect("key-press-event", self._on_key_press)

        GLib.timeout_add(300, self._poll_core_process)

    def _create_webview(self) -> tuple[Any, Any]:
        ucm = WebKit2.UserContentManager()
        ucm.register_script_message_handler("tedcubBridge")
        ucm.connect("script-message-received::tedcubBridge", self._on_script_message)
        self._install_bridge_user_script(ucm)

        webview = WebKit2.WebView.new_with_user_content_manager(ucm)
        settings = webview.get_settings()
        settings.set_enable_javascript(True)
        settings.set_enable_webgl(True)
        settings.set_enable_webaudio(True)
        settings.set_javascript_can_access_clipboard(True)
        settings.set_enable_media_stream(True)
        settings.set_media_playback_requires_user_gesture(False)
        if os.environ.get("TEDCUB_DEVTOOLS") == "1":
            settings.set_enable_developer_extras(True)

        webview.connect("decide-policy", self._on_decide_policy)
        webview.connect("create", self._on_create_webview)
        webview.connect("load-changed", self._on_load_changed)
        webview.connect("load-failed", self._on_load_failed)
        webview.connect("web-process-terminated", self._on_web_process_terminated)
        return ucm, webview

    def _load_window_icon(self) -> None:
        script_dir = Path(__file__).resolve().parent
        candidates = [
            script_dir / "tedcub-icon.png",
            script_dir.parent.parent / "packages" / "web-chat" / "public" / "pwa-icon-512.png",
            script_dir.parent.parent / "docs" / "assets" / "tedcub-icon.png",
        ]
        if self.prototype_root:
            root = Path(self.prototype_root)
            candidates.append(root / "packages" / "web-chat" / "public" / "pwa-icon-512.png")
            candidates.append(root / "docs" / "assets" / "tedcub-icon.png")
        for icon_path in candidates:
            if icon_path.is_file():
                try:
                    pixbuf = GdkPixbuf.Pixbuf.new_from_file(str(icon_path))
                    self.window.set_icon(pixbuf)
                    return
                except Exception:
                    continue

    def detect_system_appearance(self) -> str:
        try:
            schema_source = Gio.SettingsSchemaSource.get_default()
            if schema_source and schema_source.lookup("org.gnome.desktop.interface", True):
                gs = Gio.Settings.new("org.gnome.desktop.interface")
                scheme = gs.get_string("color-scheme")
                if "dark" in scheme.lower():
                    return "dark"
                if "light" in scheme.lower():
                    return "light"
                gtk_theme = gs.get_string("gtk-theme")
                if gtk_theme.lower().endswith("-dark"):
                    return "dark"
        except Exception:
            pass
        gtk_settings = Gtk.Settings.get_default()
        if gtk_settings:
            try:
                if gtk_settings.get_property("gtk-application-prefer-dark-theme"):
                    return "dark"
                theme_name = str(gtk_settings.get_property("gtk-theme-name") or "").lower()
                if theme_name.endswith("-dark"):
                    return "dark"
            except Exception:
                pass
        return "light"

    def _watch_system_appearance(self) -> None:
        try:
            schema_source = Gio.SettingsSchemaSource.get_default()
            if schema_source and schema_source.lookup("org.gnome.desktop.interface", True):
                self.gnome_settings = Gio.Settings.new("org.gnome.desktop.interface")
                self.gnome_settings.connect("changed::color-scheme", self._on_gsettings_changed)
                self.gnome_settings.connect("changed::gtk-theme", self._on_gsettings_changed)
        except Exception:
            self.gnome_settings = None

    def _on_gsettings_changed(self, *_args: Any) -> None:
        if self.appearance_mode != "system":
            return
        resolved = self.detect_system_appearance()
        self.last_system_appearance = resolved
        self._apply_gtk_theme(resolved)
        self._push_appearance_to_web(resolved)

    def _apply_gtk_theme(self, resolved: str) -> None:
        gtk_settings = Gtk.Settings.get_default()
        if gtk_settings:
            try:
                gtk_settings.set_property("gtk-application-prefer-dark-theme", resolved == "dark")
            except Exception:
                pass

    def _push_appearance_to_web(self, resolved: str) -> None:
        js = (
            f"document.documentElement.dataset.tedcubSystemAppearance = {json.dumps(resolved)};"
        )
        self._eval_js(js)

    def _install_bridge_user_script(self, ucm: Any | None = None) -> None:
        target_ucm = ucm if ucm is not None else self.ucm
        appearance_json = json.dumps(self.last_system_appearance)
        source = f"""(() => {{
  const pending = new Map();
  let seq = 1;
  window.__tedcubBridgeResolve = (id, ok, payload) => {{
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (ok) entry.resolve(payload);
    else entry.reject(new Error(String(payload || 'Native shell call failed')));
  }};
  const invoke = (method, args = {{}}) => new Promise((resolve, reject) => {{
    const id = seq++;
    pending.set(id, {{ resolve, reject }});
    try {{
      window.webkit.messageHandlers.tedcubBridge.postMessage(JSON.stringify({{ id, method, args }}));
    }} catch (err) {{
      pending.delete(id);
      reject(err);
    }}
  }});
  document.documentElement.dataset.tedcubShell = 'linux';
  document.documentElement.dataset.tedcubSystemAppearance = {appearance_json};
  window.TedcubNativeShell = {{
    getShellInfo: () => invoke('getShellInfo'),
    pickDirectory: (prompt) => invoke('pickDirectory', {{ prompt: prompt || '' }}),
    pickLocalPaths: (prompt) => invoke('pickLocalPaths', {{ prompt: prompt || '' }}),
    checkOsPermissions: () => invoke('checkOsPermissions'),
    requestFolderPermissions: () => invoke('requestFolderPermissions'),
    openPermissionAssistant: (pane) => invoke('openPermissionAssistant', {{ pane: pane || 'full_disk_access' }}),
    guideFullDiskAccess: () => invoke('guideFullDiskAccess'),
    installToApplications: (relaunch) => invoke('installToApplications', {{ relaunch: Boolean(relaunch) }}),
    openSystemPrivacy: (pane) => invoke('openSystemPrivacy', {{ pane }}),
    revealInFileManager: (targetPath) => invoke('revealInFileManager', {{ targetPath }}),
    revealAppBundle: () => invoke('revealAppBundle'),
    getSystemAppearance: () => invoke('getSystemAppearance'),
    setAppearance: (mode) => invoke('setAppearance', {{ mode: mode || 'system' }}),
    reloadApp: () => invoke('reloadApp'),
    playNotificationSound: (payload) => invoke('playNotificationSound', payload || {{}}),
  }};
}})();"""
        script = WebKit2.UserScript(
            source,
            WebKit2.UserContentInjectedFrames.TOP_FRAME,
            WebKit2.UserScriptInjectionTime.START,
            None,
            None,
        )
        target_ucm.add_script(script)

    def _eval_js(self, js: str) -> None:
        try:
            self.webview.evaluate_javascript(js, -1, None, None, None, None, None)
        except Exception:
            pass

    def _resolve_bridge(self, req_id: int, ok: bool, payload: Any) -> None:
        payload_json = json.dumps(payload, ensure_ascii=False)
        ok_js = "true" if ok else "false"
        self._eval_js(f"window.__tedcubBridgeResolve({req_id}, {ok_js}, {payload_json});")

    def _on_script_message(self, _ucm: Any, message: Any) -> None:
        try:
            raw = message.get_js_value().to_string()
            data = json.loads(raw)
        except Exception as exc:
            log_shell(f"Invalid bridge payload: {exc}")
            return
        req_id = int(data.get("id", 0))
        method = str(data.get("method", ""))
        args = data.get("args") if isinstance(data.get("args"), dict) else {}
        self._handle_bridge_invoke(req_id, method, args)

    def _handle_bridge_invoke(self, req_id: int, method: str, args: dict[str, Any]) -> None:
        try:
            if method == "getShellInfo":
                self._resolve_bridge(
                    req_id,
                    True,
                    {
                        "platform": "linux",
                        "isNativeDesktop": True,
                        "framelessTitlebar": False,
                        "appVersion": self.app_version,
                        "appBuild": self.app_build,
                        "shellVersion": self.app_version,
                        "shellBuild": self.app_build,
                        "isDevMode": self.is_dev_mode,
                        "appPath": self.app_path,
                    },
                )
                return

            if method == "pickDirectory":
                prompt = str(args.get("prompt") or "选择工作目录")
                dlg = Gtk.FileChooserDialog(
                    title=prompt,
                    parent=self.window,
                    action=Gtk.FileChooserAction.SELECT_FOLDER,
                )
                dlg.add_buttons(
                    Gtk.STOCK_CANCEL,
                    Gtk.ResponseType.CANCEL,
                    Gtk.STOCK_OPEN,
                    Gtk.ResponseType.OK,
                )
                dlg.set_create_folders(True)
                resp = dlg.run()
                selected = dlg.get_filename() if resp == Gtk.ResponseType.OK else None
                dlg.destroy()
                self._resolve_bridge(req_id, True, selected)
                return

            if method == "pickLocalPaths":
                prompt = str(args.get("prompt") or "选择本地文件")
                dlg = Gtk.FileChooserDialog(
                    title=prompt,
                    parent=self.window,
                    action=Gtk.FileChooserAction.OPEN,
                )
                dlg.add_buttons(
                    Gtk.STOCK_CANCEL,
                    Gtk.ResponseType.CANCEL,
                    Gtk.STOCK_OPEN,
                    Gtk.ResponseType.OK,
                )
                dlg.set_select_multiple(True)
                resp = dlg.run()
                files = dlg.get_filenames() if resp == Gtk.ResponseType.OK else []
                dlg.destroy()
                self._resolve_bridge(req_id, True, build_local_path_items(files or [], 12))
                return

            if method in {"checkOsPermissions", "requestFolderPermissions"}:
                self._resolve_bridge(req_id, True, [])
                return

            if method in {"openPermissionAssistant", "guideFullDiskAccess"}:
                self._resolve_bridge(
                    req_id,
                    True,
                    {
                        "openedSettings": False,
                        "revealedApp": False,
                        "appPath": self.app_path,
                    },
                )
                return

            if method == "installToApplications":
                self._resolve_bridge(
                    req_id,
                    True,
                    {
                        "ok": False,
                        "targetPath": self.app_path,
                        "relaunched": False,
                        "error": "Linux 桌面壳可直接使用 dist/linux/Tedcub 或桌面快捷方式运行，无需安装到 macOS 应用程序目录。",
                    },
                )
                return

            if method == "openSystemPrivacy":
                self._resolve_bridge(req_id, True, False)
                return

            if method == "revealInFileManager":
                target_path = str(args.get("targetPath") or "")
                self._resolve_bridge(req_id, True, reveal_in_file_manager(target_path))
                return

            if method == "revealAppBundle":
                self._resolve_bridge(req_id, True, reveal_in_file_manager(self.app_path))
                return

            if method == "getSystemAppearance":
                resolved = self.detect_system_appearance()
                self.last_system_appearance = resolved
                self._resolve_bridge(req_id, True, resolved)
                return

            if method == "setAppearance":
                mode = str(args.get("mode") or "system")
                if mode not in {"light", "dark"}:
                    mode = "system"
                self.appearance_mode = mode
                resolved = self.detect_system_appearance() if mode == "system" else mode
                self.last_system_appearance = resolved
                self._apply_gtk_theme(resolved)
                self._push_appearance_to_web(resolved)
                self._resolve_bridge(req_id, True, resolved)
                return

            if method == "reloadApp":
                self.webview.reload_bypass_cache()
                self._resolve_bridge(req_id, True, True)
                return

            if method == "playNotificationSound":
                self._resolve_bridge(req_id, True, False)
                return

            self._resolve_bridge(req_id, False, f"Unsupported bridge method: {method}")
        except Exception as exc:
            self._resolve_bridge(req_id, False, str(exc))

    @staticmethod
    def _http_destination(uri: str) -> tuple[tuple[str, str, int], str] | None:
        if not uri or any(char.isspace() or ord(char) < 32 or char == "\\" for char in uri):
            return None
        try:
            parsed = urllib.parse.urlsplit(uri)
            if parsed.scheme not in {"http", "https"} or not parsed.hostname or "@" in parsed.netloc:
                return None
            port = parsed.port
        except ValueError:
            return None
        if port is None:
            port = 443 if parsed.scheme == "https" else 80
        return (parsed.scheme, parsed.hostname, port), parsed.path or "/"

    @staticmethod
    def _is_attachment_path(path: str) -> bool:
        return path == "/api/artifacts/raw" or path.startswith("/api/uploads/")

    def _is_app_entry_uri(self, uri: str) -> bool:
        destination = self._http_destination(uri)
        target = self._http_destination(self.target_url)
        if destination is None or target is None:
            return False
        origin, path = destination
        target_origin, target_path = target
        return (
            origin == target_origin
            and not path.startswith("/api/")
            and path in {"/", "/index.html", target_path}
        )

    def _open_external_uri(self, uri: str) -> None:
        try:
            Gio.AppInfo.launch_default_for_uri(uri, None)
        except Exception:
            if shutil.which("xdg-open"):
                try:
                    subprocess.Popen(
                        ["xdg-open", uri],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                except Exception:
                    pass

    def _on_decide_policy(self, _wv: Any, decision: Any, decision_type: Any) -> bool:
        types = WebKit2.PolicyDecisionType
        if decision_type == types.RESPONSE:
            req = decision.get_request()
            uri = req.get_uri() if req else ""
            is_main_resource = getattr(decision, "is_main_frame_main_resource", None)
            if is_main_resource is None:
                # Older WebKit cannot prove that an attachment is embedded.
                destination = self._http_destination(uri)
                if destination is None or not self._is_attachment_path(destination[1]):
                    return False
            elif (
                not is_main_resource()
                or self._is_app_entry_uri(uri)
                or (uri == SPLASH_URI and self._showing_splash)
            ):
                return False
            decision.ignore()
            return True
        if decision_type not in (types.NAVIGATION_ACTION, types.NEW_WINDOW_ACTION):
            return False

        nav_action = decision.get_navigation_action()
        req = nav_action.get_request() if nav_action else None
        uri = req.get_uri() if req else ""
        if decision_type == types.NEW_WINDOW_ACTION:
            decision.ignore()
            self._open_external_http_uri(uri)
            return True
        if uri == RETRY_URI and self._showing_splash:
            decision.ignore()
            self.start()
            return True
        if self._is_app_entry_uri(uri) or (uri == SPLASH_URI and self._showing_splash):
            return False

        destination = self._http_destination(uri)
        target = self._http_destination(self.target_url)
        if (
            destination is not None
            and target is not None
            and destination[0] == target[0]
            and self._is_attachment_path(destination[1])
            and hasattr(WebKit2.ResponsePolicyDecision, "is_main_frame_main_resource")
        ):
            # Navigation policy also runs for iframes. Check the frame at response time.
            return False
        decision.ignore()
        self._open_external_http_uri(uri)
        return True

    def _open_external_http_uri(self, uri: str) -> None:
        destination = self._http_destination(uri)
        target = self._http_destination(self.target_url)
        if destination is not None and (target is None or destination[0] != target[0]):
            self._open_external_uri(uri)

    def _on_create_webview(self, _wv: Any, nav_action: Any) -> Any:
        req = nav_action.get_request() if nav_action else None
        uri = req.get_uri() if req else ""
        self._open_external_http_uri(uri)
        return None

    def _on_load_changed(self, wv: Any, load_event: Any) -> None:
        if wv is not self.webview:
            return
        if load_event == WebKit2.LoadEvent.COMMITTED and self._is_app_entry_uri(wv.get_uri()):
            self._showing_splash = False
        if load_event == WebKit2.LoadEvent.FINISHED:
            self._push_appearance_to_web(self.last_system_appearance)
            self._restore_webview_focus()

    def _restore_webview_focus(self) -> None:
        if self.is_closing:
            return
        try:
            self.webview.grab_focus()
        except Exception:
            pass

    def _replace_webview(self) -> None:
        old_wv = self.webview
        old_ucm = self.ucm
        try:
            old_ucm.unregister_script_message_handler("tedcubBridge")
        except Exception:
            pass
        try:
            self.window.remove(old_wv)
        except Exception:
            pass
        try:
            old_wv.destroy()
        except Exception:
            pass
        self.ucm, self.webview = self._create_webview()
        self.window.add(self.webview)
        self.webview.show()
        self._restore_webview_focus()

    def _on_load_failed(self, wv: Any, _event: Any, failing_uri: str, error: Any) -> bool:
        if wv is not self.webview:
            return True
        if failing_uri == RETRY_URI or error.matches(
            WebKit2.policy_error_quark(),
            WebKit2.PolicyError.FRAME_LOAD_INTERRUPTED_BY_POLICY_CHANGE,
        ):
            return True
        if not self._is_app_entry_uri(failing_uri):
            return False
        log_shell(f"Load failed for {failing_uri}: {error}")
        self.show_splash(
            "无法连接 Tedcub 本地核心",
            "Failed to connect to local Tedcub core",
            f"{error}\n\n日志文件：{get_log_dir() / 'core.log'}",
            show_retry=True,
        )
        return True

    def _on_web_process_terminated(self, wv: Any, reason: Any) -> None:
        if self.is_closing or wv is not self.webview:
            return
        now = time.monotonic()
        self._web_crash_times = [t for t in self._web_crash_times if now - t < 15.0]
        self._web_crash_times.append(now)
        current_uri = ""
        try:
            current_uri = wv.get_uri() or ""
        except Exception:
            current_uri = ""
        if self._is_app_entry_uri(current_uri):
            self._pending_recovery_url = current_uri
        else:
            self._pending_recovery_url = self.target_url
        log_shell(
            f"WebKit2 web process terminated: {reason} "
            f"(recent={len(self._web_crash_times)}/15s); recreating WebView."
        )
        if self._pending_web_recovery:
            return
        self._pending_web_recovery = True
        GLib.timeout_add(300, self._reload_once)

    def _reload_once(self) -> bool:
        self._pending_web_recovery = False
        if self.is_closing:
            return False
        reload_url = self._pending_recovery_url or self.target_url
        self._pending_recovery_url = None
        # Recreate WebKitWebView on web-process termination so GTK3 + Wayland/fcitx5
        # rebind GtkIMMulticontext and focus-in state cleanly (prevents dead keyboard input).
        self._replace_webview()
        if len(self._web_crash_times) >= 5:
            self._web_crash_times.clear()
            self.show_splash(
                "界面渲染进程连续异常退出",
                "WebKit web process terminated repeatedly",
                f"为避免持续闪烁循环已暂停自动重载，请点击重试。\n\n日志文件：{get_log_dir() / 'shell.log'}",
                show_retry=True,
            )
            return False
        self.webview.load_uri(reload_url)
        return False

    def _on_key_press(self, _widget: Any, event: Any) -> bool:
        ctrl = bool(event.state & Gdk.ModifierType.CONTROL_MASK)
        shift = bool(event.state & Gdk.ModifierType.SHIFT_MASK)
        key = Gdk.keyval_name(event.keyval) or ""
        if (ctrl and key.lower() == "r") or key == "F5":
            self.webview.reload_bypass_cache()
            return True
        if key == "F12" or (ctrl and shift and key.lower() == "i"):
            if os.environ.get("TEDCUB_DEVTOOLS") == "1":
                self.webview.get_inspector().show()
                return True
        if ctrl and key.lower() == "q":
            self.shutdown()
            return True
        return False

    def show_splash(
        self,
        title_zh: str,
        title_en: str,
        detail: str = "",
        show_retry: bool = False,
    ) -> None:
        dark = self.last_system_appearance == "dark"
        bg = "#14161b" if dark else "#f5f6f8"
        fg = "#e5e7eb" if dark else "#111827"
        sub = "#9ca3af" if dark else "#6b7280"
        card_bg = "#1f2430" if dark else "#eef0f4"
        err_fg = "#fca5a5" if dark else "#b91c1c"
        detail_html = (
            f"<pre style='margin-top:16px;padding:12px 16px;border-radius:10px;"
            f"background:{card_bg};color:{err_fg};font-size:12px;max-width:640px;"
            f"white-space:pre-wrap;text-align:left;'>{html.escape(detail)}</pre>"
            if detail
            else ""
        )
        retry_html = (
            "<div style='margin-top:18px;'>"
            f"<a href='{RETRY_URI}' style='display:inline-block;padding:8px 16px;"
            "border-radius:9px;background:#0ea5e9;color:#fff;text-decoration:none;"
            "font-size:13px;font-weight:500;'>重试连接</a></div>"
            if show_retry
            else ""
        )
        page = (
            "<!doctype html><html><head><meta charset='utf-8'><style>"
            f"body{{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;"
            f"font-family:system-ui,'Noto Sans CJK SC',sans-serif;background:{bg};color:{fg};}}"
            ".box{text-align:center;padding:24px;}"
            ".dot{width:42px;height:42px;margin:0 auto 16px;border-radius:12px;"
            "background:linear-gradient(135deg,#10b981,#0ea5e9);"
            "box-shadow:0 8px 24px rgba(14,165,233,0.28);}"
            "h2{margin:0 0 6px;font-size:16px;font-weight:600;}"
            f"p{{margin:0;font-size:13px;color:{sub};}}"
            "</style></head><body><div class='box'><div class='dot'></div>"
            f"<h2>{html.escape(title_zh)}</h2>"
            f"<p>{html.escape(title_en)}</p>"
            f"{detail_html}{retry_html}</div></body></html>"
        )
        self._showing_splash = True
        self.webview.load_html(page, None)

    def _is_core_healthy(self) -> bool:
        try:
            req = urllib.request.Request(self.health_url, method="GET")
            with urllib.request.urlopen(req, timeout=1.2) as resp:
                return 200 <= resp.status < 300
        except (urllib.error.URLError, OSError, ValueError):
            return False

    def _spawn_core_on_main_thread(self) -> tuple[bool, str]:
        if self.spawned_proc and self.spawned_proc.poll() is None:
            return True, ""

        if not self.prototype_root:
            return False, "未找到 Tedcub 核心目录（packages/server/dist/server.mjs）。请先运行 npm run build:server 与 npm run build:web。"

        node_bin = find_node_binary()
        if not node_bin:
            return False, "未检测到 Node.js 22+（node）。请先安装 Node.js 22 或更高版本并确保已加入 PATH。"

        root = Path(self.prototype_root)
        server_dist = root / "packages" / "server" / "dist" / "server.mjs"
        tsx_cli = root / "node_modules" / "tsx" / "dist" / "cli.mjs"
        server_src = root / "packages" / "server" / "src" / "index.ts"

        if server_dist.is_file():
            cmd = [node_bin, str(server_dist)]
        elif tsx_cli.is_file() and server_src.is_file():
            cmd = [node_bin, str(tsx_cli), str(server_src)]
        else:
            return False, "未找到可用的服务入口文件（server.mjs 或 index.ts）。"

        data_dir = resolve_data_dir(self.prototype_root)
        env = os.environ.copy()
        env["PORT"] = str(self.port)
        env["TEDCUB_DATA_DIR"] = data_dir
        env["TEDCUB_SHELL_SUPERVISED"] = "1"
        if not env.get("TEDCUB_USER_DOCUMENTS_DIR", "").strip():
            docs = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOCUMENTS)
            if not docs:
                docs = str(Path.home() / "Documents")
            env["TEDCUB_USER_DOCUMENTS_DIR"] = docs

        core_log_path = get_log_dir() / "core.log"
        try:
            if self.core_log_handle:
                try:
                    self.core_log_handle.close()
                except Exception:
                    pass
            self.core_log_handle = core_log_path.open("a", encoding="utf-8")
            self.core_log_handle.write(
                f"\n[Tedcub Linux Shell] Starting core server on port {self.port} at {time.strftime('%Y-%m-%d %H:%M:%S')}\n"
            )
            self.core_log_handle.flush()

            self.spawned_proc = subprocess.Popen(
                cmd,
                cwd=self.prototype_root,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=self.core_log_handle,
                stderr=subprocess.STDOUT,
                preexec_fn=_child_preexec,
                close_fds=True,
            )
            log_shell(f"Spawned core PID={self.spawned_proc.pid} on port={self.port} dataDir={data_dir}")
            return True, ""
        except Exception as exc:
            return False, f"启动 Node.js 核心服务失败：{exc}"

    def _poll_core_process(self) -> bool:
        if self.is_closing:
            return False
        proc = self.spawned_proc
        if proc is None:
            return True
        rc = proc.poll()
        if rc is None:
            return True

        self.spawned_proc = None
        if rc == CORE_RESTART_EXIT_CODE and not self.is_closing:
            log_shell("Core requested self-restart (exit 75); respawning.")
            self.show_splash(
                "内核已更新，正在重启本地核心服务…",
                "Core updated, restarting local server...",
            )
            GLib.timeout_add(800, self._respawn_after_exit75)
        elif not self.is_closing:
            log_shell(f"Core exited unexpectedly with code {rc}")
        return True

    def _respawn_after_exit75(self) -> bool:
        if not self.is_closing:
            self.start()
        return False

    def start(self) -> None:
        self.boot_generation += 1
        gen = self.boot_generation
        self.show_splash(
            "正在启动 Tedcub 本地核心服务…",
            f"Starting Tedcub local core on port {self.port}...",
        )

        def worker() -> None:
            if self._is_core_healthy():
                GLib.idle_add(self._on_core_ready, gen)
                return

            spawn_done = threading.Event()
            spawn_result: dict[str, Any] = {"ok": False, "err": ""}

            def do_spawn() -> bool:
                if self.is_closing or gen != self.boot_generation:
                    spawn_done.set()
                    return False
                ok, err = self._spawn_core_on_main_thread()
                spawn_result["ok"] = ok
                spawn_result["err"] = err
                spawn_done.set()
                return False

            GLib.idle_add(do_spawn)
            spawn_done.wait(timeout=5.0)
            if not spawn_result["ok"]:
                GLib.idle_add(
                    self._on_core_failed,
                    gen,
                    "无法启动 Tedcub 本地核心服务",
                    "Failed to launch Tedcub local core server",
                    spawn_result["err"],
                )
                return

            for _ in range(60):
                if self.is_closing or gen != self.boot_generation:
                    return
                if self._is_core_healthy():
                    GLib.idle_add(self._on_core_ready, gen)
                    return
                proc = self.spawned_proc
                if proc is not None:
                    rc = proc.poll()
                    if rc is not None and rc != CORE_RESTART_EXIT_CODE:
                        tail = read_file_tail(get_log_dir() / "core.log", 1200)
                        GLib.idle_add(
                            self._on_core_failed,
                            gen,
                            f"Tedcub 核心服务提前退出 (code={rc})",
                            "Tedcub core server exited unexpectedly",
                            tail or f"日志路径：{get_log_dir() / 'core.log'}",
                        )
                        return
                time.sleep(0.25)

            GLib.idle_add(
                self._on_core_failed,
                gen,
                "等待 Tedcub 本地核心服务超时",
                f"Timed out waiting for http://127.0.0.1:{self.port}",
                f"请检查日志文件：{get_log_dir() / 'core.log'}",
            )

        threading.Thread(target=worker, daemon=True).start()

    def _on_core_ready(self, gen: int) -> bool:
        if not self.is_closing and gen == self.boot_generation:
            log_shell(f"Core healthy; loading {self.target_url}")
            self.webview.load_uri(self.target_url)
        return False

    def _on_core_failed(self, gen: int, title_zh: str, title_en: str, detail: str) -> bool:
        if not self.is_closing and gen == self.boot_generation:
            self.show_splash(title_zh, title_en, detail, show_retry=True)
        return False

    def terminate_spawned_server(self) -> None:
        proc = self.spawned_proc
        self.spawned_proc = None
        if proc is not None:
            try:
                if proc.poll() is None:
                    try:
                        os.killpg(proc.pid, signal.SIGTERM)
                    except ProcessLookupError:
                        pass
                    try:
                        proc.wait(timeout=2.5)
                    except subprocess.TimeoutExpired:
                        try:
                            os.killpg(proc.pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
            except Exception as exc:
                log_shell(f"Error terminating core server: {exc}")
        if self.core_log_handle:
            try:
                self.core_log_handle.close()
            except Exception:
                pass
            self.core_log_handle = None

    def _on_window_delete(self, *_args: Any) -> bool:
        self.is_closing = True
        self.terminate_spawned_server()
        Gtk.main_quit()
        return False

    def shutdown(self) -> None:
        if not self.is_closing:
            self.is_closing = True
            self.terminate_spawned_server()
            self.window.destroy()
            Gtk.main_quit()

    def run(self) -> None:
        self.window.show_all()
        self.start()
        Gtk.main()


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Tedcub Linux Native Desktop Shell")
    parser.add_argument(
        "--port",
        type=int,
        default=int(os.environ.get("PORT", str(DEFAULT_PORT))),
        help="Local Tedcub core port (default: 3789 or $PORT)",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    GLib.set_prgname("Tedcub")
    GLib.set_application_name("Tedcub")
    shell = TedcubLinuxShell(port=args.port)

    def _handle_sig(_signum: int, _frame: Any) -> None:
        GLib.idle_add(shell.shutdown)

    signal.signal(signal.SIGINT, _handle_sig)
    signal.signal(signal.SIGTERM, _handle_sig)

    shell.run()
    return 0


if __name__ == "__main__":
    sys.exit(main())
