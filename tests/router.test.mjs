// The router over HTTP and WebSockets, against a running server: the Linux build or a board.
//   ISERE_URL=http://127.0.0.1:8080 node --test tests/router.test.mjs
//
// It plays doom-wasm's part: a host (peer 1) and three players exchange packets at Doom's
// 35 tics a second, framed [to u32 LE][from u32 LE][packet]. Every packet must arrive once,
// in order, from the right peer, with `to` stripped. GAME_SECONDS sets how long (default 10), PLAYERS
// how many besides the host (default 3; an FRDM-K64F has room for 2).
// Needs Node 22 (its built-in WebSocket).
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

const BASE = (process.env.ISERE_URL || 'http://127.0.0.1:8080').replace(/\/$/, '');
const SECONDS = Number(process.env.GAME_SECONDS || 10);
const TIC_MS = 1000 / 35;
const HOST = 1;
const PLAYERS = [100, 101, 102].slice(0, Number(process.env.PLAYERS || 3));

async function api(path) {
  const res = await fetch(BASE + path);
  return { status: res.status, body: await res.json(), cors: res.headers.get('access-control-allow-origin') };
}

function packet(to, from, seq, size = 24) {
  const b = new Uint8Array(8 + size);
  const v = new DataView(b.buffer);
  v.setUint32(0, to, true);
  v.setUint32(4, from, true);
  v.setUint32(8, seq, true);
  return b;
}

const open = [];   // closed after each test, or a failed one would never end

// a peer: its socket and what it has received, by sender
function peer(room, id) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/api/ws/' + room);
    ws.binaryType = 'arraybuffer';
    const p = { id, ws, got: new Map(), errors: [], closed: null };
    open.push(ws);
    ws.addEventListener('message', (e) => {
      if (e.data.byteLength < 8) return p.errors.push(`short frame of ${e.data.byteLength} bytes`);
      const v = new DataView(e.data);
      const from = v.getUint32(0, true);
      const list = p.got.get(from) || [];
      list.push(v.getUint32(4, true));
      p.got.set(from, list);
    });
    ws.addEventListener('close', (e) => { p.closed = e; });
    ws.addEventListener('open', () => resolve(p), { once: true });
    ws.addEventListener('error', () => reject(new Error(`peer ${id} could not connect`)), { once: true });
  });
}

describe(`doom router (${BASE})`, () => {
  afterEach(async () => {
    for (const ws of open.splice(0)) ws.close();
    await sleep(200);
  });

  it('makes rooms, and refuses forged ones and unknown paths', async () => {
    const created = await api('/api/newroom');
    assert.equal(created.status, 200);
    assert.equal(created.cors, '*');
    assert.match(created.body.room, /^[0-9a-f]{16}-[0-9a-f]{8}$/);
    assert.deepEqual((await api(`/api/room/${created.body.room}`)).body,
      { room: created.body.room, gameStarted: false, players: 0 });
    assert.equal((await api('/api/room/0123456789abcdef-00000000')).status, 404);
    assert.equal((await api('/api/ws/0123456789abcdef-00000000')).status, 404);
    assert.equal((await api('/api/nothing')).status, 404);
    assert.equal((await api('/')).status, 404);
  });

  it(`relays a host and ${PLAYERS.length} players at 35 tics a second for ${SECONDS} s`, async () => {
    const { room } = (await api('/api/newroom')).body;

    // the host says hello, the players join and announce themselves to it
    const host = await peer(room, HOST);
    host.ws.send(packet(0, HOST, 0));
    await sleep(100);   // a player who overtook the hello would be closed by it
    const players = [];
    for (const id of PLAYERS) {
      const p = await peer(room, id);
      p.ws.send(packet(HOST, id, 0));
      players.push(p);
    }
    await sleep(200);
    assert.equal((await api(`/api/room/${room}`)).body.players, PLAYERS.length + 1);
    assert.equal((await api(`/api/room/${room}/started`)).body.gameStarted, true);

    // tics: every player sends the host a packet, the host sends one to each player
    const tics = Math.round(SECONDS * 35);
    const start = Date.now();
    for (let seq = 1; seq <= tics; seq++) {
      for (const p of players) {
        p.ws.send(packet(HOST, p.id, seq));
        host.ws.send(packet(p.id, HOST, seq));
      }
      const wait = start + seq * TIC_MS - Date.now();
      if (wait > 0) await sleep(wait);
    }
    await sleep(500);

    const expected = Array.from({ length: tics + 1 }, (_, i) => i);
    for (const p of players) {
      assert.deepEqual(p.errors, []);
      assert.deepEqual(p.got.get(HOST), expected.slice(1), `player ${p.id}: the host's packets, once each, in order`);
      assert.equal(p.got.size, 1, `player ${p.id} heard only from the host`);
      assert.deepEqual(host.got.get(p.id), expected, `host: player ${p.id}'s packets, once each, in order`);
    }

    // a packet for a peer that isn't there is dropped, and nothing breaks
    host.ws.send(packet(999, HOST, 1));
    host.ws.send(packet(PLAYERS[0], HOST, tics + 1));
    await sleep(200);
    assert.equal(players[0].got.get(HOST).at(-1), tics + 1);

    // the host restarts: every other socket in the room is closed
    host.ws.send(packet(0, HOST, 0));
    await sleep(300);
    for (const p of players) {
      assert.ok(p.closed, `player ${p.id} was closed when the host restarted`);
      assert.equal(p.closed.code, 4000);
    }
    assert.equal(host.closed, null, 'the host stays');
    assert.equal((await api(`/api/room/${room}`)).body.players, 1);

    host.ws.close();
    await sleep(200);
    assert.deepEqual((await api(`/api/room/${room}`)).body, { room, gameStarted: false, players: 0 },
      'an empty room is forgotten');
  });

  it('gives a reconnecting player their peer id back while the old socket is still open', async () => {
    const { room } = (await api('/api/newroom')).body;
    const host = await peer(room, HOST);
    host.ws.send(packet(0, HOST, 0));
    await sleep(100);
    const old = await peer(room, PLAYERS[0]);
    old.ws.send(packet(HOST, PLAYERS[0], 1));
    await sleep(100);

    const again = await peer(room, PLAYERS[0]);
    again.ws.send(packet(HOST, PLAYERS[0], 2));
    await sleep(100);
    host.ws.send(packet(PLAYERS[0], HOST, 3));
    await sleep(200);
    assert.deepEqual(again.got.get(HOST), [3], 'the new socket hears the host');
    assert.equal(old.got.size, 0, 'the old one does not');
    assert.equal(old.closed.code, 4001);
    assert.deepEqual(host.got.get(PLAYERS[0]), [1, 2]);

    // but a socket that has already spoken can't take over someone else's id
    const other = await peer(room, PLAYERS[1]);
    other.ws.send(packet(HOST, PLAYERS[1], 4));
    other.ws.send(packet(HOST, PLAYERS[0], 5));
    await sleep(100);
    host.ws.send(packet(PLAYERS[0], HOST, 6));
    await sleep(200);
    assert.deepEqual(again.got.get(HOST), [3, 6]);
    assert.equal(other.got.size, 0);
    assert.equal(again.closed, null);
    for (const p of [host, again, other]) p.ws.close();
    await sleep(200);
  });

  it('seats two players in the shared room, and frees it when one leaves', async () => {
    const look = async () => (await api('/api/play?look=1')).body;
    assert.deepEqual(await look(), { full: false });
    const [a, b] = await Promise.all([api('/api/play'), api('/api/play')]);
    const first = a.body.seat ? a.body : b.body;
    assert.equal(first.seat, 'host');
    assert.deepEqual(a.body.seat ? b.body : a.body, { wait: true }, 'two at once: one host');

    const host = await peer(first.room, HOST);
    host.ws.send(packet(0, HOST, 0));
    await sleep(200);
    assert.deepEqual(await look(), { full: false });
    assert.deepEqual((await api('/api/play')).body, { seat: 'join', room: first.room });
    assert.deepEqual((await api('/api/play')).body, { full: true }, 'the seat is kept');
    let guest = await peer(first.room, PLAYERS[0]);
    guest.ws.send(packet(HOST, PLAYERS[0], 1));
    await sleep(200);
    assert.deepEqual((await api('/api/play')).body, { full: true });

    // a player who reconnects in time keeps the game
    guest.ws.close();
    await sleep(1500);
    guest = await peer(first.room, PLAYERS[0]);
    guest.ws.send(packet(HOST, PLAYERS[0], 2));
    await sleep(4500);
    host.ws.send(packet(PLAYERS[0], HOST, 3));
    await sleep(200);
    assert.deepEqual(guest.got.get(HOST), [3]);

    // one who doesn't ends it, for the other too
    guest.ws.close();
    await sleep(5400);
    host.ws.send(packet(PLAYERS[0], HOST, 4));
    await sleep(300);
    assert.equal(host.closed.code, 4002);
    assert.deepEqual(await look(), { full: false });
    const next = (await api('/api/play')).body;
    assert.equal(next.seat, 'host');
    assert.notEqual(next.room, first.room);

    // leave nothing behind for the next test: the host's seat is empty until someone connects
    const last = await peer(next.room, HOST);
    last.ws.close();
  });

  it('says whether another room fits', async () => {
    const sockets = [];
    let r = await api('/api/space');
    assert.deepEqual([r.status, r.body], [200, { space: true }]);
    for (;;) {
      const made = await api('/api/newroom');
      if (made.status === 429) break;
      sockets.push(await peer(made.body.room, HOST));
    }
    // not full to the gateway until the newest room's other players have had time to arrive
    assert.equal((await api('/api/space')).status, 200);
    await sleep(3100);
    r = await api('/api/space');
    assert.deepEqual([r.status, r.body], [404, { space: false }]);
    for (const p of sockets) p.ws.close();
    await sleep(300);
    assert.equal((await api('/api/space')).status, 200);
  });
});
