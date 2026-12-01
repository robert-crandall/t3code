#!/usr/bin/env bash
set -euo pipefail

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

STATE_DIR="${T3CODE_MAC_STATE_DIR:-$HOME/.local/state/t3code-custom}"
TARGET_APP="${T3CODE_MAC_TARGET_APP:-/Applications/T3 Code (Beta).app}"
TARGET_APP="${TARGET_APP%/}"
STATE_DB="${T3CODE_MAC_STATE_DB:-$HOME/.t3/userdata/statev2.sqlite}"
STAGED_APP="${POSITIONAL[0]:-$STATE_DIR/staged/T3 Code (Beta).app}"
VERSION="${POSITIONAL[1]:-}"
LOCK_DIR="$STATE_DIR/swap.lock"
LOG_FILE="${T3CODE_MAC_SWAP_LOG:-$STATE_DIR/swap-mac-app.log}"

RESTART_GRACE_SECONDS="${T3CODE_MAC_RESTART_GRACE_SECONDS:-10}"
IDLE_POLL_SECONDS="${T3CODE_MAC_IDLE_POLL_SECONDS:-5}"
IDLE_CONFIRM_CHECKS="${T3CODE_MAC_IDLE_CONFIRM_CHECKS:-2}"
IDLE_TIMEOUT_SECONDS="${T3CODE_MAC_IDLE_TIMEOUT_SECONDS:-900}"
QUIT_TIMEOUT_SECONDS="${T3CODE_MAC_QUIT_TIMEOUT_SECONDS:-25}"
EXIT_SETTLE_SECONDS="${T3CODE_MAC_EXIT_SETTLE_SECONDS:-2}"

mkdir -p "$STATE_DIR"

if [[ -z "$VERSION" && -f "$STATE_DIR/staged-version" ]]; then
  VERSION="$(cat "$STATE_DIR/staged-version")"
fi

if [[ "$MODE" == "restart" ]]; then
  # Detach stdio from any parent agent/server pipe so quitting the app never
  # sends SIGHUP/SIGPIPE before the swap and relaunch complete.
  trap '' HUP PIPE
  exec </dev/null >>"$LOG_FILE" 2>&1
  echo "[swap-mac-app] $(date -u '+%Y-%m-%dT%H:%M:%SZ') Starting --restart-when-idle (${VERSION:-unknown})."
fi

if [[ ! -d "$STAGED_APP" ]]; then
  echo "[swap-mac-app] No staged app at $STAGED_APP; nothing to swap."
  exit 0
fi

list_matching_pids() {
  local prefix="$1"
  local exclude_subprocesses="$2"
  ps -ww -axo pid=,command= | awk -v prefix="$prefix" -v excl="$exclude_subprocesses" '
    {
      pid = $1
      sub(/^[[:space:]]*[0-9]+[[:space:]]+/, "")
      if (index($0, prefix) != 1) next
      if (excl == "1" && $0 ~ /(^|[[:space:]])(--bootstrap-fd|--type=|--require)([[:space:]]|=|$)/) next
      print pid
    }
  '
}

is_target_running() {
  [[ -n "$(list_matching_pids "$TARGET_APP/Contents/" 0)" ]]
}

find_main_pids() {
  list_matching_pids "$TARGET_APP/Contents/MacOS/" 1
}

count_active_work() {
  if [[ ! -f "$STATE_DB" ]]; then
    return 1
  fi
  local count
  count="$(sqlite3 -readonly -cmd ".timeout 2000" "$STATE_DB" "
    SELECT
      (SELECT COUNT(*) FROM orchestration_v2_projection_runs WHERE status IN ('preparing', 'queued', 'starting', 'running'))
      + (SELECT COUNT(*) FROM orchestration_v2_projection_subagents WHERE status IN ('pending', 'running'))
      + (SELECT COUNT(*) FROM workflow_runs WHERE status = 'running')
      + (SELECT COUNT(*) FROM scheduled_tasks WHERE last_run_status = 'running');
  " 2>/dev/null)" || return 1
  if [[ ! "$count" =~ ^[0-9]+$ ]]; then
    return 1
  fi
  printf '%s\n' "$count"
}

if [[ "$MODE" == "immediate" ]] && is_target_running; then
  echo "[swap-mac-app] $TARGET_APP is currently active; staged build ($VERSION) will swap once exited."
  exit 2
fi

acquire_lock() {
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    printf '%s\n' "$$" > "$LOCK_DIR/pid"
    return 0
  fi
  local lock_pid=""
  if [[ -f "$LOCK_DIR/pid" ]]; then
    lock_pid="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
  else
    sleep 1
    lock_pid="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
  fi
  if [[ -n "$lock_pid" && "$lock_pid" =~ ^[0-9]+$ ]] && ! kill -0 "$lock_pid" 2>/dev/null; then
    echo "[swap-mac-app] Clearing stale lock from exited PID $lock_pid."
    rm -rf "$LOCK_DIR"
    if mkdir "$LOCK_DIR" 2>/dev/null; then
      printf '%s\n' "$$" > "$LOCK_DIR/pid"
      return 0
    fi
  fi
  return 1
}

if ! acquire_lock; then
  echo "[swap-mac-app] Another swapper is already waiting/running."
  exit 0
fi

TARGET_PARENT="$(dirname "$TARGET_APP")"
TARGET_NAME="$(basename "$TARGET_APP")"
NEXT_APP="$TARGET_PARENT/.${TARGET_NAME}.next"
PREV_APP="$TARGET_PARENT/.${TARGET_NAME}.prev"

cleanup() {
  rm -rf "$NEXT_APP"
  rm -f "$LOCK_DIR/pid"
  rmdir "$LOCK_DIR" 2>/dev/null || true
}
trap cleanup EXIT

prepare_next_app() {
  rm -rf "$NEXT_APP"
  ditto "$STAGED_APP" "$NEXT_APP"
  xattr -cr "$NEXT_APP" || true
  codesign --verify --deep --strict "$NEXT_APP"
}

SHOULD_RELAUNCH=0
NEXT_PREPARED=0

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

        if [[ ! -d "$STAGED_APP" ]]; then
          echo "[swap-mac-app] Staged app already consumed."
          exit 0
        fi

        active_count=""
        if active_count="$(count_active_work)" && [[ "$active_count" == "0" ]]; then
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

          # Re-check active work after ditto + codesign before sending SIGTERM.
          if ! active_count="$(count_active_work)" || [[ "$active_count" != "0" ]]; then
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
            SHOULD_RELAUNCH=1
            kill -TERM "${main_pids[@]}" 2>/dev/null || true

            quit_deadline=$((SECONDS + QUIT_TIMEOUT_SECONDS))
            while is_target_running; do
              if ((SECONDS >= quit_deadline)); then
                echo "[swap-mac-app] $TARGET_APP did not exit within ${QUIT_TIMEOUT_SECONDS}s; leaving staged." >&2
                exit 2
              fi
              sleep 1
            done
            sleep "$EXIT_SETTLE_SECONDS"
            break
          fi
        fi

        if ((SECONDS >= deadline)); then
          echo "[swap-mac-app] Timed out waiting for T3 Code to become idle after ${IDLE_TIMEOUT_SECONDS}s; leaving staged."
          exit 2
        fi
        sleep "$IDLE_POLL_SECONDS"
      done
      ;;
  esac
fi

if [[ ! -d "$STAGED_APP" ]]; then
  echo "[swap-mac-app] Staged app already consumed."
  exit 0
fi

if [[ -z "$VERSION" && -f "$STATE_DIR/staged-version" ]]; then
  VERSION="$(cat "$STATE_DIR/staged-version")"
fi

if ((NEXT_PREPARED == 0)); then
  prepare_next_app
fi

rm -rf "$PREV_APP"
if [[ -d "$TARGET_APP" ]]; then
  mv "$TARGET_APP" "$PREV_APP"
fi

if mv "$NEXT_APP" "$TARGET_APP"; then
  rm -rf "$PREV_APP" "$STAGED_APP"
  rm -f "$STATE_DIR/staged-version"
  if [[ -n "$VERSION" ]]; then
    printf '%s\n' "$VERSION" > "$STATE_DIR/installed-mac-version"
  fi
  echo "[swap-mac-app] Installed $TARGET_APP (${VERSION:-unknown})."
  if ((SHOULD_RELAUNCH == 1)); then
    echo "[swap-mac-app] Relaunching $TARGET_APP..."
    open -g -a "$TARGET_APP"
  fi
else
  if [[ -d "$PREV_APP" && ! -d "$TARGET_APP" ]]; then
    mv "$PREV_APP" "$TARGET_APP"
  fi
  echo "[swap-mac-app] Failed to move $NEXT_APP into $TARGET_APP; restored previous app." >&2
  if ((SHOULD_RELAUNCH == 1)) && [[ -d "$TARGET_APP" ]]; then
    open -g -a "$TARGET_APP" || true
  fi
  exit 1
fi
