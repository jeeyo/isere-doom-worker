# isere-doom-worker

The server side of multiplayer Doom, on a microcontroller: the WebSocket message router behind Cloudflare's [WebAssembly Doom](https://blog.cloudflare.com/doom-multiplayer-workers), as an [isère](https://github.com/jeeyo/isere) app. Doom runs in each player's browser; the board relays their network packets.

It is written fresh from the protocol (no code is taken from Cloudflare's router), with the same HTTP API and framing, so doom-wasm talks to it unchanged.

## Endpoints

| | |
|---|---|
| `GET /api/play` | a seat in the one shared room: `{"seat": "host", "room"}` for the first player, `{"seat": "join", "room"}` for the second, `{"full": true}` for everyone else. `{"wait": true}`: the host is still connecting, ask again. `?look=1` takes no seat and answers `{"full"}`. |
| `GET /api/newroom` | `{"room": "<id>-<check>"}`: a new room. The check is the first 4 bytes of SHA-256(id + `doom_key`), so rooms can't be guessed. |
| `GET /api/room/<room>` | `{"room", "gameStarted", "players"}` |
| `GET /api/room/<room>/started` | marks the game started |
| `GET /api/ws/<room>` | the WebSocket every player opens: doom-wasm's `-wss ws://<board>:8080/api/ws/<room>` |
| `GET /api/space` | for a gateway's health check: 200, or 404 when no other room has fit for 3 s |

The same endpoints are also under `/doom` (`/doom/api/newroom`), for a site that has other things too.

A board with no space for another room answers 429 to `newroom` and to a new room's first player; a full room answers 503.

Every message is `[to u32 LE][from u32 LE][Doom packet]`. The router strips `to` and sends `[from][packet]` to the socket that sends as `to`. A player who reconnects gets their peer id back with their first packet, even if their old socket still looks open. The host is peer 1: its hello (from 1 to 0) restarts the game and closes everyone else in the room with code 4000. JSON answers carry `Access-Control-Allow-Origin: *`.

Cloudflare keeps each room in a Durable Object. isère runs one warm engine instance, so the rooms live in a module-level `Map` in `app/index.js`. Unlike Cloudflare's router, a player who leaves is removed from the room, and an empty room is forgotten.

## Config (`isere.json` → `env`)

| Key | Default | |
|---|---|---|
| `doom_key` | `""` | Secret for room ids. Empty: a random one at boot, so rooms end with a restart. |
| `max_rooms` | 4 | Rooms with players at once. |
| `max_peers_per_room` | 8 | Sockets per room. A board's connection limit comes first: isère keeps one connection for plain HTTP, so the FRDM-K64F (4 connections) holds 3 sockets. |

`boards/<board>.json` overrides these for one kind of board, and `DOOM_KEY` in the environment sets `doom_key` at build time, so it needn't be committed.

## Several boards

Boards share nothing but `doom_key`, so any number of them can sit behind a gateway, if it:

- sends every request for a room to the same board, and `newroom` to any board with space;
- tries another board on 429, never on 503;
- closes a dead board's connections within about a second. The players then reconnect by themselves, and their packets rebuild the room on the board they land on, as long as that is the same one for all of them. Doom gives up after 4 s.

## The game client

The Doom client is not served from the board: it is several megabytes of WebAssembly plus the WAD, more than a board's flash. Serve it from another machine. For a board reached directly that has to be over **plain HTTP**, because browsers refuse `ws://` from an `https://` page and the board has no TLS yet. Behind a proxy with TLS, as at [jeee.you/doom](https://jeee.you/doom/), serve `client/index.html` and `client/dist/` at `/doom/` and send `/doom/api/` to the board: the launcher then looks for its router there.

`client/` has what that takes, and plays a game on one machine:

```sh
client/build-wasm.sh       # Cloudflare's doom-wasm at a pinned commit, built with Emscripten 3.1.20 in Docker
client/fetch-iwad.sh       # FreeDM, Freedoom's deathmatch IWAD (BSD), checked against its release checksums
client/serve.sh            # the router's Linux build in Docker on :8080, the launcher on :8000
```

Open `http://localhost:8000/` in two windows. The first waits, the second starts the game, and a third sees that the room is full: Doom takes no players into a running game. When a player leaves, or is gone for 5 s, the game ends and the room is free again. Keep both windows visible, as a hidden tab stops running the game and gives up its seat after a while. To use a board as the router, open `http://localhost:8000/?router=<board ip>:8080`. `client/index.html` passes doom-wasm `-server -deathmatch -nodes 2` for the host and `-connect 1` for players, both with `-wss ws://<router>/api/ws/<room>`.

Tested on 30 November 2026 with JerryScript in Docker: two browser tabs played a FreeDM deathmatch through the router, about 70 packets a second, all relayed.

## Relay performance

`node tools/bench-relay.mjs --build build`, 20 s per mode, 24-byte packets, isère's Linux build in Docker (colima, Apple-silicon Mac). **paced** is a real game's load: a host and three players at Doom's 35 tics a second, 2 × 3 packets a tic. **flood** bounces packets between one player and the host as fast as the router relays them, 8 in flight. CPU per message is the JS listener's stretch, from `/__metrics`. No packet was lost, duplicated or reordered.

| engine | mode | messages/s relayed | p50 | p99 | CPU per message | min free heap |
|---|---|---:|---:|---:|---:|---:|
| quickjs | paced, 4 peers | 210 | 0.40 ms | 1.30 ms | 39.1 µs | 16066 KB |
| quickjs | flood, window 8 | 211620 | 0.03 ms | 0.09 ms | 3.4 µs | 16066 KB |
| jerryscript | paced, 4 peers | 210 | 0.49 ms | 1.48 ms | 82.5 µs | 15854 KB |
| jerryscript | flood, window 8 | 82871 | 0.09 ms | 0.21 ms | 11.7 µs | 15854 KB |

Paced CPU per message is about ten times flood's, most likely because each paced message finds the caches cold after a 28 ms gap. Board figures are still to come.

## Build, run, test

Needs isère with WebSockets (`WebSocketPair`): isère's `main` since jeeyo/isere#39.

```sh
git submodule update --init isere
git -C isere submodule update --init 3rdparty/FreeRTOS 3rdparty/quickjs 3rdparty/jerryscript 3rdparty/mbedtls 3rdparty/lwip

cmake -B build -DISERE_JS_ENGINE=jerryscript && cmake --build build -j    # Linux (in Docker on a Mac)
./build/isere_doom_worker &
ISERE_URL=http://127.0.0.1:8080 node --test tests/router.test.mjs   # a host and three players at 35 tics/s
node tools/bench-relay.mjs --url http://127.0.0.1:8080               # latency, ceiling, CPU per message
```

To build against another isère checkout, add `-DISERE_PATH=<path>`. Building for the board, flashing it and reading its log are in isère's [FRDM-K64F guide](https://github.com/jeeyo/isere/blob/main/portable/frdm-k64f/AGENTS.md); set `DOOM_KEY` when you build. The rest of developing an isère app is in its [`AGENTS.md`](https://github.com/jeeyo/isere/blob/main/AGENTS.md). Both are also in `isere/`, at the version this app is pinned to.

## Licence

Apache-2.0 (`LICENSE`).
