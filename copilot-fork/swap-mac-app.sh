#!/usr/bin/env bash
set -euo pipefail

SCRIPT_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/$(basename "${BASH_SOURCE[0]}")"

MODE="immediate"
POSITIONAL=()
while (($# > 0)); do
  case "$1" in
    --wait)
      MODE="wait"
      shift
      ;;
    --restart-when-idle)
      MODE="restart"
      shift
      ;;
    --force-quit)
      MODE="force-quit"
      shift
      ;;
    --*)
      echo "[swap-mac-app] Unknown option: $1" >&2
      exit 1
      ;;
    *)
      POSITIONAL+=("$1")
      shift
      ;;
  esac
done

resolve_abs_path() {
  local p="$1"
  if [[ "$p" == /* ]]; then
    printf '%s' "$p"
    return 0
  fi
  local dir base
  dir="$(dirname "$p")"
  base="$(basename "$p")"
  if [[ -d "$dir" ]]; then
    printf '%s/%s' "$(cd "$dir" && pwd)" "$base"
  else
    printf '%s' "$PWD/$p"
  fi
}

STATE_DIR="$(resolve_abs_path "${T3CODE_MAC_STATE_DIR:-$HOME/.local/state/t3code-custom}")"
TARGET_APP="$(resolve_abs_path "${T3CODE_MAC_TARGET_APP:-/Applications/T3 Code (Beta).app}")"
TARGET_APP="${TARGET_APP%/}"
T3CODE_HOME_DIR="$(resolve_abs_path "${T3CODE_HOME:-$HOME/.t3}")"
T3CODE_HOME_DIR="${T3CODE_HOME_DIR%/}"
STATE_DB="$(resolve_abs_path "${T3CODE_MAC_STATE_DB:-$T3CODE_HOME_DIR/userdata/statev2.sqlite}")"
RUNTIME_DIR="$T3CODE_HOME_DIR/runtime"
UPDATE_RESTART_MARKER="$RUNTIME_DIR/desktop-update-restart"
UPDATE_IN_PROGRESS_MARKER="$RUNTIME_DIR/desktop-update-in-progress"
MANAGED_STAGED_APP="$STATE_DIR/staged/T3 Code (Beta).app"
STAGED_APP="$(resolve_abs_path "${POSITIONAL[0]:-$MANAGED_STAGED_APP}")"
STAGED_APP="${STAGED_APP%/}"
VERSION="${POSITIONAL[1]:-}"
LOCK_FILE="$STATE_DIR/swap.flock"
STAGE_LOCK_FILE="$STATE_DIR/stage.flock"
LOG_FILE="$(resolve_abs_path "${T3CODE_MAC_SWAP_LOG:-$STATE_DIR/swap-mac-app.log}")"
LAUNCHD_LABEL="${T3CODE_MAC_LAUNCHD_LABEL:-com.robert-crandall.t3code-swap-mac-app}"
PLIST_PATH="$STATE_DIR/${LAUNCHD_LABEL}.plist"

RESTART_GRACE_SECONDS="${T3CODE_MAC_RESTART_GRACE_SECONDS:-10}"
IDLE_POLL_SECONDS="${T3CODE_MAC_IDLE_POLL_SECONDS:-5}"
IDLE_CONFIRM_CHECKS=2
IDLE_TIMEOUT_SECONDS="${T3CODE_MAC_IDLE_TIMEOUT_SECONDS:-900}"
QUIT_TIMEOUT_SECONDS="${T3CODE_MAC_QUIT_TIMEOUT_SECONDS:-25}"
EXIT_SETTLE_SECONDS="${T3CODE_MAC_EXIT_SETTLE_SECONDS:-2}"
RESTORE_DB_FROM="${T3CODE_MAC_RESTORE_DB_FROM:-}"
if [[ -n "$RESTORE_DB_FROM" ]]; then
  RESTORE_DB_FROM="$(resolve_abs_path "$RESTORE_DB_FROM")"
  RESTORE_DB_FROM="${RESTORE_DB_FROM%/}"
fi
SKIP_RETAIN_PREVIOUS="${T3CODE_MAC_SKIP_RETAIN_PREVIOUS:-0}"

mkdir -p "$STATE_DIR"

acquire_stage_lock() {
  exec 8>>"$STAGE_LOCK_FILE"
  /usr/bin/perl -MFcntl=:flock -e 'open(my $fh, "+<&=", 8) or exit 1; flock($fh, LOCK_EX) or exit 1;'
}

release_stage_lock() { exec 8>&-; }

acquire_stage_lock
if [[ -z "$VERSION" && "$STAGED_APP" == "$MANAGED_STAGED_APP" && -f "$STATE_DIR/staged-version" ]]; then
  VERSION="$(cat "$STATE_DIR/staged-version")"
fi
if [[ ! -d "$STAGED_APP" ]]; then
  release_stage_lock
  echo "[swap-mac-app] No staged app at $STAGED_APP; nothing to swap."
  exit 0
fi
release_stage_lock

list_bundle_pids() {
  local mode="$1"
  ps -ww -axo pid=,command= | awk -v contents="$TARGET_APP/Contents/" -v macos="$TARGET_APP/Contents/MacOS/" -v mode="$mode" '
    {
      pid = $1
      sub(/^[[:space:]]*[0-9]+[[:space:]]+/, "")
      if (index($0, contents) != 1) next
      is_sub = ($0 ~ /(^|[[:space:]])(--bootstrap-fd|--type|--require)([[:space:]]|=|$)/)
      is_cli = (index($0, macos) == 1 && !is_sub && $0 ~ /app\.asar\//)
      if (mode == "all") print pid
      else if (mode == "cli" && is_cli) print pid
      else if (mode == "desktop" && !is_cli) print pid
      else if (mode == "main" && index($0, macos) == 1 && !is_sub && !is_cli) print pid
    }
  '
}

is_target_running() { [[ -n "$(list_bundle_pids all)" ]]; }
has_independent_cli() { [[ -n "$(list_bundle_pids cli)" ]]; }
has_desktop_processes() { [[ -n "$(list_bundle_pids desktop)" ]]; }
find_main_pids() { list_bundle_pids main; }

acquire_lock() {
  local wait_seconds="${1:-0}"
  exec 9>>"$LOCK_FILE"
  local lock_deadline=$((SECONDS + wait_seconds))
  while ! /usr/bin/perl -MFcntl=:flock -e 'open(my $fh, "+<&=", 9) or exit 1; flock($fh, LOCK_EX | LOCK_NB) or exit 1;' 2>/dev/null; do
    if ((SECONDS >= lock_deadline)); then
      release_lock
      return 1
    fi
    sleep 1
  done
}

release_lock() {
  exec 9>&-
}

xml_escape() (
  shopt -u patsub_replacement 2>/dev/null || true
  s="$1"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  s="${s//\"/&quot;}"
  printf '%s' "$s"
)

spawn_launchd_restart() {
  local uid_num plist_tmp mode_flag
  uid_num="$(id -u)"
  plist_tmp="${PLIST_PATH}.tmp.$$"
  if [[ "$MODE" == "force-quit" ]]; then
    mode_flag="--force-quit"
  else
    mode_flag="--restart-when-idle"
  fi

  {
    printf '<?xml version="1.0" encoding="UTF-8"?>\n'
    printf '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
    printf '<plist version="1.0">\n<dict>\n'
    printf '  <key>Label</key>\n  <string>%s</string>\n' "$(xml_escape "$LAUNCHD_LABEL")"
    printf '  <key>ProgramArguments</key>\n  <array>\n'
    printf '    <string>/bin/bash</string>\n'
    printf '    <string>%s</string>\n' "$(xml_escape "$SCRIPT_PATH")"
    printf '    <string>%s</string>\n' "$(xml_escape "$STAGED_APP")"
    printf '    <string>%s</string>\n' "$(xml_escape "$VERSION")"
    printf '    <string>%s</string>\n' "$(xml_escape "$mode_flag")"
    printf '  </array>\n'
    printf '  <key>EnvironmentVariables</key>\n  <dict>\n'
    printf '    <key>T3CODE_MAC_SWAP_SUPERVISED</key>\n    <string>1</string>\n'
    printf '    <key>PATH</key>\n    <string>%s</string>\n' "$(xml_escape "$PATH")"
    printf '    <key>T3CODE_MAC_STATE_DIR</key>\n    <string>%s</string>\n' "$(xml_escape "$STATE_DIR")"
    printf '    <key>T3CODE_MAC_TARGET_APP</key>\n    <string>%s</string>\n' "$(xml_escape "$TARGET_APP")"
    if [[ -n "${T3CODE_HOME:-}" ]]; then
      printf '    <key>T3CODE_HOME</key>\n    <string>%s</string>\n' "$(xml_escape "$T3CODE_HOME_DIR")"
    fi
    printf '    <key>T3CODE_MAC_STATE_DB</key>\n    <string>%s</string>\n' "$(xml_escape "$STATE_DB")"
    printf '    <key>T3CODE_MAC_SWAP_LOG</key>\n    <string>%s</string>\n' "$(xml_escape "$LOG_FILE")"
    printf '    <key>T3CODE_MAC_LAUNCHD_LABEL</key>\n    <string>%s</string>\n' "$(xml_escape "$LAUNCHD_LABEL")"
    printf '    <key>T3CODE_MAC_RESTART_GRACE_SECONDS</key>\n    <string>%s</string>\n' "$(xml_escape "$RESTART_GRACE_SECONDS")"
    printf '    <key>T3CODE_MAC_IDLE_POLL_SECONDS</key>\n    <string>%s</string>\n' "$(xml_escape "$IDLE_POLL_SECONDS")"
    printf '    <key>T3CODE_MAC_IDLE_TIMEOUT_SECONDS</key>\n    <string>%s</string>\n' "$(xml_escape "$IDLE_TIMEOUT_SECONDS")"
    printf '    <key>T3CODE_MAC_QUIT_TIMEOUT_SECONDS</key>\n    <string>%s</string>\n' "$(xml_escape "$QUIT_TIMEOUT_SECONDS")"
    printf '    <key>T3CODE_MAC_EXIT_SETTLE_SECONDS</key>\n    <string>%s</string>\n' "$(xml_escape "$EXIT_SETTLE_SECONDS")"
    if [[ -n "$RESTORE_DB_FROM" ]]; then
      printf '    <key>T3CODE_MAC_RESTORE_DB_FROM</key>\n    <string>%s</string>\n' "$(xml_escape "$RESTORE_DB_FROM")"
    fi
    if [[ "$SKIP_RETAIN_PREVIOUS" == "1" ]]; then
      printf '    <key>T3CODE_MAC_SKIP_RETAIN_PREVIOUS</key>\n    <string>1</string>\n'
    fi
    printf '  </dict>\n'
    printf '  <key>RunAtLoad</key>\n  <true/>\n'
    printf '  <key>LaunchOnlyOnce</key>\n  <true/>\n'
    printf '  <key>StandardOutPath</key>\n  <string>%s</string>\n' "$(xml_escape "$LOG_FILE")"
    printf '  <key>StandardErrorPath</key>\n  <string>%s</string>\n' "$(xml_escape "$LOG_FILE")"
    printf '</dict>\n</plist>\n'
  } > "$plist_tmp"
  mv "$plist_tmp" "$PLIST_PATH"

  launchctl bootout "gui/${uid_num}/${LAUNCHD_LABEL}" 2>/dev/null || true
  launchctl bootstrap "gui/${uid_num}" "$PLIST_PATH"
  echo "[swap-mac-app] Scheduled launchd worker (${LAUNCHD_LABEL}, ${mode_flag}) for ${VERSION:-unknown}; log: $LOG_FILE"
}

count_active_work() {
  if [[ ! -f "$STATE_DB" ]]; then
    echo "[swap-mac-app] State database not found at $STATE_DB; treating as busy." >&2
    return 1
  fi
  local count
  count="$(sqlite3 -readonly -cmd ".timeout 2000" "$STATE_DB" "
    SELECT
      (SELECT COUNT(*) FROM orchestration_v2_projection_runs r
         LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
         WHERE (t.thread_id IS NULL OR (t.deleted_at IS NULL AND t.archived_at IS NULL))
           AND (
             r.status IN ('preparing', 'starting', 'running')
             OR (r.status = 'queued' AND COALESCE(json_extract(r.payload_json, '\$.queueHeld'), 0) != 1)
           ))
      + (SELECT COUNT(*) FROM orchestration_v2_projection_subagents s
         LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = s.thread_id
         WHERE (t.thread_id IS NULL OR (t.deleted_at IS NULL AND t.archived_at IS NULL))
           AND s.status IN ('pending', 'running', 'waiting'))
      + (SELECT COUNT(*) FROM workflow_runs WHERE status = 'running')
      + (SELECT COUNT(*) FROM workflow_steps WHERE status IN ('pending', 'running') AND kind NOT IN ('sleep', 'wait', 'ask'))
      + (SELECT COUNT(*) FROM scheduled_tasks WHERE last_run_status = 'running')
      + (SELECT COUNT(*) FROM orchestration_v2_projection_provider_threads pt
         JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id
         JOIN json_each(pt.payload_json, '\$.pendingBackgroundTasks') task
         WHERE t.deleted_at IS NULL
           AND t.archived_at IS NULL
           AND (t.active_provider_thread_id IS NULL OR t.active_provider_thread_id = pt.provider_thread_id)
           AND (SELECT lr.status FROM orchestration_v2_projection_runs lr
                WHERE lr.thread_id = t.thread_id AND lr.status != 'queued'
                ORDER BY lr.ordinal DESC LIMIT 1) IN ('cancelled', 'completed', 'failed', 'interrupted', 'waiting')
           AND (json_extract(task.value, '\$.awaited') = 1 OR json_extract(task.value, '\$.kind') IN ('subagent', 'background_task')))
      + (SELECT COUNT(*) FROM orchestration_v2_projection_turn_items i
         JOIN orchestration_v2_projection_threads t ON t.thread_id = i.thread_id
         LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = i.run_id
         WHERE t.deleted_at IS NULL
           AND t.archived_at IS NULL
           AND i.type IN ('dynamic_tool', 'subagent')
           AND i.status IN ('pending', 'running', 'waiting')
           AND COALESCE(json_extract(i.payload_json, '\$.input.persistent'), 0) != 1
           AND (i.run_id IS NULL OR COALESCE(r.status, '') != 'rolled_back')
           AND (SELECT lr.status FROM orchestration_v2_projection_runs lr
                WHERE lr.thread_id = i.thread_id AND lr.status != 'queued'
                ORDER BY lr.ordinal DESC LIMIT 1) IN ('cancelled', 'completed', 'failed', 'interrupted', 'waiting'));
  ")" || return 1
  if [[ ! "$count" =~ ^[0-9]+$ ]]; then
    return 1
  fi
  printf '%s\n' "$count"
}

if [[ "$MODE" == "immediate" ]] && is_target_running; then
  echo "[swap-mac-app] $TARGET_APP is currently active; staged build ($VERSION) will swap once exited."
  exit 2
fi

if [[ ( "$MODE" == "restart" || "$MODE" == "force-quit" ) && "${T3CODE_MAC_SWAP_SUPERVISED:-0}" != "1" ]]; then
  if is_target_running; then
    if ! acquire_lock; then
      echo "[swap-mac-app] Another swapper is already waiting/running."
      exit 0
    fi
    spawn_launchd_restart
    exit 0
  fi
fi

if [[ "$MODE" == "restart" || "$MODE" == "force-quit" ]]; then
  # Detach stdio from any parent pipe so quitting the app never sends SIGHUP/SIGPIPE
  # before the swap and relaunch complete.
  trap '' HUP PIPE
  exec </dev/null >>"$LOG_FILE" 2>&1
  echo "[swap-mac-app] $(date -u '+%Y-%m-%dT%H:%M:%SZ') Starting --${MODE} (${VERSION:-unknown})."
fi

LOCK_WAIT_SECONDS=0
if [[ ( "$MODE" == "restart" || "$MODE" == "force-quit" ) && "${T3CODE_MAC_SWAP_SUPERVISED:-0}" == "1" ]]; then
  # Allow the parent invocation to finish launchctl bootstrap and exit before acquiring fd 9.
  LOCK_WAIT_SECONDS=5
fi

if ! acquire_lock "$LOCK_WAIT_SECONDS"; then
  echo "[swap-mac-app] Another swapper is already waiting/running."
  exit 0
fi

# Clean up orphaned temp dirs from killed swaps or smoke runs while holding swap.flock.
cleanup_stale_state_dirs() {
  local entry pid
  for entry in "$STATE_DIR"/.previous.tmp.* "$STATE_DIR"/.smoke.*; do
    [[ -e "$entry" ]] || continue
    pid="${entry##*.}"
    pid="${pid%%-*}"
    if [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
      continue
    fi
    rm -rf "$entry" 2>/dev/null || true
  done
}
cleanup_stale_state_dirs

TARGET_PARENT="$(dirname "$TARGET_APP")"
TARGET_NAME="$(basename "$TARGET_APP")"
NEXT_APP="$TARGET_PARENT/.${TARGET_NAME}.next"
PREV_APP="$TARGET_PARENT/.${TARGET_NAME}.prev"
PREV_STAGE_TMP="$STATE_DIR/.previous.tmp.$$"
PREV_SLOT="$STATE_DIR/previous"
PREV_SLOT_OLD="$STATE_DIR/previous.old"

SHOULD_RELAUNCH=0
NEXT_PREPARED=0
UPDATE_MARKERS_WRITTEN=0
PREPARED_VERSION="$VERSION"
OLD_VERSION=""
PRE_ROLLBACK_DB_DIR=""
DB_RESTORED=0
SWAP_COMMITTED=0
HAS_DB_SNAPSHOT="false"

read_installed_version() {
  if [[ -f "$STATE_DIR/installed-mac-version" ]]; then
    tr -d '\r\n' < "$STATE_DIR/installed-mac-version"
    return 0
  fi
  if [[ -f "$TARGET_APP/Contents/Info.plist" ]] && command -v /usr/libexec/PlistBuddy >/dev/null 2>&1; then
    /usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$TARGET_APP/Contents/Info.plist" 2>/dev/null || true
    return 0
  fi
  return 0
}

clone_file() {
  local src="$1" dst="$2"
  cp -c "$src" "$dst" 2>/dev/null || cp -p "$src" "$dst"
}

resolve_db_path() {
  local p="$1"
  if [[ -e "$p" || -L "$p" ]]; then
    /usr/bin/perl -MCwd=abs_path -MFile::Basename=dirname -MFile::Spec -e '
      my $p = shift;
      my $r = abs_path($p);
      if (defined $r) { print $r; exit 0; }
      if (-l $p) {
        my $t = readlink($p);
        if (defined $t) {
          $t = File::Spec->rel2abs($t, dirname($p)) unless File::Spec->file_name_is_absolute($t);
          print $t; exit 0;
        }
      }
      print $p;
    ' "$p"
  else
    printf '%s' "$p"
  fi
}

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  printf '%s' "$s"
}

capture_previous_db_snapshot() {
  [[ "$SKIP_RETAIN_PREVIOUS" == "1" ]] && return 0
  [[ -d "$TARGET_APP" ]] || return 0
  rm -rf "$PREV_STAGE_TMP"
  mkdir -p "$PREV_STAGE_TMP"
  if [[ -f "$STATE_DB" ]]; then
    mkdir -p "$PREV_STAGE_TMP/userdata"
    clone_file "$STATE_DB" "$PREV_STAGE_TMP/userdata/statev2.sqlite"
    if [[ -f "${STATE_DB}-wal" ]]; then
      clone_file "${STATE_DB}-wal" "$PREV_STAGE_TMP/userdata/statev2.sqlite-wal"
    fi
    HAS_DB_SNAPSHOT="true"
  fi
}

restore_db_from_snapshot() {
  [[ -n "$RESTORE_DB_FROM" ]] || return 0
  if [[ ! -f "$RESTORE_DB_FROM/statev2.sqlite" ]]; then
    echo "[swap-mac-app] Requested DB snapshot missing at $RESTORE_DB_FROM/statev2.sqlite" >&2
    exit 1
  fi
  mkdir -p "$(dirname "$STATE_DB")"
  if [[ -f "$STATE_DB" ]]; then
    PRE_ROLLBACK_DB_DIR="$STATE_DIR/pre-rollback-db.$(date -u '+%Y%m%dT%H%M%SZ').$$"
    mkdir -p "$PRE_ROLLBACK_DB_DIR"
    clone_file "$STATE_DB" "$PRE_ROLLBACK_DB_DIR/statev2.sqlite"
    if [[ -f "${STATE_DB}-wal" ]]; then
      clone_file "${STATE_DB}-wal" "$PRE_ROLLBACK_DB_DIR/statev2.sqlite-wal"
    fi
    # Keep only the 2 newest pre-rollback DB backups.
    local old_backups=()
    while IFS= read -r b; do
      [[ -n "$b" ]] && old_backups+=("$b")
    done < <(ls -1dt "$STATE_DIR"/pre-rollback-db.* 2>/dev/null | tail -n +3)
    if ((${#old_backups[@]} > 0)); then
      rm -rf "${old_backups[@]}"
    fi
  fi
  rm -f "${STATE_DB}-wal" "${STATE_DB}-shm"
  DB_RESTORED=1
  clone_file "$RESTORE_DB_FROM/statev2.sqlite" "$STATE_DB"
  if [[ -f "$RESTORE_DB_FROM/statev2.sqlite-wal" ]]; then
    clone_file "$RESTORE_DB_FROM/statev2.sqlite-wal" "${STATE_DB}-wal"
  fi
  echo "[swap-mac-app] Restored statev2.sqlite from $RESTORE_DB_FROM (pre-rollback backup: ${PRE_ROLLBACK_DB_DIR:-none})."
}

revert_restored_db() {
  ((DB_RESTORED == 1)) || return 0
  if [[ -z "$PRE_ROLLBACK_DB_DIR" || ! -f "$PRE_ROLLBACK_DB_DIR/statev2.sqlite" ]]; then
    echo "[swap-mac-app] Cannot revert restored DB: backup missing at ${PRE_ROLLBACK_DB_DIR:-none}." >&2
    return 1
  fi
  rm -f "${STATE_DB}-wal" "${STATE_DB}-shm"
  if ! clone_file "$PRE_ROLLBACK_DB_DIR/statev2.sqlite" "$STATE_DB"; then
    echo "[swap-mac-app] Failed to restore pre-rollback DB from $PRE_ROLLBACK_DB_DIR." >&2
    return 1
  fi
  if [[ -f "$PRE_ROLLBACK_DB_DIR/statev2.sqlite-wal" ]]; then
    if ! clone_file "$PRE_ROLLBACK_DB_DIR/statev2.sqlite-wal" "${STATE_DB}-wal"; then
      echo "[swap-mac-app] Failed to restore pre-rollback WAL from $PRE_ROLLBACK_DB_DIR." >&2
      return 1
    fi
  fi
  DB_RESTORED=0
  echo "[swap-mac-app] Restored pre-rollback DB from $PRE_ROLLBACK_DB_DIR after swap failure." >&2
}

retain_previous_slot() {
  if [[ "$SKIP_RETAIN_PREVIOUS" == "1" || ! -d "$PREV_APP" ]]; then
    rm -rf "$PREV_APP" "$PREV_STAGE_TMP"
    return 0
  fi
  mkdir -p "$PREV_STAGE_TMP"
  if ! mv "$PREV_APP" "$PREV_STAGE_TMP/$TARGET_NAME" 2>/dev/null; then
    ditto "$PREV_APP" "$PREV_STAGE_TMP/$TARGET_NAME"
    rm -rf "$PREV_APP"
  fi
  local prev_ver swapped_at
  prev_ver="${OLD_VERSION:-unknown}"
  swapped_at="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  printf '%s\n' "$prev_ver" > "$PREV_STAGE_TMP/version"
  printf '{"previousVersion":"%s","replacedByVersion":"%s","swappedAt":"%s","hasDbSnapshot":%s}\n' \
    "$(json_escape "$prev_ver")" \
    "$(json_escape "${PREPARED_VERSION:-unknown}")" \
    "$(json_escape "$swapped_at")" \
    "$HAS_DB_SNAPSHOT" > "$PREV_STAGE_TMP/metadata.json"

  rm -rf "$PREV_SLOT_OLD"
  if [[ -d "$PREV_SLOT" ]]; then
    mv "$PREV_SLOT" "$PREV_SLOT_OLD"
  fi
  if mv "$PREV_STAGE_TMP" "$PREV_SLOT"; then
    rm -rf "$PREV_SLOT_OLD"
  else
    if [[ -d "$PREV_SLOT_OLD" && ! -d "$PREV_SLOT" ]]; then
      mv "$PREV_SLOT_OLD" "$PREV_SLOT" || true
    fi
    rm -rf "$PREV_STAGE_TMP"
    echo "[swap-mac-app] Warning: failed to rotate previous slot into $PREV_SLOT." >&2
  fi
}

write_update_markers() {
  UPDATE_MARKERS_WRITTEN=1
  mkdir -p "$RUNTIME_DIR"
  : > "$UPDATE_RESTART_MARKER"
  local now_ms tmp
  now_ms="$(/usr/bin/perl -MTime::HiRes=time -e 'printf "%.0f", time()*1000')"
  tmp="${UPDATE_IN_PROGRESS_MARKER}.tmp.$$"
  printf '{"startedAt":%s,"expiresAt":%s}\n' "$now_ms" "$((now_ms + 60000))" > "$tmp"
  mv "$tmp" "$UPDATE_IN_PROGRESS_MARKER"
}

clear_update_markers() {
  local keep_in_progress="${1:-0}"
  if ((UPDATE_MARKERS_WRITTEN == 1)); then
    rm -f "$UPDATE_RESTART_MARKER" "${UPDATE_IN_PROGRESS_MARKER}.tmp.$$"
    if ((keep_in_progress == 0)); then
      rm -f "$UPDATE_IN_PROGRESS_MARKER"
    fi
    UPDATE_MARKERS_WRITTEN=0
  fi
}

cleanup_artifacts_and_unlock() {
  rm -rf "$NEXT_APP" "$PREV_STAGE_TMP"
  if [[ -d "$PREV_APP" && ! -d "$TARGET_APP" ]]; then
    mv "$PREV_APP" "$TARGET_APP" || true
  fi
  if ((SWAP_COMMITTED == 0 && DB_RESTORED == 1)); then
    if ! revert_restored_db; then
      SHOULD_RELAUNCH=0
    fi
  fi
  if [[ "${T3CODE_MAC_SWAP_SUPERVISED:-0}" == "1" ]]; then
    rm -f "$PLIST_PATH"
  fi
  release_stage_lock
  release_lock
}

stop_running_app() {
  local reason="$1" include_cli="$2"
  local -a pids=()
  local pid
  while IFS= read -r pid; do
    [[ -n "$pid" ]] && pids+=("$pid")
  done < <(find_main_pids)
  if ((include_cli == 1)); then
    while IFS= read -r pid; do
      [[ -n "$pid" ]] && pids+=("$pid")
    done < <(list_bundle_pids cli)
  fi

  if ((${#pids[@]} == 0)); then
    echo "[swap-mac-app] Could not identify process to stop for $TARGET_APP; leaving staged." >&2
    exit 2
  fi

  echo "[swap-mac-app] ${reason}; sending SIGTERM to PID(s): ${pids[*]}."
  write_update_markers
  SHOULD_RELAUNCH=1
  kill -TERM "${pids[@]}" 2>/dev/null || true

  local quit_deadline=$((SECONDS + QUIT_TIMEOUT_SECONDS))
  while is_target_running; do
    if ((SECONDS >= quit_deadline)); then
      echo "[swap-mac-app] $TARGET_APP did not exit within ${QUIT_TIMEOUT_SECONDS}s; abandoning swap and waiting for desktop shutdown before relaunch." >&2
      rm -rf "$NEXT_APP"
      while has_desktop_processes; do sleep 1; done
      sleep "$EXIT_SETTLE_SECONDS"
      exit 2
    fi
    sleep 1
  done
  sleep "$EXIT_SETTLE_SECONDS"
}

relaunch_target_app() {
  local -a env_clean=(
    env
    -u T3CODE_MAC_SWAP_SUPERVISED
    -u T3CODE_MAC_STATE_DIR
    -u T3CODE_MAC_TARGET_APP
    -u T3CODE_MAC_STATE_DB
    -u T3CODE_MAC_SWAP_LOG
    -u T3CODE_MAC_LAUNCHD_LABEL
    -u T3CODE_MAC_RESTART_GRACE_SECONDS
    -u T3CODE_MAC_IDLE_POLL_SECONDS
    -u T3CODE_MAC_IDLE_TIMEOUT_SECONDS
    -u T3CODE_MAC_QUIT_TIMEOUT_SECONDS
    -u T3CODE_MAC_EXIT_SETTLE_SECONDS
    -u T3CODE_MAC_RESTORE_DB_FROM
    -u T3CODE_MAC_SKIP_RETAIN_PREVIOUS
  )
  if [[ -n "${T3CODE_HOME:-}" ]]; then
    "${env_clean[@]}" open -g --env "T3CODE_HOME=$T3CODE_HOME_DIR" -a "$TARGET_APP" 9>&-
  else
    "${env_clean[@]}" open -g -a "$TARGET_APP" 9>&-
  fi
}

cleanup() {
  cleanup_artifacts_and_unlock
  if ((SHOULD_RELAUNCH == 1)) && [[ -d "$TARGET_APP" ]] && ! has_desktop_processes; then
    echo "[swap-mac-app] Relaunching $TARGET_APP after interrupted swap..."
    if relaunch_target_app; then
      clear_update_markers 1
      return 0
    fi
  fi
  clear_update_markers 0
}
trap cleanup EXIT

prepare_next_app() {
  acquire_stage_lock
  if [[ ! -d "$STAGED_APP" ]]; then
    release_stage_lock
    echo "[swap-mac-app] Staged app already consumed."
    exit 0
  fi
  if [[ "$STAGED_APP" == "$MANAGED_STAGED_APP" && -f "$STATE_DIR/staged-version" ]]; then
    PREPARED_VERSION="$(cat "$STATE_DIR/staged-version")"
  fi
  rm -rf "$NEXT_APP"
  ditto "$STAGED_APP" "$NEXT_APP"
  release_stage_lock
  xattr -cr "$NEXT_APP" || true
  codesign --verify --deep --strict "$NEXT_APP"
}

if is_target_running; then
  case "$MODE" in
    immediate)
      echo "[swap-mac-app] $TARGET_APP is currently active; staged build ($VERSION) will swap once exited."
      exit 2
      ;;
    wait)
      echo "[swap-mac-app] Waiting for $TARGET_APP to exit before swapping to $VERSION..."
      while is_target_running; do
        sleep 10
      done
      sleep "$EXIT_SETTLE_SECONDS"
      ;;
    restart)
      if ((RESTART_GRACE_SECONDS > 0)); then
        sleep "$RESTART_GRACE_SECONDS"
      fi

      deadline=$((SECONDS + IDLE_TIMEOUT_SECONDS))
      idle_streak=0

      while true; do
        if ! is_target_running; then
          echo "[swap-mac-app] $TARGET_APP exited on its own; swapping without relaunch."
          sleep "$EXIT_SETTLE_SECONDS"
          break
        fi

        acquire_stage_lock
        if [[ ! -d "$STAGED_APP" ]]; then
          release_stage_lock
          echo "[swap-mac-app] Staged app already consumed."
          exit 0
        fi
        release_stage_lock

        active_count=""
        if ! has_independent_cli && active_count="$(count_active_work)" && [[ "$active_count" == "0" ]]; then
          idle_streak=$((idle_streak + 1))
        else
          idle_streak=0
        fi

        if ((idle_streak >= IDLE_CONFIRM_CHECKS)); then
          prepare_next_app
          NEXT_PREPARED=1

          if ! is_target_running; then
            echo "[swap-mac-app] $TARGET_APP exited during staging; swapping without relaunch."
            sleep "$EXIT_SETTLE_SECONDS"
            break
          fi

          # Re-check active work and independent CLI processes after ditto + codesign before sending SIGTERM.
          if has_independent_cli || ! active_count="$(count_active_work)" || [[ "$active_count" != "0" ]]; then
            echo "[swap-mac-app] Activity resumed during verification; deferring restart."
            rm -rf "$NEXT_APP"
            NEXT_PREPARED=0
            idle_streak=0
          else
            stop_running_app "T3 Code is idle" 0
            break
          fi
        fi

        if ((SECONDS >= deadline)); then
          echo "[swap-mac-app] Timed out waiting for T3 Code to become idle after ${IDLE_TIMEOUT_SECONDS}s (last active count: ${active_count:-query_error}); leaving staged."
          exit 2
        fi
        sleep "$IDLE_POLL_SECONDS"
      done
      ;;
    force-quit)
      prepare_next_app
      NEXT_PREPARED=1
      if ! is_target_running; then
        echo "[swap-mac-app] $TARGET_APP exited during staging; swapping without relaunch."
        sleep "$EXIT_SETTLE_SECONDS"
      else
        stop_running_app "Force-quitting T3 Code" 1
      fi
      ;;
  esac
fi

if ((NEXT_PREPARED == 0)); then
  prepare_next_app
fi

OLD_VERSION="$(read_installed_version)"
STATE_DB="$(resolve_db_path "$STATE_DB")"
capture_previous_db_snapshot
restore_db_from_snapshot

rm -rf "$PREV_APP"
if [[ -d "$TARGET_APP" ]]; then
  mv "$TARGET_APP" "$PREV_APP"
fi

finalize_install_metadata() {
  acquire_stage_lock
  if [[ "$STAGED_APP" == "$MANAGED_STAGED_APP" ]]; then
    local current_staged_version=""
    if [[ -f "$STATE_DIR/staged-version" ]]; then
      current_staged_version="$(cat "$STATE_DIR/staged-version" 2>/dev/null || true)"
    fi
    if [[ -z "$current_staged_version" || -z "$PREPARED_VERSION" || "$current_staged_version" == "$PREPARED_VERSION" ]]; then
      rm -rf "$STAGED_APP"
      rm -f "$STATE_DIR/staged-version"
    fi
  else
    rm -rf "$STAGED_APP"
  fi
  release_stage_lock
  if [[ -n "$PREPARED_VERSION" ]]; then
    printf '%s\n' "$PREPARED_VERSION" > "$STATE_DIR/installed-mac-version"
  fi
}

if mv "$NEXT_APP" "$TARGET_APP"; then
  if ((SHOULD_RELAUNCH == 1)); then
    echo "[swap-mac-app] Installed $TARGET_APP (${PREPARED_VERSION:-unknown}); relaunching..."
    # Keep PREV_APP and staged metadata until relaunch succeeds so rollback stays intact.
    if relaunch_target_app; then
      SWAP_COMMITTED=1
      clear_update_markers 1
      finalize_install_metadata
      retain_previous_slot
      SHOULD_RELAUNCH=0
      trap - EXIT
      cleanup_artifacts_and_unlock
    else
      echo "[swap-mac-app] Relaunch failed; restoring previous app." >&2
      rm -rf "$TARGET_APP"
      if [[ -d "$PREV_APP" ]]; then
        mv "$PREV_APP" "$TARGET_APP"
      fi
      db_revert_ok=1
      if ! revert_restored_db; then
        db_revert_ok=0
      fi
      SHOULD_RELAUNCH=0
      trap - EXIT
      cleanup_artifacts_and_unlock
      if ((db_revert_ok == 1)) && [[ -d "$TARGET_APP" ]] && relaunch_target_app; then
        clear_update_markers 1
      else
        clear_update_markers 0
      fi
      exit 1
    fi
  else
    SWAP_COMMITTED=1
    finalize_install_metadata
    retain_previous_slot
    echo "[swap-mac-app] Installed $TARGET_APP (${PREPARED_VERSION:-unknown})."
    trap - EXIT
    cleanup_artifacts_and_unlock
  fi
else
  if [[ -d "$PREV_APP" && ! -d "$TARGET_APP" ]]; then
    mv "$PREV_APP" "$TARGET_APP"
  fi
  if ! revert_restored_db; then
    SHOULD_RELAUNCH=0
  fi
  echo "[swap-mac-app] Failed to move $NEXT_APP into $TARGET_APP; restored previous app." >&2
  exit 1
fi
