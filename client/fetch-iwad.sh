#!/usr/bin/env bash
#
# Fetches the game data into client/dist/: FreeDM, Freedoom's deathmatch IWAD (BSD
# licence), from Freedoom's GitHub release, checked against the release's own checksums.
# Any Doom IWAD works; to use another, put it in client/dist/ and pass ?iwad=<file>.
#
#   client/fetch-iwad.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
VERSION=0.13.0
BASE="https://github.com/freedoom/freedoom/releases/download/v$VERSION"
WORK="$HERE/.download"
mkdir -p "$WORK"
trap 'rm -rf "$WORK"' EXIT

curl -fsSL -o "$WORK/freedm.zip" "$BASE/freedm-$VERSION.zip"
curl -fsSL -o "$WORK/CHECKSUM" "$BASE/freedoom-$VERSION-CHECKSUM"
want="$(grep "freedm-$VERSION.zip" "$WORK/CHECKSUM" | grep -oE '[0-9a-f]{64}' | head -1)"
have="$(shasum -a 256 "$WORK/freedm.zip" | cut -d' ' -f1)"
if [ -z "$want" ] || [ "$want" != "$have" ]; then
  echo "checksum mismatch for freedm-$VERSION.zip: want '$want', have '$have'" >&2
  exit 1
fi

mkdir -p "$HERE/dist"
unzip -j -o "$WORK/freedm.zip" '*/freedm.wad' -d "$HERE/dist"
ls -la "$HERE/dist/freedm.wad"
