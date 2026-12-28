# Several boards behind HAProxy

```
browsers ──wss──> Traefik ──> haproxy-0 (leads) ──ws──> the boards
                         │                              └──> router (Linux, in the cluster)
                         └──> haproxy-1 (standby, passes on to haproxy-0)
```

The boards get every game they have room for. The Linux router takes one only while every board is down or full, and keeps it until it ends.

A room lives on one board. The gateway sends every request for it there, and when that board dies the players reconnect by themselves, land together on another board, and their packets rebuild the room. `haproxy/haproxy.cfg` explains how; `tests/failover.test.mjs` runs that file with Traefik, three simulated boards and the fallback.

## What survives

| Failure | The game |
|---|---|
| A board crashes or loses power | freezes for 2 to 3 s, goes on (Doom gives up at 4 s) |
| A gateway pod dies | freezes for about 2 s, goes on |
| The Linux router dies | the same, if a board has a free room; otherwise the game ends |
| The host closes their browser | ends: the Doom server runs in it |
| A cluster node loses power | ends if its connections went through that node (Traefik, the gateway or the LAN address): nothing closes them in time |

## First time

1. Make the key every board shares, and keep it somewhere safe: `openssl rand -hex 16`
2. Build and flash each board with it: `DOOM_KEY=<key> cmake -B build-k64f -DISERE_BOARD=frdm-k64f -DJS_RUNTIME=jerryscript`. It ends up in the firmware, so don't publish a build that has it.
3. Give the Linux router the same key: a sealed Secret `doom-key` in the namespace `isere-doom-worker`, with the key under `DOOM_KEY` (`secrets/README.md` in the home repository says how to seal one).
4. The Image workflow publishes `ghcr.io/jeeyo/isere-doom-worker` from `main`. GitHub makes a new package private: make it public once, or the cluster can't pull it.
5. Put the board's address in `haproxy/haproxy.cfg` (both `server k64f-1` lines), with a DHCP reservation, and let the cluster's nodes reach its TCP :8080.
6. Copy `argocd-app.yaml` to `k8s/apps/` in the home repository.
7. Play through it: `client/serve.sh`, then `http://localhost:8000/?router=https://doom.iamjeeyo.com`

## Another board

1. If it is a new kind, add `boards/<ISERE_BOARD>.json`. `max_rooms` × `max_peers_per_room` must fit the board's WebSockets: its `ISERE_TCP_MAX_CONNECTIONS` less one.
2. Build it with the same `DOOM_KEY`.
3. In `haproxy/haproxy.cfg`, add its line to `rooms` and to `newroom` (there with `track rooms/<name>`). `weight` is its `max_rooms`.

A config change rolls the gateways one at a time; games on the old one may go on for 10 minutes.
