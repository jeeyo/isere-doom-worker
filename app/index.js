// A message router for multiplayer Doom: the server side of Cloudflare's WebAssembly Doom
// (https://blog.cloudflare.com/doom-multiplayer-workers), written for isère. The game runs
// in each player's browser; this relays its network packets between them.
//
//   GET /api/play                 a seat in the one shared room, see play()
//   GET /api/newroom              {"room": "<id>-<check>"}
//   GET /api/room/<room>          {"room", "gameStarted", "players"}
//   GET /api/room/<room>/started  marks the game started
//   GET /api/ws/<room>            the WebSocket every player opens (doom-wasm's -wss URL)
//   GET /api/space                for the gateway: 200, or 404 when no other room has fit for 3 s
//
// The same under /doom, for a site that has other things too (https://jeee.you/doom/api/...).
//
// Every binary message is [to: u32 LE][from: u32 LE][Doom packet]. The router strips `to` and
// sends [from][packet] to the socket that sends as `to`. The host is peer 1; its hello
// (from 1 to 0) starts the game over and closes everyone else in the room.
//
// Several boards can sit behind one gateway (one that keeps each room on one board). A room lives on one board; if that
// board dies, the players reconnect to the same URL, land on another, and their packets
// rebuild the room there. Nothing is shared between boards but `doom_key`.
//
// Cloudflare keeps each room in a Durable Object. isère runs one warm engine instance, so a
// module-level Map does the same job. Written for JerryScript too: no `?.` or `??`.

// room id -> { sockets: Set, peers: Map(peer id -> socket), spoken: Set of sockets that have
// sent a packet, started }
const rooms = new Map()

const HOST = 1

// This board has no space for another room, but another board may: the gateway tries the
// next one on 429. A full room answers 503, which it must not retry: that would put the
// player alone in a second copy of the room.
const NO_SPACE = 429

// The gateway sends no new rooms to a full board. When a board dies, its players come here a
// little apart: were this board full as soon as the first one has made the room, the others
// would be sent to another board. So it is only called full once they have had time to arrive.
const ARRIVAL_MS = 3000
let newestRoom = 0

function full(env) {
  return rooms.size >= Number(env.max_rooms || 4)
}

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
  })
}

function hex(bytes) {
  let s = ''
  for (let i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16)
  return s
}

// the room's key: from the config, or made up at boot (rooms then end with a restart)
let bootKey = null
function key(env) {
  if (env.doom_key) return String(env.doom_key)
  if (bootKey === null) bootKey = hex(crypto.getRandomValues(new Uint8Array(16)))
  return bootKey
}

// the first 4 bytes of SHA-256(id + key): a room id can't be guessed from another
async function check(id, env) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id + key(env)))
  return hex(new Uint8Array(digest, 0, 4))
}

async function validRoom(room, env) {
  const parts = String(room).split('-')
  if (parts.length !== 2 || !/^[0-9a-f]{16}$/.test(parts[0])) return false
  return parts[1] === await check(parts[0], env)
}

// The shared room: whoever comes first hosts it, the second player starts the game, and everyone
// else is told it is full, because Doom takes no players into a running game. When a player has
// been gone for AWAY_MS (longer than doom-wasm takes to reconnect), the room closes and the next
// visitor gets a new one. `away` is since when a game has been short of a player, or 0.
const SEAT_MS = 10000    // how long a seat is kept for a player who hasn't connected yet
const AWAY_MS = 5000
const ENDED = 4002
let shared = null        // { room, hostUntil, guestUntil, playing, away }

function endIfAbandoned(now) {
  if (!shared || !shared.away || now - shared.away < AWAY_MS) return false
  const id = shared.room
  const state = rooms.get(id)
  shared = null
  if (state) {
    Array.from(state.sockets).forEach((ws) => {
      leave(id, ws)
      try { ws.close(ENDED, 'the other player left') } catch (e) { /* already closing */ }
    })
  }
  return true
}

// {"seat": "host"|"join", "room"}, {"wait": true} while the host is still connecting (ask again),
// or {"full": true}. With ?look=1 it takes no seat and answers {"full"}.
async function play(env, look) {
  const now = Date.now()
  endIfAbandoned(now)
  const state = shared && rooms.get(shared.room)
  if (!shared || (!state && now >= shared.hostUntil)) {
    if (look) return json({ full: full(env) })
    if (full(env)) return json({ full: true })
    // set before the await, so that someone arriving meanwhile waits for this host
    const mine = { room: null, hostUntil: now + SEAT_MS, guestUntil: 0, playing: false, away: 0 }
    shared = mine
    const id = hex(crypto.getRandomValues(new Uint8Array(8)))
    mine.room = id + '-' + await check(id, env)
    return json({ seat: 'host', room: mine.room })
  }
  const taken = shared.playing || now < shared.guestUntil
  if (look) return json({ full: taken })
  if (taken) return json({ full: true })
  if (!state || !state.peers.has(HOST)) return json({ wait: true })
  shared.guestUntil = now + SEAT_MS
  return json({ seat: 'join', room: shared.room })
}

function u32(bytes, at) {
  return (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0
}

function leave(id, ws) {
  const state = rooms.get(id)
  if (!state) return
  state.sockets.delete(ws)
  state.spoken.delete(ws)
  state.peers.forEach((owner, peer) => {
    if (owner === ws) state.peers.delete(peer)
  })
  if (shared && shared.room === id && shared.playing && !shared.away && state.peers.size < 2) shared.away = Date.now()
  if (state.sockets.size === 0) {
    rooms.delete(id)
    if (shared && shared.room === id && !shared.playing) shared = null   // the host gave up waiting
  }
}

// Gives the peer id `from` to a socket that doesn't own it yet. A free id goes to whoever
// sends as it. A taken one moves only to a socket's first packet: that is the same player
// reconnecting while the old socket still looks open (its network dropped without a close).
function claim(id, state, ws, from) {
  const owner = state.peers.get(from)
  if (owner && state.spoken.has(ws)) return
  if (owner) {
    leave(id, owner)
    try { owner.close(4001, 'reconnected') } catch (e) { /* already closing */ }
  }
  state.peers.set(from, ws)
  state.spoken.add(ws)
  if (shared && shared.room === id && state.peers.size >= 2) {
    shared.playing = true
    shared.away = 0
  }
}

function relay(id, ws, data) {
  const state = rooms.get(id)
  // a socket that was replaced may still have packets on the way
  if (!state || !state.sockets.has(ws) || typeof data === 'string' || data.byteLength < 8) return
  const bytes = new Uint8Array(data)
  const to = u32(bytes, 0)
  const from = u32(bytes, 4)

  if (from === HOST && to === 0) {
    // the host (re)starts the game: everyone else reconnects
    state.sockets.forEach((other) => {
      if (other !== ws) {
        try { other.close(4000, 'host restarted') } catch (e) { /* already closing */ }
        leave(id, other)
      }
    })
    state.peers.clear()
  }
  if (state.peers.get(from) !== ws) claim(id, state, ws, from)
  if (shared && shared.away && shared.room === id && endIfAbandoned(Date.now())) return

  const target = state.peers.get(to)
  if (target && target !== ws && target.readyState === WebSocket.OPEN) {
    target.send(new Uint8Array(data, 4))
  }
}

function join(id, env) {
  let state = rooms.get(id)
  if (!state) {
    if (full(env)) return json({ reason: 'too many rooms' }, NO_SPACE)
    state = { sockets: new Set(), peers: new Map(), spoken: new Set(), started: false }
    rooms.set(id, state)
    newestRoom = Date.now()
  }
  if (state.sockets.size >= Number(env.max_peers_per_room || 8)) {
    return json({ reason: 'room is full' }, 503)
  }

  const [client, server] = Object.values(new WebSocketPair())
  server.accept()
  state.sockets.add(server)
  server.addEventListener('message', (event) => relay(id, server, event.data))
  // also when the upgrade fails (not a WebSocket request, or no room for another socket)
  server.addEventListener('close', () => leave(id, server))
  return new Response(null, { status: 101, webSocket: client })
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    const parts = url.pathname.split('/').filter((p) => p !== '')
    if (parts[0] === 'doom') parts.shift()
    if (parts[0] !== 'api') return json({ reason: 'not found' }, 404)

    switch (parts[1]) {
      case 'play':
        return play(env, url.searchParams.has('look'))
      case 'newroom': {
        if (full(env)) return json({ reason: 'too many rooms' }, NO_SPACE)
        const id = hex(crypto.getRandomValues(new Uint8Array(8)))
        return json({ room: id + '-' + await check(id, env) })
      }
      case 'space':
        // as HAProxy's disable-on-404 wants it: this board keeps its rooms and is sent no new ones
        return full(env) && Date.now() - newestRoom >= ARRIVAL_MS ? json({ space: false }, 404) : json({ space: true })
      case 'room':
      case 'ws': {
        const room = parts[2]
        if (!room || !await validRoom(room, env)) return json({ reason: 'invalid room' }, 404)
        if (parts[1] === 'ws') return join(room, env)
        const state = rooms.get(room)
        if (parts[3] === 'started' && state) state.started = true
        return json({ room, gameStarted: state ? state.started : false, players: state ? state.sockets.size : 0 })
      }
      default:
        return json({ reason: 'api not found' }, 404)
    }
  },
}
