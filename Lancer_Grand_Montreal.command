#!/bin/zsh
# Lance l'application Grand Montréal Live (Métro, REM, STM, RTL, STL)

APP_DIR="/Volumes/Miranda/Shared with Antigravity/grand-montreal-live"
PORT=8770
PYTHON_BIN="/opt/homebrew/bin/python3"
[ -x "$PYTHON_BIN" ] || PYTHON_BIN="/usr/bin/python3"

clear
echo "====================================================="
echo "   Grand Montréal Live — Métro, REM, STM, RTL, STL"
echo "====================================================="
echo ""

if [ ! -f "${APP_DIR}/server.py" ]; then
  echo "ERREUR : le volume /Volumes/Miranda ne semble pas monté."
  read -k 1 "?Appuie sur une touche pour fermer..."
  exit 1
fi

LOCAL_IP=$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || ifconfig | awk '/inet / && !/127.0.0.1/ {print $2; exit}')

echo "  Sur ce Mac   : http://127.0.0.1:${PORT}"
if [ -n "$LOCAL_IP" ]; then
  echo "  Sur le Wi-Fi : http://${LOCAL_IP}:${PORT}"
fi
echo ""

if curl -sf --max-time 2 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
  echo "Le serveur Grand Montréal Live tourne déjà !"
  open "http://127.0.0.1:${PORT}"
  exit 0
fi

OLD_PIDS=$(lsof -iTCP:${PORT} -sTCP:LISTEN -t 2>/dev/null)
if [ -n "$OLD_PIDS" ]; then
  kill $OLD_PIDS 2>/dev/null
  sleep 0.5
fi

echo "Démarrage du serveur… (laisse cette fenêtre ouverte pour le Wi-Fi)"
echo "Appuie sur Ctrl+C pour arrêter."
echo ""

(
  for i in {1..20}; do
    if curl -sf --max-time 1 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
      open "http://127.0.0.1:${PORT}"
      break
    fi
    sleep 0.25
  done
) &

"$PYTHON_BIN" "${APP_DIR}/server.py"
