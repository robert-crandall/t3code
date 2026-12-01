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
  local uid_num plist_tmp
  uid_num="$(id -u)"
  plist_tmp="${PLIST_PATH}.tmp.$$"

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
    printf '    <string>--restart-when-idle</string>\n'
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
  echo "[swap-mac-app] Scheduled launchd idle-restart worker (${LAUNCHD_LABEL}) for ${VERSION:-unknown}; log: $LOG_FILE"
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

if [[ "$MODE" == "restart" && "${T3CODE_MAC_SWAP_SUPERVISED:-0}" != "1" ]]; then
  if is_target_running; then
    if ! acquire_lock; then
      echo "[swap-mac-app] Another swapper is already waiting/running."
      exit 0
    fi
    spawn_launchd_restart
    exit 0
  fi
fi

if [[ "$MODE" == "restart" ]]; then
  # Detach stdio from any parent pipe so quitting the app never sends SIGHUP/SIGPIPE
  # before the swap and relaunch complete.
  trap '' HUP PIPE
  exec </dev/null >>"$LOG_FILE" 2>&1
  echo "[swap-mac-app] $(date -u '+%Y-%m-%dT%H:%M:%SZ') Starting --restart-when-idle (${VERSION:-unknown})."
fi

LOCK_WAIT_SECONDS=0
if [[ "$MODE" == "restart" && "${T3CODE_MAC_SWAP_SUPERVISED:-0}" == "1" ]]; then
  # Allow the parent invocation to finish launchctl bootstrap and exit before acquiring fd 9.
  LOCK_WAIT_SECONDS=5
fi

if ! acquire_lock "$LOCK_WAIT_SECONDS"; then
  echo "[swap-mac-app] Another swapper is already waiting/running."
  exit 0
fi

TARGET_PARENT="$(dirname "$TARGET_APP")"
TARGET_NAME="$(basename "$TARGET_APP")"
NEXT_APP="$TARGET_PARENT/.${TARGET_NAME}.next"
PREV_APP="$TARGET_PARENT/.${TARGET_NAME}.prev"

SHOULD_RELAUNCH=0
NEXT_PREPARED=0
UPDATE_MARKERS_WRITTEN=0
PREPARED_VERSION="$VERSION"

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
  rm -rf "$NEXT_APP"
  if [[ -d "$PREV_APP" && ! -d "$TARGET_APP" ]]; then
    mv "$PREV_APP" "$TARGET_APP" || true
  fi
  if [[ "${T3CODE_MAC_SWAP_SUPERVISED:-0}" == "1" ]]; then
    rm -f "$PLIST_PATH"
  fi
  release_stage_lock
  release_lock
}

relaunch_target_app() {
  if [[ -n "${T3CODE_HOME:-}" ]]; then
    open -g --env "T3CODE_HOME=$T3CODE_HOME_DIR" -a "$TARGET_APP" 9>&-
  else
    open -g -a "$TARGET_APP" 9>&-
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
            main_pids=()
            while IFS= read -r pid; do
              [[ -n "$pid" ]] && main_pids+=("$pid")
            done < <(find_main_pids)

            if ((${#main_pids[@]} == 0)); then
              echo "[swap-mac-app] Could not identify main process for $TARGET_APP; leaving staged." >&2
              exit 2
            fi

            echo "[swap-mac-app] T3 Code is idle; sending SIGTERM to PID(s): ${main_pids[*]}."
            write_update_markers
            SHOULD_RELAUNCH=1
            kill -TERM "${main_pids[@]}" 2>/dev/null || true

            quit_deadline=$((SECONDS + QUIT_TIMEOUT_SECONDS))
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
  esac
fi

if ((NEXT_PREPARED == 0)); then
  prepare_next_app
fi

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
      clear_update_markers 1
      finalize_install_metadata
      rm -rf "$PREV_APP"
      SHOULD_RELAUNCH=0
      trap - EXIT
      cleanup_artifacts_and_unlock
    else
      echo "[swap-mac-app] Relaunch failed; restoring previous app." >&2
      rm -rf "$TARGET_APP"
      if [[ -d "$PREV_APP" ]]; then
        mv "$PREV_APP" "$TARGET_APP"
      fi
      SHOULD_RELAUNCH=0
      trap - EXIT
      cleanup_artifacts_and_unlock
      if [[ -d "$TARGET_APP" ]] && relaunch_target_app; then
        clear_update_markers 1
      else
        clear_update_markers 0
      fi
      exit 1
    fi
  else
    finalize_install_metadata
    rm -rf "$PREV_APP"
    echo "[swap-mac-app] Installed $TARGET_APP (${PREPARED_VERSION:-unknown})."
    trap - EXIT
    cleanup_artifacts_and_unlock
  fi
else
  if [[ -d "$PREV_APP" && ! -d "$TARGET_APP" ]]; then
    mv "$PREV_APP" "$TARGET_APP"
  fi
  echo "[swap-mac-app] Failed to move $NEXT_APP into $TARGET_APP; restored previous app." >&2
  exit 1
fi
