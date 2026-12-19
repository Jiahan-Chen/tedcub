#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DIST_DIR="$ROOT_DIR/dist/linux"
SKIP_JS=0
LAUNCH=0

for arg in "$@"; do
  case "$arg" in
    --skip-js)
      SKIP_JS=1
      ;;
    --launch)
      LAUNCH=1
      ;;
    *)
      echo "Unknown option: $arg" >&2
      echo "Usage: bash shells/linux/build-app.sh [--skip-js] [--launch]" >&2
      exit 1
      ;;
  esac
done

command -v python3 >/dev/null 2>&1 || {
  echo "python3 is required to run Tedcub Linux desktop shell." >&2
  exit 1
}

python3 - <<'PY'
import gi
gi.require_version("Gtk", "3.0")
try:
    gi.require_version("WebKit2", "4.1")
except ValueError:
    gi.require_version("WebKit2", "4.0")
from gi.repository import Gtk, WebKit2  # noqa: F401
print(f"Verified GTK {Gtk.get_major_version()}.{Gtk.get_minor_version()} + WebKit2 {WebKit2.get_major_version()}.{WebKit2.get_minor_version()}")
PY

if [ "$SKIP_JS" -eq 0 ]; then
  echo "[1/3] Building @chat-sop/web-chat..."
  npm --prefix "$ROOT_DIR" run build:web
  echo "[2/3] Building @chat-sop/server..."
  npm --prefix "$ROOT_DIR" run build:server
else
  echo "[1-2/3] Skipping web/server JS build (--skip-js)"
fi

echo "[3/3] Assembling dist/linux/..."
rm -rf "$DIST_DIR"
mkdir -p "$DIST_DIR"

META_JSON="$(node -e "const p=require(process.argv[1]); console.log(JSON.stringify({version:p.version||'0.1.0', build:String(p.tedcubBuild||'000')}));" "$ROOT_DIR/package.json")"
APP_VERSION="$(node -e "console.log(JSON.parse(process.argv[1]).version)" "$META_JSON")"
APP_BUILD="$(node -e "console.log(JSON.parse(process.argv[1]).build)" "$META_JSON")"

python3 - "$ROOT_DIR/shells/linux/tedcub_linux_shell.py" "$DIST_DIR/tedcub_linux_shell.py" "$APP_VERSION" "$APP_BUILD" <<'PY'
import sys
from pathlib import Path

src = Path(sys.argv[1]).read_text(encoding="utf-8")
src = src.replace("__TEDCUB_VERSION__", sys.argv[3]).replace("__TEDCUB_BUILD__", sys.argv[4])
out = Path(sys.argv[2])
out.write_text(src, encoding="utf-8")
out.chmod(0o755)
PY

if [ -f "$ROOT_DIR/packages/web-chat/public/pwa-icon-512.png" ]; then
  cp "$ROOT_DIR/packages/web-chat/public/pwa-icon-512.png" "$DIST_DIR/tedcub-icon.png"
elif [ -f "$ROOT_DIR/docs/assets/tedcub-icon.png" ]; then
  cp "$ROOT_DIR/docs/assets/tedcub-icon.png" "$DIST_DIR/tedcub-icon.png"
fi

printf -v QUOTED_ROOT_DIR '%q' "$ROOT_DIR"
cat > "$DIST_DIR/Tedcub" <<EOF
#!/usr/bin/env bash
set -euo pipefail
SELF_DIR="\$(cd "\$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_PROTOTYPE_DIR=$QUOTED_ROOT_DIR
export TEDCUB_PROTOTYPE_DIR="\${TEDCUB_PROTOTYPE_DIR:-\$DEFAULT_PROTOTYPE_DIR}"
SRC_SHELL="\$TEDCUB_PROTOTYPE_DIR/shells/linux/tedcub_linux_shell.py"
if [ "\${TEDCUB_LINUX_SHELL_USE_DIST:-0}" != "1" ] && [ -f "\$SRC_SHELL" ]; then
  exec python3 "\$SRC_SHELL" "\$@"
fi
exec python3 "\$SELF_DIR/tedcub_linux_shell.py" "\$@"
EOF
chmod +x "$DIST_DIR/Tedcub"

cat > "$DIST_DIR/start-tedcub-web.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
PORT="\${PORT:-3789}"
URL="http://127.0.0.1:\$PORT/"
echo "Starting Tedcub core server at \$URL ..."
PORT="\$PORT" node "$ROOT_DIR/packages/server/dist/server.mjs" &
SERVER_PID=\$!
trap 'kill "\$SERVER_PID" 2>/dev/null || true' EXIT INT TERM
for _ in \$(seq 1 40); do
  if curl -fsS "http://127.0.0.1:\$PORT/api/health" >/dev/null 2>&1; then
    command -v xdg-open >/dev/null 2>&1 && xdg-open "\$URL" >/dev/null 2>&1 || true
    break
  fi
  sleep 0.25
done
wait "\$SERVER_PID"
EOF
chmod +x "$DIST_DIR/start-tedcub-web.sh"

cat > "$DIST_DIR/tedcub.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Tedcub
Comment=Bring-Your-Own-AI SOP-native desktop chat OS
Exec=$DIST_DIR/Tedcub
Icon=$DIST_DIR/tedcub-icon.png
Terminal=false
Categories=Utility;Development;
StartupWMClass=Tedcub
EOF

echo "Built Linux desktop shell in $DIST_DIR (v$APP_VERSION build $APP_BUILD)"
echo "Launch: $DIST_DIR/Tedcub"

if [ "$LAUNCH" -eq 1 ]; then
  exec "$DIST_DIR/Tedcub"
fi
