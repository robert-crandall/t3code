#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.local/share/mise/shims:$HOME/.vite-plus/bin:$HOME/.local/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd -P)"

STAGE_FROM=""
SKIP_RETAIN_PREVIOUS=0
POSITIONAL=()
while (($# > 0)); do
  case "$1" in
    --stage-from)
      if (($# < 2)) || [[ -z "${2:-}" ]]; then
        echo "[swap-linux-app] --stage-from requires a directory argument." >&2
        exit 1
      fi
      STAGE_FROM="$2"
      shift 2
      ;;
    --skip-retain-previous)
      SKIP_RETAIN_PREVIOUS=1
      shift
      ;;
    *)
      POSITIONAL+=("$1")
      shift
      ;;
  esac
done

STAGED_APP="${POSITIONAL[0]:-$HOME/.local/state/t3code-custom/staged/linux-unpacked}"
VERSION="${POSITIONAL[1]:-}"
INSTALL_PARENT="$HOME/.local/opt"
TARGET_DIR="$INSTALL_PARENT/t3code"
STATE_DIR="$HOME/.local/state/t3code-custom"
LOCK_FILE="$STATE_DIR/linux-desktop-swap.lock"
RUN_LOCK_FILE="$STATE_DIR/linux-desktop-run.lock"
SEEDED_MARKER="$STATE_DIR/linux-desktop-seeded-pure-client"
LAUNCHER_BIN="$HOME/.local/bin/t3code-desktop"
DESKTOP_FILE="$HOME/.local/share/applications/T3 Code.desktop"
ICON_SOURCE="${T3CODE_ICON_SOURCE:-$REPO_DIR/assets/prod/black-universal-1024.png}"
ICON_DIR="$HOME/.local/share/icons/hicolor/512x512/apps"

mkdir -p "$STATE_DIR"

TARGET_REGEX="$(printf '%s' "$TARGET_DIR/t3code" | sed 's/[.[\*^$()+?{|]/\\&/g')"

is_target_running() {
  pgrep -f "^${TARGET_REGEX}([[:space:]]|\$)" >/dev/null 2>&1
}

install_desktop_integration() {
  mkdir -p "$HOME/.local/bin" "$HOME/.local/share/applications" "$ICON_DIR"

  if [[ -f "$ICON_SOURCE" ]]; then
    cp "$ICON_SOURCE" "$ICON_DIR/t3code.png"
    gtk-update-icon-cache -f "$HOME/.local/share/icons/hicolor" >/dev/null 2>&1 || true
  fi

  local swap_script_q="'$(printf '%s' "$SCRIPT_DIR/swap-linux-app.sh" | sed "s/'/'\\\\''/g")'"
  local launcher_tmp="${LAUNCHER_BIN}.$$.tmp"
  {
    printf '#!/usr/bin/env sh\nSWAP_SCRIPT=%s\n' "$swap_script_q"
    cat <<'EOF_LAUNCHER'
STATE_DIR="$HOME/.local/state/t3code-custom"
RUN_LOCK="$STATE_DIR/linux-desktop-run.lock"
mkdir -p "$STATE_DIR"
if [ -d "$STATE_DIR/staged/linux-unpacked" ] && [ -x "$SWAP_SCRIPT" ]; then
  "$SWAP_SCRIPT" >/dev/null 2>&1 || true
fi
export T3CODE_DESKTOP_LAUNCHER_PATH="$HOME/.local/bin/t3code-desktop"
exec flock -s -o -- "$RUN_LOCK" sh -c '
SANDBOX_FLAG=""
if [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = "1" ] || \
   [ "$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null || echo 1)" = "0" ]; then
  SANDBOX_BIN="$HOME/.local/opt/t3code/chrome-sandbox"
  if [ ! -u "$SANDBOX_BIN" ] || [ "$(stat -c %u "$SANDBOX_BIN" 2>/dev/null || echo 1)" != "0" ]; then
    SANDBOX_FLAG="--no-sandbox"
  fi
fi
for arg in "$@"; do [ "$arg" = "--no-sandbox" ] && SANDBOX_FLAG=""; done
exec "$HOME/.local/opt/t3code/t3code" ${SANDBOX_FLAG:+"$SANDBOX_FLAG"} "$@"
' sh "$@"
EOF_LAUNCHER
  } > "$launcher_tmp"
  chmod +x "$launcher_tmp"
  mv "$launcher_tmp" "$LAUNCHER_BIN"

  local desktop_tmp="${DESKTOP_FILE}.$$.tmp"
  cat > "$desktop_tmp" <<EOF_DESKTOP
[Desktop Entry]
Version=1.0
Name=T3 Code
Comment=Desktop GUI for coding agents
Exec=$LAUNCHER_BIN %U
Icon=t3code
Terminal=false
Type=Application
Categories=Development;
MimeType=x-scheme-handler/t3code;
StartupNotify=true
StartupWMClass=com.t3tools.T3Code
EOF_DESKTOP
  chmod +x "$desktop_tmp"
  mv "$desktop_tmp" "$DESKTOP_FILE"
  update-desktop-database "$HOME/.local/share/applications" >/dev/null 2>&1 || true
}

exec 9>>"$LOCK_FILE"
flock -x 9

if [[ -n "$STAGE_FROM" ]]; then
  if [[ ! -x "$STAGE_FROM/t3code" ]]; then
    echo "[swap-linux-app] Build directory at $STAGE_FROM is missing executable t3code binary." >&2
    exit 1
  fi
  STAGE_TMP="${STAGED_APP}.tmp.$$"
  trap 'rm -rf "$STAGE_TMP"' EXIT
  mkdir -p "$(dirname "$STAGED_APP")"
  rm -rf "$STAGE_TMP"
  mv "$STAGE_FROM" "$STAGE_TMP"
  rm -rf "$STAGED_APP"
  mv "$STAGE_TMP" "$STAGED_APP"
  trap - EXIT
  if [[ -n "$VERSION" ]]; then
    printf '%s\n' "$VERSION" > "$STATE_DIR/staged-linux-desktop-version"
  fi
  if [[ "$SKIP_RETAIN_PREVIOUS" == "1" ]]; then
    : > "$STATE_DIR/staged-linux-desktop-skip-retain"
  else
    rm -f "$STATE_DIR/staged-linux-desktop-skip-retain"
  fi
fi

if [[ -z "$VERSION" && -f "$STATE_DIR/staged-linux-desktop-version" ]]; then
  VERSION="$(cat "$STATE_DIR/staged-linux-desktop-version")"
fi
if [[ "$SKIP_RETAIN_PREVIOUS" != "1" && -f "$STATE_DIR/staged-linux-desktop-skip-retain" ]]; then
  SKIP_RETAIN_PREVIOUS=1
fi

if [[ ! -d "$STAGED_APP" ]]; then
  echo "[swap-linux-app] No staged app at $STAGED_APP; nothing to swap."
  exit 0
fi

if [[ ! -x "$STAGED_APP/t3code" ]]; then
  echo "[swap-linux-app] Staged app at $STAGED_APP is missing executable t3code binary." >&2
  exit 1
fi

exec 8>>"$RUN_LOCK_FILE"
if ! flock -x -n 8 || is_target_running; then
  if [[ -x "$TARGET_DIR/t3code" ]]; then
    install_desktop_integration
  fi
  echo "[swap-linux-app] $TARGET_DIR/t3code is currently active; staged build ($VERSION) will swap on next launch."
  exit 2
fi

NEXT_DIR="$INSTALL_PARENT/.t3code.next"
PREV_DIR="$INSTALL_PARENT/.t3code.prev"
PREV_SLOT_DIR="$STATE_DIR/previous"
PREV_LINUX_DIR="$PREV_SLOT_DIR/linux-unpacked"
PREV_LINUX_OLD="$PREV_SLOT_DIR/linux-unpacked.old"
PREV_LINUX_TMP="$PREV_SLOT_DIR/.linux-unpacked.tmp.$$"
OLD_VERSION=""
if [[ -f "$STATE_DIR/installed-linux-desktop-version" ]]; then
  OLD_VERSION="$(tr -d '\r\n' < "$STATE_DIR/installed-linux-desktop-version")"
fi

mkdir -p "$INSTALL_PARENT" "$PREV_SLOT_DIR"
rm -rf "$NEXT_DIR" "$PREV_DIR" "$PREV_LINUX_TMP"
mv "$STAGED_APP" "$NEXT_DIR"

if [[ -d "$TARGET_DIR" ]]; then
  mv "$TARGET_DIR" "$PREV_DIR"
fi
if mv "$NEXT_DIR" "$TARGET_DIR"; then
  if [[ "$SKIP_RETAIN_PREVIOUS" != "1" && -d "$PREV_DIR" ]]; then
    if ! mv "$PREV_DIR" "$PREV_LINUX_TMP" 2>/dev/null; then
      cp -a "$PREV_DIR" "$PREV_LINUX_TMP"
      rm -rf "$PREV_DIR"
    fi
    rm -rf "$PREV_LINUX_OLD"
    if [[ -d "$PREV_LINUX_DIR" ]]; then
      mv "$PREV_LINUX_DIR" "$PREV_LINUX_OLD"
    fi
    if mv "$PREV_LINUX_TMP" "$PREV_LINUX_DIR"; then
      rm -rf "$PREV_LINUX_OLD"
      printf '%s\n' "${OLD_VERSION:-unknown}" > "$PREV_SLOT_DIR/linux-desktop-version"
    else
      if [[ -d "$PREV_LINUX_OLD" && ! -d "$PREV_LINUX_DIR" ]]; then
        mv "$PREV_LINUX_OLD" "$PREV_LINUX_DIR" || true
      fi
      rm -rf "$PREV_LINUX_TMP"
    fi
  else
    rm -rf "$PREV_DIR"
  fi
  rm -f "$STATE_DIR/staged-linux-desktop-version" "$STATE_DIR/staged-linux-desktop-skip-retain"
  if [[ -n "$VERSION" ]]; then
    printf '%s\n' "$VERSION" > "$STATE_DIR/installed-linux-desktop-version"
  fi
  echo "[swap-linux-app] Installed $TARGET_DIR (${VERSION:-unknown})."
else
  if [[ -d "$NEXT_DIR" && ! -d "$STAGED_APP" ]]; then
    mv "$NEXT_DIR" "$STAGED_APP" || true
  fi
  if [[ -d "$PREV_DIR" && ! -d "$TARGET_DIR" ]]; then
    mv "$PREV_DIR" "$TARGET_DIR"
  fi
  rm -rf "$PREV_LINUX_TMP"
  echo "[swap-linux-app] Failed to move $NEXT_DIR into $TARGET_DIR; restored previous app." >&2
  exit 1
fi

install_desktop_integration

# One-time pure-client default when t3code.service owns ~/.t3/userdata so the Desktop app
# does not compete for SQLite or port 3773. Only runs here (while holding the exclusive
# run lock and after verifying Desktop is stopped) so a running instance cannot overwrite it.
if [[ ! -f "$SEEDED_MARKER" && -f "$HOME/.config/systemd/user/t3code.service" ]]; then
  mkdir -p "$HOME/.t3/userdata"
  if node -e '
const fs = require("node:fs");
const pathMod = require("node:path");
const p = process.env.HOME + "/.t3/userdata/desktop-settings.json";
let targetPath = p;
try {
  targetPath = fs.realpathSync(p);
} catch {
  if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) {
    targetPath = pathMod.resolve(pathMod.dirname(p), fs.readlinkSync(p));
    fs.mkdirSync(pathMod.dirname(targetPath), { recursive: true });
  }
}
let data = {};
if (fs.existsSync(targetPath)) {
  const raw = fs.readFileSync(targetPath, "utf8").replace(/("(?:[^"\\]|\\.)*")|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (m, s) => (s ? m : " ")).replace(/("(?:[^"\\]|\\.)*")|,(\s*[}\]])/g, (m, s, b) => (s ? m : (b ?? "")));
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) process.exit(0);
  data = parsed;
}
if (typeof data.localEnvironmentEnabled === "boolean") process.exit(0);
data.localEnvironmentEnabled = false;
const tmp = `${targetPath}.${process.pid}.tmp`;
fs.writeFileSync(tmp, JSON.stringify(data) + "\n", { mode: 0o600 });
fs.renameSync(tmp, targetPath);
'; then
    : > "$SEEDED_MARKER"
  fi
fi
