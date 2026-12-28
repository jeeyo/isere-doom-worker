# isere-doom-worker

This repository is an [isère](https://github.com/jeeyo/isere) app. **Read `isere/AGENTS.md` first**: it is how every isère app works (layout, `isere.json`, handlers, the JavaScript available including WebSockets, memory on a board, building, testing, updating isère). This file covers only this app.

## What it is

The WebSocket message router behind Cloudflare's multiplayer [WebAssembly Doom](https://blog.cloudflare.com/doom-multiplayer-workers), running on a microcontroller. Doom runs in each player's browser (`client/`); the board only relays their packets. It is written fresh from the protocol, not from Cloudflare's code, and doom-wasm must keep talking to it unchanged: don't change the API or the framing.

| | |
|---|---|
| `GET /api/newroom` | `{"room": "<16 hex>-<8 hex>"}`: the check is the first 4 bytes of SHA-256(id + `doom_key`) |
| `GET /api/room/<room>` | `{"room", "gameStarted", "players"}` |
| `GET /api/room/<room>/started` | marks the game started |
| `GET /api/ws/<room>` | the WebSocket each player opens (doom-wasm's `-wss`) |
| `GET /api/space` | for the gateway's check: 200, or 404 when no other room has fit for 3 s |
| anything else | 404, JSON |

Every binary message is `[to u32 LE][from u32 LE][Doom packet]`. The router strips `to` and sends `[from][packet]` to the socket that sends as `to`; a socket's first packet may take a peer id over from an older socket (a player reconnecting). The host is peer 1; its hello (from 1, to 0) restarts the room and closes the other sockets with 4000. Text messages and frames under 8 bytes are dropped. JSON answers carry `Access-Control-Allow-Origin: *`.

## Files

```
app/index.js           the whole router: rooms in a module-level Map (one warm engine instance does what
                       Cloudflare needs a Durable Object for), join, relay, leave
isere.json             env: doom_key (empty: random at boot), max_rooms (4), max_peers_per_room (8)
tests/router.test.mjs  against ISERE_URL: the API, then a host and three players at 35 tics/s, every packet
                       once, in order, from the right peer; a host restart; an empty room forgotten
tests/failover.test.mjs  boards killed and cut off mid-game, behind Traefik and the real haproxy.cfg (Docker)
boards/<board>.json    env per kind of board, over isere.json (cmake/manifest.cmake, which also adds DOOM_KEY)
deploy/                several boards behind HAProxy on the home cluster; read deploy/README.md first. Boards
                       only: no Linux fallback, as this shows what isère does on microcontrollers
tools/bench-relay.mjs  latency at Doom's pace, the flood ceiling, CPU per message (figures in README.md)
client/                the game, to play locally: build-wasm.sh (doom-wasm in Emscripten 3.1.20, Docker),
                       fetch-iwad.sh (FreeDM), index.html (launcher), serve.sh (router on :8080, launcher on :8000)
```

## What to keep in mind

- **Per message, the board's CPU is the budget.** A two-player game measured about 70 packets a second through the router, and the rate grows with the players (35 tics a second each); each packet is a JS event on the board. Keep `relay()` cheap: no allocation beyond the `Uint8Array` view it sends, no JSON, no logging per packet.
- **Sockets are the scarce resource.** isère keeps one connection for plain HTTP, so the FRDM-K64F (4 connections) holds 3 players. `max_peers_per_room` and `max_rooms` are caps on top of that.
- **A socket that leaves must leave its room.** `leave()` runs on every close, including an upgrade that failed; a room with no sockets is deleted. Cloudflare's original kept closed sockets around; don't bring that back.
- **429 and 503 mean different things to the gateway.** 429 (no space for another room) sends the request on to another board; 503 (this room is full) must not, or the player gets an empty copy of the room.
- **Failover has 4 s**: Doom's timeout, of which doom-wasm's reconnect takes 2. Don't loosen a timing in `haproxy.cfg` without running `REPEAT=6 node --test tests/failover.test.mjs`.
- Room state is lost when the engine instance is replaced (JerryScript out of heap) or the board restarts; players then reconnect to a new room.

## Checking a change

```sh
cmake -B build -DJS_RUNTIME=jerryscript && cmake --build build -j     # Linux (in Docker on a Mac)
./build/isere_doom_worker &
ISERE_URL=http://127.0.0.1:8080 node --test tests/router.test.mjs     # GAME_SECONDS=… for a longer game
node tools/bench-relay.mjs --url http://127.0.0.1:8080
ROUTER_BIN=build/isere_doom_worker node --test tests/failover.test.mjs  # after changing join, leave, claim or deploy/
```

Run both engines, then the board. A real game: `client/build-wasm.sh`, `client/fetch-iwad.sh`, then `client/serve.sh` (set `ISERE_PATH` to an isère checkout whose `3rdparty/` submodules are in place), open `http://localhost:8000/`, host, and open the join link in a second tab.
