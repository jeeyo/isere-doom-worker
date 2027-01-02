#!/usr/bin/env bash
#
# Plays Doom through the router on this machine: starts isere-doom-worker's Linux build
# (in Docker, as isère's Linux target needs) on port 8080 and serves this launcher on
# port 8000 over plain HTTP. Open http://localhost:8000/, host a game, open the join link
# in another tab or browser.
#
#   client/serve.sh [quickjs|jerryscript]      (default jerryscript, the board's engine)
#
# Needs client/build-wasm.sh and client/fetch-iwad.sh to have run, and isère's Linux
# Docker image (in isère: docker build -t isere-linux -f tools/linux.Dockerfile tools).
# ISERE_PATH picks the isère checkout (default: the isere/ submodule).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
APP="$(cd "$HERE/.." && pwd)"
ISERE="$(cd "${ISERE_PATH:-$APP/isere}" && pwd)"
RUNTIME="${1:-jerryscript}"

for f in websockets-doom.js websockets-doom.wasm default.cfg freedm.wad; do
  [ -f "$HERE/dist/$f" ] || { echo "missing client/dist/$f: run client/build-wasm.sh and client/fetch-iwad.sh" >&2; exit 1; }
done

docker rm -f isere-doom-worker >/dev/null 2>&1 || true
docker run -d --name isere-doom-worker -p 8080:8080 -v "$APP":/app -v "$ISERE":/isere -w /app isere-linux bash -c "
  cmake -S /app -B /app/build-docker-$RUNTIME -DISERE_PATH=/isere -DISERE_JS_ENGINE=$RUNTIME > /dev/null &&
  cmake --build /app/build-docker-$RUNTIME -j > /dev/null &&
  exec /app/build-docker-$RUNTIME/isere_doom_worker
" > /dev/null
echo "building and starting the router (docker logs -f isere-doom-worker) ..."
for i in $(seq 300); do
  curl -sf -o /dev/null http://127.0.0.1:8080/__version && break
  sleep 1
done
curl -sf http://127.0.0.1:8080/__version || { docker logs isere-doom-worker | tail -20; exit 1; }
echo
echo "router: http://localhost:8080   launcher: http://localhost:8000/   (Ctrl-C stops both)"
trap 'docker rm -f isere-doom-worker > /dev/null' EXIT
cd "$HERE" && python3 -m http.server 8000 --bind 127.0.0.1
