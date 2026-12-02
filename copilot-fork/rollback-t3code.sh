#!/usr/bin/env bash
set -euo pipefail

# One-command rollback for the custom T3 Code fork across Mac and Ubuntu.
# Invoked from anywhere via ~/.local/bin/rollback-t3code.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
STATE_DIR="${T3CODE_MAC_STATE_DIR:-$HOME/.local/state/t3code-custom}"
TARGET_APP="${T3CODE_MAC_TARGET_APP:-/Applications/T3 Code (Beta).app}"
T3CODE_HOME_DIR="${T3CODE_HOME:-$HOME/.t3}"
T3CODE_HOME_DIR="${T3CODE_HOME_DIR%/}"
STATE_DB="${T3CODE_MAC_STATE_DB:-$T3CODE_HOME_DIR/userdata/statev2.sqlite}"
UBUNTU_HOST="${T3CODE_UBUNTU_HOST:-ubuntu}"
UBUNTU_REPO="${T3CODE_UBUNTU_REPO:-/home/robert/repos/robert-crandall/t3code}"
LAUNCHD_LABEL="${T3CODE_MAC_LAUNCHD_LABEL:-com.robert-crandall.t3code-swap-mac-app}"

MAC_ONLY=0
UBUNTU_ONLY=0
RESTORE_DB=0
DRY_RUN=0
WRITE_HOLD=1

usage() {
  cat <<'EOF'
Usage: rollback-t3code [options]

Roll back T3 Code on Mac and Ubuntu to the previously installed build.

Options:
  --mac-only      Roll back only macOS (/Applications/T3 Code (Beta).app)
  --ubuntu-only   Roll back only Ubuntu (t3code.service + Linux Desktop)
  --restore-db    Also restore the pre-upgrade statev2.sqlite snapshot (backs up current DB first)
  --dry-run       Verify rollback slots and DB schema compatibility without making changes
  --no-hold       Do not write deploy-hold (by default, rollback pauses scheduled auto-deploys)
  -h, --help      Show this help
EOF
}

while (($# > 0)); do
  case "$1" in
    --mac-only)
      MAC_ONLY=1
      shift
      ;;
    --ubuntu-only)
      UBUNTU_ONLY=1
      shift
      ;;
    --restore-db)
      RESTORE_DB=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --no-hold)
      WRITE_HOLD=0
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[rollback-t3code] Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if ((MAC_ONLY == 1 && UBUNTU_ONLY == 1)); then
  echo "[rollback-t3code] Cannot combine --mac-only and --ubuntu-only." >&2
  exit 1
fi

DO_MAC=$((1 - UBUNTU_ONLY))
DO_UBUNTU=$((1 - MAC_ONLY))

read_json_field() {
  local file="$1" field="$2"
  [[ -f "$file" ]] || return 0
  node -e '
const fs = require("node:fs");
try {
  const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const val = data?.[process.argv[2]];
  if (val !== undefined && val !== null) process.stdout.write(String(val));
} catch {}
' "$file" "$field"
}

run_mac_preflight() {
  local app_dir="$1" db="$2"
  if [[ ! -f "$db" ]]; then
    printf 'ready\n'
    return 0
  fi
  local bin="$app_dir/Contents/MacOS/T3 Code (Beta)"
  local entry="$app_dir/Contents/Resources/app.asar/apps/server/dist/bin.mjs"
  if [[ ! -x "$bin" ]]; then
    printf 'error\tmissing app binary at %s\n' "$bin"
    return 0
  fi
  local out
  if ! out="$(ELECTRON_RUN_AS_NODE=1 "$bin" "$entry" __service-preflight --database-path "$db" --launcher-protocol 4 2>/dev/null)"; then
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

# Serialize with deploy-all.sh and swap-mac-app.sh BEFORE pre-validating slots
# so neither a concurrent deploy nor an idle-restart worker can rotate previous/.
ROLLBACK_STAGE_DIR="$STATE_DIR/rollback-stage"
ROLLBACK_STAGE_APP="$ROLLBACK_STAGE_DIR/T3 Code (Beta).app"
ROLLBACK_STAGE_USERDATA="$ROLLBACK_STAGE_DIR/userdata"
MAC_SWAP_LOCK_HELD=0
MAC_HANDOFF_STARTED=0

cleanup_rollback_stage() {
  if ((MAC_SWAP_LOCK_HELD == 1)); then
    if ((DRY_RUN == 0 && DO_MAC == 1 && MAC_HANDOFF_STARTED == 0)); then
      rm -rf "$ROLLBACK_STAGE_DIR" 2>/dev/null || true
    fi
    exec 9>&- 2>/dev/null || true
    MAC_SWAP_LOCK_HELD=0
  fi
}
trap cleanup_rollback_stage EXIT

if ((DRY_RUN == 0)); then
  mkdir -p "$STATE_DIR"
  exec 7>>"$STATE_DIR/deploy.flock"
  if ! /usr/bin/perl -MFcntl=:flock -e 'open(my $fh, "+<&=", 7) or exit 1; flock($fh, LOCK_EX | LOCK_NB) or exit 1;' 2>/dev/null; then
    echo "[rollback-t3code] Another deploy or rollback is currently in progress ($STATE_DIR/deploy.flock)." >&2
    exit 1
  fi
  if ((DO_MAC == 1)); then
    exec 9>>"$STATE_DIR/swap.flock"
    swap_lock_deadline=$((SECONDS + 5))
    while ! /usr/bin/perl -MFcntl=:flock -e 'open(my $fh, "+<&=", 9) or exit 1; flock($fh, LOCK_EX | LOCK_NB) or exit 1;' 2>/dev/null; do
      if ((SECONDS >= swap_lock_deadline)); then
        exec 9>&-
        echo "[rollback-t3code] Another Mac swapper is currently holding $STATE_DIR/swap.flock. Wait for it or stop it with: launchctl bootout gui/$(id -u)/${LAUNCHD_LABEL}" >&2
        exit 1
      fi
      sleep 1
    done
    MAC_SWAP_LOCK_HELD=1
  fi
fi

# --- Phase 1: Pre-validate both hosts before mutating either ---

MAC_PREV_SLOT=""
MAC_PREV_VER=""
MAC_CURR_VER="unknown"
MAC_SWAPPED_AT="unknown"
MAC_PREFLIGHT_APP=""
MAC_RESTORE_DB_DIR=""

if ((DO_MAC == 1)); then
  if [[ -d "$STATE_DIR/previous/T3 Code (Beta).app" ]]; then
    MAC_PREV_SLOT="$STATE_DIR/previous"
  elif [[ -d "$STATE_DIR/previous.old/T3 Code (Beta).app" ]]; then
    MAC_PREV_SLOT="$STATE_DIR/previous.old"
  else
    echo "[rollback-t3code] No previous macOS app bundle found in $STATE_DIR/previous." >&2
    exit 1
  fi
  if [[ -f "$MAC_PREV_SLOT/version" ]]; then
    MAC_PREV_VER="$(tr -d '\r\n' < "$MAC_PREV_SLOT/version")"
  fi
  MAC_PREV_VER="${MAC_PREV_VER:-unknown}"
  if [[ -f "$STATE_DIR/installed-mac-version" ]]; then
    MAC_CURR_VER="$(tr -d '\r\n' < "$STATE_DIR/installed-mac-version")"
  fi
  MAC_SWAPPED_AT="$(read_json_field "$MAC_PREV_SLOT/metadata.json" swappedAt)"
  MAC_SWAPPED_AT="${MAC_SWAPPED_AT:-unknown}"

  if ((DRY_RUN == 0)); then
    # Snapshot the selected bundle (and DB snapshot when requested) into an immutable
    # rollback stage while holding swap.flock so preflight and worker handoff use the exact same bytes.
    rm -rf "$ROLLBACK_STAGE_DIR"
    mkdir -p "$ROLLBACK_STAGE_DIR"
    ditto "$MAC_PREV_SLOT/T3 Code (Beta).app" "$ROLLBACK_STAGE_APP"
    MAC_PREFLIGHT_APP="$ROLLBACK_STAGE_APP"
    if ((RESTORE_DB == 1)); then
      if [[ ! -f "$MAC_PREV_SLOT/userdata/statev2.sqlite" ]]; then
        echo "[rollback-t3code] --restore-db requested, but no Mac DB snapshot exists at $MAC_PREV_SLOT/userdata/statev2.sqlite." >&2
        exit 1
      fi
      ditto "$MAC_PREV_SLOT/userdata" "$ROLLBACK_STAGE_USERDATA"
      MAC_RESTORE_DB_DIR="$ROLLBACK_STAGE_USERDATA"
    fi
  else
    MAC_PREFLIGHT_APP="$MAC_PREV_SLOT/T3 Code (Beta).app"
    if ((RESTORE_DB == 1)) && [[ ! -f "$MAC_PREV_SLOT/userdata/statev2.sqlite" ]]; then
      echo "[rollback-t3code] --restore-db requested, but no Mac DB snapshot exists at $MAC_PREV_SLOT/userdata/statev2.sqlite." >&2
      exit 1
    fi
  fi

  if ((RESTORE_DB == 0)) && [[ -f "$STATE_DB" ]]; then
    pf_line="$(run_mac_preflight "$MAC_PREFLIGHT_APP" "$STATE_DB")"
    pf_status="${pf_line%%$'\t'*}"
    pf_reason="${pf_line#*$'\t'}"
    if [[ "$pf_status" == "blocked" ]]; then
      echo "[rollback-t3code] Mac live DB has newer migrations incompatible with $MAC_PREV_VER: $pf_reason" >&2
      echo "[rollback-t3code] Pre-upgrade DB snapshot is from $MAC_SWAPPED_AT. Re-run with --restore-db to restore it (threads written since then will be backed up to pre-rollback-db.*)." >&2
      exit 1
    elif [[ "$pf_status" != "ready" ]]; then
      echo "[rollback-t3code] Could not verify Mac DB compatibility with $MAC_PREV_VER ($pf_reason). Re-run with --restore-db if you want to restore the snapshot." >&2
      exit 1
    fi
  fi
fi

UBUNTU_PREV_VER=""
UBUNTU_CURR_VER="unknown"
UBUNTU_SWAPPED_AT="unknown"

if ((DO_UBUNTU == 1)); then
  ubuntu_check="$(ssh "$UBUNTU_HOST" bash -s -- "$RESTORE_DB" 9>&- <<'EOF_UBUNTU_CHECK'
set -euo pipefail
export PATH="$HOME/.vite-plus/bin:$HOME/.local/share/vite-plus/fallback-bin:$HOME/.local/share/mise/shims:$HOME/.local/bin:$PATH"
RESTORE_DB="$1"
STATE_DIR="$HOME/.local/state/t3code-custom"
PREV_DIR=""
if [[ -f "$STATE_DIR/previous/ubuntu/version" ]]; then
  PREV_DIR="$STATE_DIR/previous/ubuntu"
elif [[ -f "$STATE_DIR/previous/ubuntu.old/version" ]]; then
  PREV_DIR="$STATE_DIR/previous/ubuntu.old"
else
  echo "[rollback-t3code] No previous Ubuntu runtime metadata found in $STATE_DIR/previous/ubuntu." >&2
  exit 1
fi
PREV_VER="$(tr -d '\r\n' < "$PREV_DIR/version")"
RUNTIME_DIR="$HOME/.t3/runtime/versions/$PREV_VER"
if [[ ! -f "$RUNTIME_DIR/.install-complete" || ! -x "$RUNTIME_DIR/t3" ]]; then
  if [[ -f "$PREV_DIR/runtime/.install-complete" && -x "$PREV_DIR/runtime/t3" ]]; then
    RUNTIME_DIR="$PREV_DIR/runtime"
  else
    echo "[rollback-t3code] Previous Ubuntu runtime $PREV_VER is missing at $RUNTIME_DIR and $PREV_DIR/runtime." >&2
    exit 1
  fi
fi
CURR_VER="$(node -e 'try{process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).activeVersion||"unknown")}catch{process.stdout.write("unknown")}' "$HOME/.t3/runtime/service-state.json" 2>/dev/null || echo unknown)"
SWAPPED_AT="$(node -e 'try{process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).swappedAt||"unknown")}catch{process.stdout.write("unknown")}' "$PREV_DIR/metadata.json" 2>/dev/null || echo unknown)"
STATE_DB="$HOME/.t3/userdata/statev2.sqlite"
if [[ "$RESTORE_DB" == "1" ]]; then
  if [[ ! -f "$PREV_DIR/userdata/statev2.sqlite" ]]; then
    echo "[rollback-t3code] --restore-db requested, but no Ubuntu DB snapshot exists at $PREV_DIR/userdata/statev2.sqlite." >&2
    exit 1
  fi
elif [[ -f "$STATE_DB" ]]; then
  out="$("$RUNTIME_DIR/t3" __service-preflight --database-path "$STATE_DB" --launcher-protocol 4 2>/dev/null || true)"
  status="$(node -e 'try{const r=JSON.parse(process.argv[1]);process.stdout.write(r.status||"error")}catch{process.stdout.write("error")}' "$out")"
  if [[ "$status" == "blocked" ]]; then
    reason="$(node -e 'try{process.stdout.write(JSON.parse(process.argv[1]).reason||"incompatible schema")}catch{}' "$out")"
    echo "[rollback-t3code] Ubuntu live DB has newer migrations incompatible with $PREV_VER: $reason" >&2
    echo "[rollback-t3code] Pre-upgrade Ubuntu DB snapshot is from $SWAPPED_AT. Re-run with --restore-db to restore it." >&2
    exit 1
  elif [[ "$status" != "ready" ]]; then
    echo "[rollback-t3code] Could not verify Ubuntu DB compatibility with $PREV_VER." >&2
    exit 1
  fi
fi
printf '%s\t%s\t%s\n' "$PREV_VER" "$CURR_VER" "$SWAPPED_AT"
EOF_UBUNTU_CHECK
  )"
  IFS=$'\t' read -r UBUNTU_PREV_VER UBUNTU_CURR_VER UBUNTU_SWAPPED_AT <<< "$ubuntu_check"
fi

echo "[rollback-t3code] Rollback plan:"
if ((DO_MAC == 1)); then
  echo "  - Mac:    $MAC_CURR_VER -> $MAC_PREV_VER (snapshot: $MAC_SWAPPED_AT, restore-db: $( ((RESTORE_DB == 1)) && echo yes || echo no ))"
fi
if ((DO_UBUNTU == 1)); then
  echo "  - Ubuntu: $UBUNTU_CURR_VER -> $UBUNTU_PREV_VER (snapshot: $UBUNTU_SWAPPED_AT, restore-db: $( ((RESTORE_DB == 1)) && echo yes || echo no ))"
fi

if ((DRY_RUN == 1)); then
  echo "[rollback-t3code] Dry run complete; no changes made."
  exit 0
fi

# --- Phase 2: Write deploy-hold so scheduled auto-deploys won't reinstall the broken build ---

if ((WRITE_HOLD == 1)); then
  mkdir -p "$STATE_DIR"
  printf 'rolled_back_at=%s mac=%s->%s ubuntu=%s->%s\n' \
    "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" \
    "${MAC_CURR_VER:-skip}" "${MAC_PREV_VER:-skip}" \
    "${UBUNTU_CURR_VER:-skip}" "${UBUNTU_PREV_VER:-skip}" > "$STATE_DIR/deploy-hold"
  echo "[rollback-t3code] Wrote $STATE_DIR/deploy-hold (scheduled deploys paused until cleared or --force)."
fi

# --- Phase 3: Roll back Ubuntu (if requested) ---

if ((DO_UBUNTU == 1)); then
  echo "[rollback-t3code] Rolling back Ubuntu ($UBUNTU_CURR_VER -> $UBUNTU_PREV_VER)..."
  ssh "$UBUNTU_HOST" bash -s -- "$UBUNTU_REPO" "$UBUNTU_PREV_VER" "$RESTORE_DB" 9>&- <<'EOF_UBUNTU_ROLLBACK'
set -euo pipefail
export PATH="$HOME/.vite-plus/bin:$HOME/.local/share/vite-plus/fallback-bin:$HOME/.local/share/mise/shims:$HOME/.local/bin:$PATH"

REPO_DIR="$1"
PREV_VER="$2"
RESTORE_DB="$3"
STATE_DIR="$HOME/.local/state/t3code-custom"

# Disarm any pending forward Linux Desktop stage before rolling back.
mkdir -p "$STATE_DIR"
exec 9>>"$STATE_DIR/linux-desktop-swap.lock"
flock -x 9
rm -rf "$STATE_DIR/staged/linux-unpacked" "$STATE_DIR/staged-linux-desktop-version"
exec 9>&-

ACTIVATE_ARGS=("$PREV_VER" --rollback)
if [[ "$RESTORE_DB" == "1" ]]; then
  ACTIVATE_ARGS+=(--restore-db)
fi
"$REPO_DIR/copilot-fork/activate-linux-runtime.sh" "${ACTIVATE_ARGS[@]}"

PREV_LINUX_DIR=""
if [[ -d "$STATE_DIR/previous/linux-unpacked" ]]; then
  PREV_LINUX_DIR="$STATE_DIR/previous/linux-unpacked"
elif [[ -d "$STATE_DIR/previous/linux-unpacked.old" ]]; then
  PREV_LINUX_DIR="$STATE_DIR/previous/linux-unpacked.old"
fi
if [[ -n "$PREV_LINUX_DIR" ]]; then
  PREV_LINUX_VER="$PREV_VER"
  if [[ -f "$STATE_DIR/previous/linux-desktop-version" ]]; then
    PREV_LINUX_VER="$(tr -d '\r\n' < "$STATE_DIR/previous/linux-desktop-version")"
  fi
  TMP_LINUX_ROLLBACK="$(mktemp -d /tmp/t3code-linux-rollback-XXXXXX)"
  trap 'rm -rf "$TMP_LINUX_ROLLBACK"' EXIT
  cp -a "$PREV_LINUX_DIR" "$TMP_LINUX_ROLLBACK/linux-unpacked"
  if "$REPO_DIR/copilot-fork/swap-linux-app.sh" --skip-retain-previous --stage-from "$TMP_LINUX_ROLLBACK/linux-unpacked" "$STATE_DIR/staged/linux-unpacked" "$PREV_LINUX_VER"; then
    :
  else
    rc=$?
    if [[ "$rc" -eq 2 ]]; then
      echo "[ubuntu] Previous Linux Desktop ($PREV_LINUX_VER) staged for next launch after T3 Code exits."
    else
      exit "$rc"
    fi
  fi
fi
EOF_UBUNTU_ROLLBACK
fi

# --- Phase 4: Roll back Mac (if requested) ---

if ((DO_MAC == 1)); then
  echo "[rollback-t3code] Rolling back Mac ($MAC_CURR_VER -> $MAC_PREV_VER)..."
  # Disarm any pending launchd forward-swap worker and purge forward staged build.
  launchctl bootout "gui/$(id -u)/${LAUNCHD_LABEL}" 2>/dev/null || true
  exec 8>>"$STATE_DIR/stage.flock"
  /usr/bin/perl -MFcntl=:flock -e 'open(my $fh, "+<&=", 8) or exit 1; flock($fh, LOCK_EX) or exit 1;'
  rm -rf "$STATE_DIR/staged" "$STATE_DIR/staged-version"
  exec 8>&-

  SWAP_ENV=(T3CODE_MAC_SKIP_RETAIN_PREVIOUS=1)
  if ((RESTORE_DB == 1)); then
    SWAP_ENV+=(T3CODE_MAC_RESTORE_DB_FROM="$MAC_RESTORE_DB_DIR")
  fi

  # Release swap.flock right before handing the immutable rollback stage to swap-mac-app.sh.
  if ((MAC_SWAP_LOCK_HELD == 1)); then
    exec 9>&-
    MAC_SWAP_LOCK_HELD=0
  fi
  MAC_HANDOFF_STARTED=1

  # Clear T3CODE_MAC_SWAP_SUPERVISED so invoking rollback-t3code from inside T3 Code
  # still spawns an independent launchd worker that survives SIGTERM.
  if [[ "${T3CODE_MAC_ROLLBACK_SUPERVISED:-0}" == "1" ]]; then
    env T3CODE_MAC_SWAP_SUPERVISED=1 "${SWAP_ENV[@]}" \
      "$SCRIPT_DIR/swap-mac-app.sh" "$ROLLBACK_STAGE_APP" "$MAC_PREV_VER" --force-quit
  else
    env -u T3CODE_MAC_SWAP_SUPERVISED "${SWAP_ENV[@]}" \
      "$SCRIPT_DIR/swap-mac-app.sh" "$ROLLBACK_STAGE_APP" "$MAC_PREV_VER" --force-quit
  fi
fi

echo "[rollback-t3code] Rollback initiated successfully."
