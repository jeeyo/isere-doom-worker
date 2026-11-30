// A message router for multiplayer Doom: the server side of Cloudflare's WebAssembly Doom
// (https://blog.cloudflare.com/doom-multiplayer-workers), written for isère. The game runs
// in each player's browser; this relays its network packets between them.
//
//   GET /api/newroom              {"room": "<id>-<check>"}
//   GET /api/room/<room>          {"room", "gameStarted", "players"}
//   GET /api/room/<room>/started  marks the game started
//   GET /api/ws/<room>            the WebSocket every player opens (doom-wasm's -wss URL)
//
// Every binary message is [to: u32 LE][from: u32 LE][Doom packet]. The router strips `to` and
// sends [from][packet] to the socket that first sent as `to`. The host is peer 1; its hello
// (from 1 to 0) starts the game over and closes everyone else in the room.
//
// Cloudflare keeps each room in a Durable Object. isère runs one warm engine instance, so a
// module-level Map does the same job. Written for JerryScript too: no `?.` or `??`.

const rooms = new Map()   // room id -> { sockets: Set, peers: Map(peer id -> socket), started }

const HOST = 1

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

function u32(bytes, at) {
  return (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0
}

function leave(id, ws) {
  const state = rooms.get(id)
  if (!state) return
  state.sockets.delete(ws)
  state.peers.forEach((owner, peer) => {
    if (owner === ws) state.peers.delete(peer)
  })
  if (state.sockets.size === 0) rooms.delete(id)
}

function relay(id, ws, data) {
  const state = rooms.get(id)
  if (!state || typeof data === 'string' || data.byteLength < 8) return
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
  // the first socket to send as a peer owns that peer id
  if (!state.peers.has(from)) state.peers.set(from, ws)

  const target = state.peers.get(to)
  if (target && target !== ws && target.readyState === WebSocket.OPEN) {
    target.send(new Uint8Array(data, 4))
  }
}

function join(id, env) {
  let state = rooms.get(id)
  if (!state) {
    if (rooms.size >= Number(env.max_rooms || 4)) return json({ reason: 'too many rooms' }, 503)
    state = { sockets: new Set(), peers: new Map(), started: false }
    rooms.set(id, state)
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
    const parts = new URL(request.url).pathname.split('/').filter((p) => p !== '')
    if (parts[0] !== 'api') return json({ reason: 'not found' }, 404)

    switch (parts[1]) {
      case 'newroom': {
        const id = hex(crypto.getRandomValues(new Uint8Array(8)))
        return json({ room: id + '-' + await check(id, env) })
      }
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
