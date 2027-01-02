# Multiplayer Doom's message router as an isère app: the JavaScript in app/, built into firmware
# for a board (or into a Linux binary). The game itself is WebAssembly running in each player's
# browser; this relays their packets over WebSockets.
#
#   cmake -B build                                   # Linux, QuickJS
#   cmake -B build-k64f -DISERE_BOARD=frdm-k64f -DISERE_JS_ENGINE=jerryscript
#   cmake --build build-k64f
#
# DOOM_KEY (the environment, or -DDOOM_KEY=...) sets doom_key. Boards behind one gateway need
# the same one. boards/<board>.json sets what else differs per board, over isere.json.
cmake_minimum_required(VERSION 3.19)

# isère, from the isere/ submodule (or ISERE_PATH), and the board's toolchain
include(isere/cmake/isere_import.cmake)

project(isere_doom_worker C CXX ASM)

# Ping every 2 s (isère's default is 30) and drop a socket after two silent intervals: a player
# whose network vanished frees their seat in 4 to 6 s, never before Doom's own 4 s timeout.
add_compile_definitions(ISERE_WS_PING_MS=2000)

isere_init()

include(cmake/manifest.cmake)
doom_manifest("${CMAKE_BINARY_DIR}/isere.json")
isere_add_app(isere_doom_worker APP_DIRS app MANIFEST "${CMAKE_BINARY_DIR}/isere.json")
