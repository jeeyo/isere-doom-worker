#!/usr/bin/env bash
#
# Builds Cloudflare's doom-wasm (the game client) into client/dist/: websockets-doom.js,
# websockets-doom.wasm and default.cfg. Needs Docker; Emscripten runs in the official
# emscripten/emsdk image, at a version from the client's own time (its build flags predate
# Emscripten 3.1.27). The source is cloned at a pinned commit into client/doom-wasm/.
#
#   client/build-wasm.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO=https://github.com/cloudflare/doom-wasm.git
COMMIT=65e0d3a                 # cloudflare/doom-wasm main, checked 2026-11-30
EMSDK=emscripten/emsdk:3.1.20

if [ ! -d "$HERE/doom-wasm/.git" ]; then
  git clone "$REPO" "$HERE/doom-wasm"
fi
git -C "$HERE/doom-wasm" fetch --depth 1 origin "$COMMIT" 2>/dev/null || true
git -C "$HERE/doom-wasm" checkout --quiet "$COMMIT"

# the image is amd64 only; Docker on Apple silicon emulates it
docker run --rm --platform linux/amd64 -v "$HERE/doom-wasm":/src -w /src "$EMSDK" bash -c '
  set -e
  apt-get update
  apt-get install -y autoconf automake libtool pkg-config
  ./scripts/build.sh
'

mkdir -p "$HERE/dist"
cp "$HERE/doom-wasm/src/websockets-doom.js" "$HERE/doom-wasm/src/websockets-doom.wasm" \
   "$HERE/doom-wasm/src/default.cfg" "$HERE/dist/"
ls -la "$HERE/dist"
