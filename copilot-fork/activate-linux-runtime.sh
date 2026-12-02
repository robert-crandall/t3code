#!/usr/bin/env bash
set -euo pipefail

# Single source of truth for activating or rolling back the Linux CLI runtime
# (~/.t3/runtime/versions/<ver>, service-state.json, ~/.local/bin/t3, t3code.service).

VERSION=""
ARCHIVE=""
RESTORE_DB=0
ROLLBACK=0

while (($# > 0)); do
  case "$1" in
    --archive)
      if (($# < 2)) || [[ -z "${2:-}" ]]; then
        echo "[activate-linux-runtime] --archive requires a path." >&2
        exit 1
      fi
      ARCHIVE="$2"
      shift 2
      ;;
    --restore-db)
      RESTORE_DB=1
      shift
      ;;
    --rollback)
      ROLLBACK=1
      shift
      ;;
    --*)
      echo "[activate-linux-runtime] Unknown option: $1" >&2
      exit 1
      ;;
    *)
      if [[ -z "$VERSION" ]]; then
        VERSION="$1"
      else
        echo "[activate-linux-runtime] Unexpected argument: $1" >&2
        exit 1
      fi
      shift
      ;;
  esac
done

if [[ -z "$VERSION" ]]; then
  echo "Usage: activate-linux-runtime.sh <version> [--archive <tgz>] [--rollback] [--restore-db]" >&2
  exit 1
fi

T3CODE_HOME_DIR="${T3CODE_HOME:-$HOME/.t3}"
T3CODE_HOME_DIR="${T3CODE_HOME_DIR%/}"
STATE_DIR="${T3CODE_LINUX_STATE_DIR:-$HOME/.local/state/t3code-custom}"
BIN_DIR="${T3CODE_LINUX_BIN_DIR:-$HOME/.local/bin}"
SERVICE_UNIT="${T3CODE_LINUX_SERVICE_UNIT:-$HOME/.config/systemd/user/t3code.service}"
SERVICE_NAME="${T3CODE_LINUX_SERVICE_NAME:-t3code.service}"
RESTART_SETTLE_SECONDS="${T3CODE_LINUX_RESTART_SETTLE_SECONDS:-2}"

VERSIONS_DIR="$T3CODE_HOME_DIR/runtime/versions"
SERVICE_STATE="$T3CODE_HOME_DIR/runtime/service-state.json"
STATE_DB="$T3CODE_HOME_DIR/userdata/statev2.sqlite"
DEST_DIR="$VERSIONS_DIR/$VERSION"
PREV_ROOT="$STATE_DIR/previous"
PREV_UBUNTU_DIR="$PREV_ROOT/ubuntu"
PREV_UBUNTU_OLD="$PREV_ROOT/ubuntu.old"
PREV_UBUNTU_TMP="$PREV_ROOT/.ubuntu.tmp.$$"

mkdir -p "$VERSIONS_DIR" "$BIN_DIR" "$PREV_ROOT"

clone_file() {
  local src="$1" dst="$2"
  cp --reflink=auto -p "$src" "$dst" 2>/dev/null || cp -p "$src" "$dst"
}

read_active_version() {
  if [[ ! -f "$SERVICE_STATE" ]]; then
    return 0
  fi
  node -e '
const fs = require("node:fs");
try {
  const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  if (typeof data?.activeVersion === "string") process.stdout.write(data.activeVersion);
} catch {}
' "$SERVICE_STATE"
}

run_preflight() {
  local bin="$1" db="$2"
  if [[ ! -f "$db" ]]; then
    printf 'ready\n'
    return 0
  fi
  local out
  if ! out="$("$bin" __service-preflight --database-path "$db" --launcher-protocol 4 2>/dev/null)"; then
    printf 'error\tpreflight command failed\n'
    return 0
  fi
  node -e '
try {
  const res = JSON.parse(process.argv[1]);
  if (res?.status === "ready") process.stdout.write("ready\n");
  else if (res?.status === "blocked") process.stdout.write("blocked\t" + String(res.reason || "incompatible schema") + "\n");
  else process.stdout.write("error\tunexpected preflight payload\n");
} catch {
  process.stdout.write("error\tinvalid preflight json\n");
}
' "$out"
}

write_runtime_pointers() {
  local ver="$1"
  local dir="$VERSIONS_DIR/$ver"
  local tmp_state="${SERVICE_STATE}.tmp.$$"
  printf '{"protocol":4,"activeVersion":"%s"}\n' "$ver" > "$tmp_state"
  mv "$tmp_state" "$SERVICE_STATE"

  local tmp_bin="${BIN_DIR}/t3.tmp.$$"
  cat > "$tmp_bin" <<EOF_WRAPPER
#!/usr/bin/env sh
exec "$dir/t3" "\$@"
EOF_WRAPPER
  chmod +x "$tmp_bin"
  mv "$tmp_bin" "$BIN_DIR/t3"

  if [[ -f "$SERVICE_UNIT" ]]; then
    local tmp_unit="${SERVICE_UNIT}.tmp.$$"
    sed -E "s|^ExecStart=.*|ExecStart=$dir/t3 __service-launcher|" "$SERVICE_UNIT" > "$tmp_unit"
    mv "$tmp_unit" "$SERVICE_UNIT"
  fi
}

snapshot_live_db_to() {
  local dest_userdata="$1"
  [[ -f "$STATE_DB" ]] || return 0
  mkdir -p "$dest_userdata"
  clone_file "$STATE_DB" "$dest_userdata/statev2.sqlite"
  if [[ -f "${STATE_DB}-wal" ]]; then
    clone_file "${STATE_DB}-wal" "$dest_userdata/statev2.sqlite-wal"
  fi
}

restore_db_from() {
  local src_userdata="$1"
  if [[ ! -f "$src_userdata/statev2.sqlite" ]]; then
    echo "[activate-linux-runtime] Requested DB snapshot missing at $src_userdata/statev2.sqlite" >&2
    return 1
  fi
  mkdir -p "$(dirname "$STATE_DB")"
  if [[ -f "$STATE_DB" ]]; then
    local backup_dir="$STATE_DIR/pre-rollback-db.$(date -u '+%Y%m%dT%H%M%SZ').$$"
    snapshot_live_db_to "$backup_dir"
    local old_backups=()
    while IFS= read -r b; do
      [[ -n "$b" ]] && old_backups+=("$b")
    done < <(ls -1dt "$STATE_DIR"/pre-rollback-db.* 2>/dev/null | tail -n +3)
    if ((${#old_backups[@]} > 0)); then
      rm -rf "${old_backups[@]}"
    fi
    echo "[activate-linux-runtime] Backed up live DB to $backup_dir before restore."
  fi
  rm -f "${STATE_DB}-wal" "${STATE_DB}-shm"
  clone_file "$src_userdata/statev2.sqlite" "$STATE_DB"
  if [[ -f "$src_userdata/statev2.sqlite-wal" ]]; then
    clone_file "$src_userdata/statev2.sqlite-wal" "${STATE_DB}-wal"
  fi
}

if [[ -n "$ARCHIVE" ]]; then
  if [[ ! -f "$ARCHIVE" ]]; then
    echo "[activate-linux-runtime] Archive not found: $ARCHIVE" >&2
    exit 1
  fi
  TMP_INSTALL="$VERSIONS_DIR/.tmp-${VERSION}-$$"
  rm -rf "$TMP_INSTALL" "$DEST_DIR"
  mkdir -p "$TMP_INSTALL"
  tar -xzf "$ARCHIVE" -C "$TMP_INSTALL" --strip-components=1
  printf '%s\n' "$VERSION" > "$TMP_INSTALL/.install-complete"
  mv "$TMP_INSTALL" "$DEST_DIR"
fi

if [[ ! -f "$DEST_DIR/.install-complete" || ! -x "$DEST_DIR/t3" ]]; then
  echo "[activate-linux-runtime] Runtime $VERSION is not installed cleanly at $DEST_DIR" >&2
  exit 1
fi

OLD_VERSION="$(read_active_version)"

PREV_UBUNTU_SOURCE="$PREV_UBUNTU_DIR"
if [[ ! -d "$PREV_UBUNTU_SOURCE" && -d "$PREV_UBUNTU_OLD" ]]; then
  PREV_UBUNTU_SOURCE="$PREV_UBUNTU_OLD"
fi

if [[ "$ROLLBACK" == "1" && "$RESTORE_DB" != "1" && -f "$STATE_DB" ]]; then
  preflight_line="$(run_preflight "$DEST_DIR/t3" "$STATE_DB")"
  preflight_status="${preflight_line%%$'\t'*}"
  preflight_reason="${preflight_line#*$'\t'}"
  if [[ "$preflight_status" == "blocked" ]]; then
    swapped_at="unknown"
    if [[ -f "$PREV_UBUNTU_SOURCE/metadata.json" ]]; then
      swapped_at="$(node -e 'try{process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).swappedAt||"unknown")}catch{process.stdout.write("unknown")}' "$PREV_UBUNTU_SOURCE/metadata.json")"
    fi
    echo "[activate-linux-runtime] Refusing rollback to $VERSION without --restore-db: $preflight_reason" >&2
    echo "[activate-linux-runtime] Snapshot timestamp: $swapped_at. Re-run with --restore-db to restore the pre-upgrade DB." >&2
    exit 1
  elif [[ "$preflight_status" != "ready" ]]; then
    echo "[activate-linux-runtime] Could not verify DB compatibility for rollback to $VERSION ($preflight_reason); re-run with --restore-db if you want to restore the snapshot." >&2
    exit 1
  fi
fi

SERVICE_PRESENT=0
SERVICE_STOPPED=0
ACTIVATION_DONE=0
cleanup_on_failure() {
  rm -rf "$PREV_UBUNTU_TMP" 2>/dev/null || true
  if ((ACTIVATION_DONE == 0 && SERVICE_STOPPED == 1 && SERVICE_PRESENT == 1)); then
    echo "[activate-linux-runtime] Activation interrupted after stopping $SERVICE_NAME; attempting recovery..." >&2
    if [[ -n "$OLD_VERSION" && -f "$VERSIONS_DIR/$OLD_VERSION/.install-complete" && -x "$VERSIONS_DIR/$OLD_VERSION/t3" ]]; then
      write_runtime_pointers "$OLD_VERSION" || true
    fi
    systemctl --user daemon-reload || true
    systemctl --user reset-failed "$SERVICE_NAME" || true
    systemctl --user restart "$SERVICE_NAME" || true
  fi
}
trap cleanup_on_failure EXIT

if [[ -f "$SERVICE_UNIT" ]]; then
  SERVICE_PRESENT=1
  if systemctl --user is-active --quiet "$SERVICE_NAME"; then
    if ! systemctl --user stop "$SERVICE_NAME"; then
      echo "[activate-linux-runtime] Failed to stop $SERVICE_NAME cleanly; refusing to touch DB or runtime pointers." >&2
      exit 1
    fi
    SERVICE_STOPPED=1
  fi
fi

if [[ "$ROLLBACK" != "1" && -n "$OLD_VERSION" && "$OLD_VERSION" != "$VERSION" ]]; then
  rm -rf "$PREV_UBUNTU_TMP"
  mkdir -p "$PREV_UBUNTU_TMP"
  HAS_DB="false"
  if [[ -f "$STATE_DB" ]]; then
    snapshot_live_db_to "$PREV_UBUNTU_TMP/userdata"
    HAS_DB="true"
  fi
  printf '%s\n' "$OLD_VERSION" > "$PREV_UBUNTU_TMP/version"
  node -e '
const fs = require("node:fs");
fs.writeFileSync(process.argv[1], JSON.stringify({
  previousVersion: process.argv[2],
  replacedByVersion: process.argv[3],
  swappedAt: new Date().toISOString(),
  hasDbSnapshot: process.argv[4] === "true",
}) + "\n");
' "$PREV_UBUNTU_TMP/metadata.json" "$OLD_VERSION" "$VERSION" "$HAS_DB"

  rm -rf "$PREV_UBUNTU_OLD"
  if [[ -d "$PREV_UBUNTU_DIR" ]]; then
    mv "$PREV_UBUNTU_DIR" "$PREV_UBUNTU_OLD"
  fi
  if mv "$PREV_UBUNTU_TMP" "$PREV_UBUNTU_DIR"; then
    rm -rf "$PREV_UBUNTU_OLD"
    PREV_UBUNTU_SOURCE="$PREV_UBUNTU_DIR"
  else
    [[ -d "$PREV_UBUNTU_OLD" && ! -d "$PREV_UBUNTU_DIR" ]] && mv "$PREV_UBUNTU_OLD" "$PREV_UBUNTU_DIR" || true
    rm -rf "$PREV_UBUNTU_TMP"
  fi
fi

if [[ "$RESTORE_DB" == "1" ]]; then
  restore_db_from "$PREV_UBUNTU_SOURCE/userdata"
fi

write_runtime_pointers "$VERSION"

if ((SERVICE_PRESENT == 1)); then
  systemctl --user daemon-reload
  systemctl --user reset-failed "$SERVICE_NAME" || true
  if systemctl --user restart "$SERVICE_NAME" && sleep "$RESTART_SETTLE_SECONDS" && systemctl --user is-active --quiet "$SERVICE_NAME"; then
    ACTIVATION_DONE=1
  else
    echo "[activate-linux-runtime] $SERVICE_NAME failed to start on $VERSION!" >&2
    if [[ "$ROLLBACK" != "1" && -n "$OLD_VERSION" && "$OLD_VERSION" != "$VERSION" && -f "$VERSIONS_DIR/$OLD_VERSION/.install-complete" && -x "$VERSIONS_DIR/$OLD_VERSION/t3" ]]; then
      echo "[activate-linux-runtime] Auto-recovering Ubuntu runtime back to $OLD_VERSION..." >&2
      systemctl --user stop "$SERVICE_NAME" 2>/dev/null || true
      recover_preflight="$(run_preflight "$VERSIONS_DIR/$OLD_VERSION/t3" "$STATE_DB")"
      if [[ "${recover_preflight%%$'\t'*}" == "blocked" && -f "$PREV_UBUNTU_SOURCE/userdata/statev2.sqlite" ]]; then
        echo "[activate-linux-runtime] New build migrated DB forward; restoring pre-activation snapshot before restarting $OLD_VERSION." >&2
        restore_db_from "$PREV_UBUNTU_SOURCE/userdata" || true
      fi
      write_runtime_pointers "$OLD_VERSION"
      systemctl --user daemon-reload || true
      systemctl --user reset-failed "$SERVICE_NAME" || true
      systemctl --user restart "$SERVICE_NAME" || true
      SERVICE_STOPPED=0
    fi
    exit 1
  fi
else
  ACTIVATION_DONE=1
fi

echo "[activate-linux-runtime] Active t3 version: $("$BIN_DIR/t3" --version)"
