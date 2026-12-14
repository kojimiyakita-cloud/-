#!/bin/bash
# KoeNote をダブルクリックで起動する（Mac 用）。
# このファイルと同じフォルダで小さなサーバーを動かし、Chrome で開きます。
# 使い終わったら、このターミナルのウィンドウを閉じてください。

cd "$(dirname "$0")" || exit 1
PORT=8000
URL="http://localhost:$PORT"

if lsof -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1; then
  echo "KoeNote はすでに起動しています。"
else
  python3 -m http.server $PORT >/dev/null 2>&1 &
  SERVER=$!
  trap 'kill $SERVER 2>/dev/null' EXIT HUP INT TERM
  # サーバーが立ち上がるまで少し待つ
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    lsof -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1 && break
    sleep 0.5
  done
fi

open -a "Google Chrome" "$URL" 2>/dev/null || open "$URL"

echo ""
echo "KoeNote を開きました： $URL"
echo "使い終わったら、このウィンドウを閉じてください。"
[ -n "$SERVER" ] && wait $SERVER
