#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
LOG_FILE="$PROJECT_DIR/back-debug.log"
PID_FILE="/tmp/wrd-host.pid"
SAFE_PID_FILE="/tmp/wrd-safe-host.pid"
HOST_STATUS_URL="http://127.0.0.1:8080/api/status"
source "$PROJECT_DIR/scripts/lib-host-launchctl.sh"
source "$PROJECT_DIR/scripts/lib-safe-wrd.sh"

echo "=== Restarting host launchagent ==="
echo "host_lifecycle event=restart-requested supervisor=helper pid=$$ reason=explicit-local-restart" >> "$LOG_FILE"
if wrd_host_launchctl_restart; then
    rm -f "$PID_FILE"
    rm -f "$SAFE_PID_FILE"
else
    HOST_RESTART_STATUS=$?
    echo "Host launchagent restart failed (exit $HOST_RESTART_STATUS); reconciling PID files" >&2
    LIVE_HOST_PID=$(wrd_safe_find_host_pid "$PROJECT_DIR" || true)
    if wrd_safe_pid_is_running "$LIVE_HOST_PID"; then
        if ! wrd_safe_write_pid_file "$PID_FILE" "$LIVE_HOST_PID"; then
            echo "warning: could not refresh $PID_FILE" >&2
        fi
        if ! wrd_safe_write_pid_file "$SAFE_PID_FILE" "$LIVE_HOST_PID"; then
            echo "warning: could not refresh $SAFE_PID_FILE" >&2
        fi
    elif ! rm -f "$PID_FILE" "$SAFE_PID_FILE"; then
        echo "warning: could not clear stale Host PID files" >&2
    fi
    exit "$HOST_RESTART_STATUS"
fi

NEW_PID=""
for _ in $(seq 1 30); do
    NEW_PID=$(wrd_safe_find_host_pid "$PROJECT_DIR" || true)
    if wrd_safe_pid_is_running "$NEW_PID"; then
        wrd_safe_write_pid_file "$PID_FILE" "$NEW_PID"
        wrd_safe_write_pid_file "$SAFE_PID_FILE" "$NEW_PID"
        break
    fi
    sleep 1
done

HOST_ONLINE=0
if wrd_safe_pid_is_running "$NEW_PID"; then
    HOST_STATUS_BODY=""
    for _ in $(seq 1 30); do
        HOST_STATUS_BODY=$(curl -fsS "$HOST_STATUS_URL" 2>/dev/null || true)
        case "$HOST_STATUS_BODY" in
            *'"hostOnline":true'*)
                HOST_ONLINE=1
                break
                ;;
        esac
        sleep 1
    done
fi

if wrd_safe_pid_is_running "$NEW_PID" && [ "$HOST_ONLINE" -eq 1 ]; then
    echo "Host started with PID: $NEW_PID"
    echo "Log: $LOG_FILE"
else
    echo "Host failed to reconnect; api status:"
    curl -fsS "$HOST_STATUS_URL" 2>/dev/null || echo "api status unavailable"
    echo
    echo "Host failed to stay running; tailing log:"
    tail -n 80 "$LOG_FILE"
    exit 1
fi
