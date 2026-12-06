#!/usr/bin/env bash

# ==============================================================================
# SyncInk Ticket Bot - 24/7 Keepalive & Auto-Updater for Termux / Linux
# ==============================================================================

if command -v termux-wake-lock >/dev/null 2>&1; then
  termux-wake-lock
  echo -e "\033[1;32m[Termux]\033[0m Wake lock acquired (Android CPU sleep disabled)"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR" || exit 1

echo "=================================================="
echo "    Starting SyncInk Ticket Bot (Keepalive)       "
echo "=================================================="

if [ ! -d "node_modules" ]; then
  echo "[Setup] Installing node modules..."
  npm install
fi

check_and_update() {
  git fetch origin main --quiet 2>/dev/null || return 1
  local LOCAL_HASH REMOTE_HASH
  LOCAL_HASH=$(git rev-parse HEAD 2>/dev/null)
  REMOTE_HASH=$(git rev-parse origin/main 2>/dev/null)

  if [ -n "$LOCAL_HASH" ] && [ -n "$REMOTE_HASH" ] && [ "$LOCAL_HASH" != "$REMOTE_HASH" ]; then
    echo "[Auto-Updater] New commits detected ($LOCAL_HASH -> $REMOTE_HASH)..."
    git reset --hard origin/main
    if git diff --name-only "$LOCAL_HASH" "$REMOTE_HASH" 2>/dev/null | grep -q "package.json"; then
      echo "[Auto-Updater] Installing updated dependencies..."
      npm install
    fi
    return 0
  fi
  return 1
}

POLL_INTERVAL=30

while true; do
  check_and_update || true
  echo "[Server] Starting SyncInk Ticket Bot on port ${PORT:-3000}..."
  node src/index.js &
  BOT_PID=$!

  trap 'echo "Shutting down SyncInk Ticket Bot..."; kill $BOT_PID 2>/dev/null; exit 0' SIGINT SIGTERM

  RELOAD=false
  while kill -0 "$BOT_PID" 2>/dev/null; do
    sleep "$POLL_INTERVAL"
    if check_and_update; then
      echo "[Server] Restarting bot for new update..."
      kill "$BOT_PID" 2>/dev/null
      wait "$BOT_PID" 2>/dev/null
      RELOAD=true
      break
    fi
  done

  wait "$BOT_PID" 2>/dev/null || true
  if [ "$RELOAD" = false ]; then
    echo "[Server] Bot stopped. Restarting in 5s..."
    sleep 5
  fi
done
