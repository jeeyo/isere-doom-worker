# Multiplayer Doom's message router as an isère app: the JavaScript in app/, built into firmware
# for a board (or into a Linux binary). The game itself is WebAssembly running in each player's
# browser; this relays their packets over WebSockets.
#
#   cmake -B build                                   # Linux, QuickJS
#   cmake -B build-k64f -DISERE_BOARD=frdm-k64f -DJS_RUNTIME=jerryscript
#   cmake --build build-k64f
cmake_minimum_required(VERSION 3.19)

# finds isère (ISERE_PATH, ./isere, or GitHub) and sets up the board's toolchain
include(isere_import.cmake)

project(isere_doom_worker C CXX ASM)

isere_init()
isere_add_app(isere_doom_worker APP_DIRS app)
