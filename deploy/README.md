# Several boards behind HAProxy

```
browsers ──wss──> Traefik ──> haproxy-0 (leads) ──ws──> the boards
                         └──> haproxy-1 (standby, passes on to haproxy-0)
```

A room lives on one board. The gateway sends every request for it there, and when that board dies the players reconnect by themselves, land together on another board, and their packets rebuild the room. `haproxy/haproxy.cfg` explains how; `tests/failover.test.mjs` runs that file with Traefik, three simulated boards.

## What survives

| Failure | The game |
|---|---|
| A board crashes or loses power, and another has a free room | freezes for 2 to 3 s, goes on (Doom gives up at 4 s) |
| A gateway pod dies | freezes for about 2 s, goes on |
| Every other board is down or busy | ends: **keep a room free on another board** |
| The host closes their browser | ends: the Doom server runs in it |
| A cluster node loses power | ends if its connections went through that node (Traefik, the gateway or the LAN address): nothing closes them in time |

Only microcontrollers run games, on purpose: with one board there is nothing to fail over to.

## First time

1. Make the key every board shares, and keep it somewhere safe: `openssl rand -hex 16`
2. Build and flash each board with it: `DOOM_KEY=<key> cmake -B build-k64f -DISERE_BOARD=frdm-k64f -DJS_RUNTIME=jerryscript`. It ends up in the firmware, so don't publish a build that has it.
3. Put the board's address in `haproxy/haproxy.cfg` (both `server k64f-1` lines), with a DHCP reservation, and let the cluster's nodes reach its TCP :8080.
4. Copy `argocd-app.yaml` to `k8s/apps/` in the home repository.
5. Play through it: `client/serve.sh`, then `http://localhost:8000/?router=https://doom.iamjeeyo.com`

## Another board

1. If it is a new kind, add `boards/<ISERE_BOARD>.json`. `max_rooms` × `max_peers_per_room` must fit the board's WebSockets: its `ISERE_TCP_MAX_CONNECTIONS` less one.
2. Build it with the same `DOOM_KEY`.
3. In `haproxy/haproxy.cfg`, add its line to `rooms` and to `newroom` (there with `track rooms/<name>`). `weight` is its `max_rooms`.

A config change rolls the gateways one at a time; games on the old one may go on for 10 minutes.
