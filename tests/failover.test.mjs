// The boards behind their gateways: Traefik, two HAProxys with deploy/haproxy/haproxy.cfg, and
// four routers of mixed size, one of them the Linux fallback, killed and cut off in the middle of games. Needs Docker and a Linux build of the router:
//   ROUTER_BIN=build/isere_doom_worker node --test tests/failover.test.mjs
//
// Players behave as doom-wasm does: 35 packets a second, about 2 s to reconnect after a close
// (its two 1 s sleeps), and a peer that is silent for 4 s is gone, which ends the game.
import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';

const BIN = path.resolve(process.env.ROUTER_BIN || 'build/isere_doom_worker');
const CFG = new URL('../deploy/haproxy/haproxy.cfg', import.meta.url);
const HAPROXY_IMAGE = readFileSync(new URL('../deploy/haproxy/haproxy.yaml', import.meta.url), 'utf8')
  .match(/image: (haproxy:\S+)/)[1];
const TRAEFIK_IMAGE = 'traefik:v3.3.1';   // the home cluster's
const NET = 'doom-failover';
const SUBNET = '172.31.250';
const KEY = 'failover-test';
const TIC_MS = 1000 / 35;
const DOOM_TIMEOUT_MS = 4000;
const CHECKED_MS = 600;   // the gateways have checked every board again by then

// k64f-*: an FRDM-K64F's connections. big-1: a board with more memory
const BOARDS = {
  'k64f-1': { ip: `${SUBNET}.11`, rooms: 1, connections: 4 },
  'k64f-2': { ip: `${SUBNET}.12`, rooms: 1, connections: 4 },
  'big-1': { ip: `${SUBNET}.13`, rooms: 3, connections: 12 },
  'linux-1': { ip: `${SUBNET}.14`, rooms: 1, connections: 12, backup: true },
};
const GATEWAYS = { 'haproxy-0': { ip: `${SUBNET}.20` }, 'haproxy-1': { ip: `${SUBNET}.21` } };

const run = promisify(execFile);
const docker = async (...args) => (await run('docker', args)).stdout.trim();
const container = (name) => `${NET}-${name}`;

async function until(what, ms, fn) {
  const end = Date.now() + ms;
  for (;;) {
    let last;
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`, { cause: last });
    await sleep(100);
  }
}

const portOf = async (name, port = 8080) =>
  (await docker('port', container(name), `${port}/tcp`)).split('\n')[0].split(':').pop();
async function publish(name, gateway) {
  gateway.url = `http://127.0.0.1:${await portOf(`${name}-pod`)}`;
  gateway.metrics = `http://127.0.0.1:${await portOf(`${name}-pod`, 8404)}/metrics`;
}

async function api(base, p) {
  const res = await fetch(base + p, { signal: AbortSignal.timeout(3000) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

// the deployed config, with this test's boards in place of the real ones
function config() {
  let n = 0;
  return readFileSync(CFG, 'utf8').replace(/(?:^    server \S+ \S+:\d+ weight .*\n)+/gm, (lines) => {
    n++;
    const track = lines.includes(' track ');
    return Object.entries(BOARDS).map(([name, b]) =>
      `    server ${name} ${b.ip}:8080 weight ${b.rooms}${track ? ` track rooms/${name}` : ''}${b.backup ? ' backup' : ''}\n`).join('');
  }).replace(/$/, () => { assert.equal(n, 2, 'server lines in both backends'); return ''; });
}

async function startBoard(name) {
  const b = BOARDS[name];
  await docker('run', '-d', '--name', container(name), '--network', NET, '--ip', b.ip, '-p', '127.0.0.1::8080',
    '-v', `${dir}/router:/router:ro`, '-e', 'ISERE_NDJSON=0', '-e', `ISERE_MAX_CONNECTIONS=${b.connections}`,
    '-e', `ISERE_CONFIG=${JSON.stringify({ doom_key: KEY, max_rooms: b.rooms, max_peers_per_room: 3 })}`,
    'ubuntu:24.04', '/router');
  b.url = `http://127.0.0.1:${await portOf(name)}`;
}

// a crashed board: its sockets are reset; and one without power: it just goes silent
const crash = (name) => docker('kill', container(name));
const cutOff = (name) => docker('pause', container(name));
async function restore(name) {
  await docker('rm', '-f', container(name));
  await startBoard(name);
  await until(`${name} to be back in both gateways`, 20000, async () =>
    (await Promise.all(Object.values(GATEWAYS).map((g) => isUp(g, name)))).every(Boolean));
}
const metrics = async (gateway) => (await fetch(gateway.metrics)).text();
const isUp = async (gateway, name, proxy = 'rooms') =>
  (await metrics(gateway)).includes(`haproxy_server_status{proxy="${proxy}",server="${name}",state="UP"} 1`);

// haproxy-1 follows haproxy-0, and both know the same pinned rooms
async function settled() {
  const { 'haproxy-0': leader, 'haproxy-1': standby } = GATEWAYS;
  await until('haproxy-1 to follow haproxy-0', 15000, () => isUp(standby, 'haproxy-0', 'leader'));
  await until('both gateways to know the same rooms', 15000, async () => {
    assert.equal((await api(leader.url, '/api/newroom')).status, 200);
    await sleep(100);
    const [a, b] = await Promise.all([leader, standby].map(async (g) =>
      Number((await metrics(g)).match(/^haproxy_sticktable_used\{name="rooms"[^}]*\} (\d+)/m)[1])));
    return a > 0 && a === b;
  });
}

// which boards have players in a room
async function whereIs(room) {
  const at = [];
  for (const [name, b] of Object.entries(BOARDS)) {
    if (b.url === GONE) continue;
    // a full K64F has one connection left; while a check has it, the board answers 503
    const r = await until(`${name} to answer`, 2000, async () => {
      const res = await api(b.url, `/api/room/${room}`);
      return res.status === 200 && res;
    });
    if (r.body.players > 0) at.push([name, r.body.players]);
  }
  return at;
}

const mint = () => {
  const id = randomBytes(8).toString('hex');
  return `${id}-${createHash('sha256').update(id + KEY).digest('hex').slice(0, 8)}`;
};

const GONE = 'http://127.0.0.1:1';   // a dead board's address: nothing listens there
const everyone = [];

// one browser. `url`: Traefik, or a gateway itself
class Player {
  constructor(room, id, url = front) {
    everyone.push(this);
    Object.assign(this, { room, id, url, to: [], heard: new Map(), queue: new Set(), silence: 0, blocked: false, done: false });
  }

  connect() {
    return new Promise((resolve) => {
      const ws = new WebSocket(`${this.url.replace(/^http/, 'ws')}/api/ws/${this.room}`);
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => { this.ws = ws; resolve(true); };
      ws.onmessage = (e) => {
        const from = new DataView(e.data).getUint32(0, true);
        if (this.blocked) this.queue.add(from);
        else this.receive(from);
      };
      ws.onclose = () => { resolve(false); if (this.ws === ws && !this.done) this.reconnect(); };
    });
  }

  // InitWebSockets() in net_websockets.c: it looks at the socket, sleeps 1 s, and goes round
  // again while the socket was still connecting. The whole game stands still meanwhile: nothing
  // is sent, and what arrives is only read afterwards.
  async reconnect() {
    this.blocked = true;
    this.ws = null;
    while (!this.done) {
      let state = 'connecting';
      this.connect().then((ok) => { state = ok ? 'open' : 'closed'; });
      let seen;
      do {
        seen = state;
        await sleep(1000);
      } while (seen === 'connecting' && !this.done);
      if (seen === 'open') break;
    }
    this.blocked = false;
    for (const from of this.queue) this.receive(from);
    this.queue.clear();
  }

  receive(from) {
    const now = performance.now();
    const last = this.heard.get(from);
    if (last !== undefined) this.silence = Math.max(this.silence, now - last);
    this.heard.set(from, now);
  }

  play() {
    this.timer = setInterval(() => {
      if (this.blocked || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      for (const to of this.to) {
        const v = new DataView(new ArrayBuffer(32));
        v.setUint32(0, to, true);
        v.setUint32(4, this.id, true);
        this.ws.send(v.buffer);
      }
    }, TIC_MS);
  }

  // the longest silence so far, counting one that hasn't ended
  worst() {
    return Math.max(this.silence, ...this.to.map((p) => performance.now() - (this.heard.get(p) || 0)));
  }

  stop() {
    this.done = true;
    clearInterval(this.timer);
    if (this.ws) this.ws.close();
    this.ws = null;
  }
}

// a host and two players, spread over both gateways by Traefik
async function game(room) {
  const host = new Player(room, 1);
  const players = [new Player(room, 100), new Player(room, 101)];
  const all = [host, ...players];
  host.to = players.map((p) => p.id);
  for (const p of players) p.to = [1];
  for (const p of all) assert.ok(await p.connect(), `peer ${p.id} joined ${room}`);
  for (const p of all) p.play();
  await until(`game ${room} to be under way`, 3000, () => all.every((p) => p.to.every((t) => p.heard.has(t))))
    .catch(async (e) => { throw new Error(`${e.message}; it is on ${JSON.stringify(await whereIs(room))}`); });
  return {
    room, all,
    worst: () => Math.round(Math.max(...all.map((p) => p.worst()))),
    stop: async () => {
      for (const p of all) p.stop();
      await until(`${room} to be forgotten`, 5000, async () => (await whereIs(room)).length === 0);
    },
  };
}

// on a board whose name starts with `kind`
async function newGame(kind = '') {
  for (;;) {
    const g = await anyGame();
    if ((await whereIs(g.room))[0][0].startsWith(kind)) return g;
    await g.stop();
    await sleep(CHECKED_MS);
  }
}

async function anyGame() {
  const r = await api(front, '/api/newroom');
  assert.equal(r.status, 200, 'a board had space for a room');
  await sleep(50);   // the browser loads the game; meanwhile the other gateway hears of the room
  return game(r.body.room);
}

// a game survives `breakIt`, on one other board
async function survives(t, g, breakIt) {
  const [[from]] = await whereIs(g.room);
  const before = g.worst();
  assert.ok(before < 1000, `steady before the failure (longest silence ${before} ms)`);
  await breakIt(from);
  BOARDS[from].url = GONE;
  await sleep(6000);
  const worst = g.worst();
  const at = await whereIs(g.room);
  t.diagnostic(`${from} -> ${JSON.stringify(at)}, longest silence ${worst} ms`);
  assert.deepEqual(at.map(([, n]) => n), [3], 'all three players on one board');
  assert.ok(worst < DOOM_TIMEOUT_MS, `longest silence ${worst} ms, Doom gives up at ${DOOM_TIMEOUT_MS}`);
  return from;
}

// Traefik as deploy/haproxy/ingress.yaml sets it up
function traefikConfig() {
  const yaml = readFileSync(new URL('../deploy/haproxy/ingress.yaml', import.meta.url), 'utf8');
  const [, attempts] = yaml.match(/attempts: (\d+)/);
  const [, initialInterval] = yaml.match(/initialInterval: (\S+)/);
  return JSON.stringify({ http: {
    routers: { doom: { rule: 'PathPrefix(`/api`)', service: 'gateways', middlewares: ['retry'] } },
    middlewares: { retry: { retry: { attempts: Number(attempts), initialInterval } } },
    services: { gateways: { loadBalancer: {
      servers: Object.values(GATEWAYS).map((g) => ({ url: `http://${g.ip}:8080` })) } } },
  } });
}

let dir;
let front;

async function cleanUp() {
  const gateways = Object.keys(GATEWAYS);
  const names = [...Object.keys(BOARDS), ...gateways, ...gateways.map((n) => `${n}-pod`), 'traefik'].map(container);
  await docker('rm', '-f', ...names).catch(() => {});
  await docker('network', 'rm', NET).catch(() => {});
}

describe('boards behind the gateways', () => {
  before(async () => {
    await cleanUp();
    // under the repository, which Docker on a Mac shares
    dir = mkdtempSync(path.join(import.meta.dirname, '.failover-'));
    copyFileSync(BIN, `${dir}/router`);
    chmodSync(`${dir}/router`, 0o755);
    writeFileSync(`${dir}/haproxy.cfg`, config());
    await docker('network', 'create', '--subnet', `${SUBNET}.0/24`, NET);
    await Promise.all(Object.keys(BOARDS).map(startBoard));
    await Promise.all(Object.entries(GATEWAYS).map(async ([name, g]) => {
      // as in a pod: the address outlives the process, so a dead gateway refuses connections
      await docker('run', '-d', '--name', container(`${name}-pod`), '--network', NET, '--ip', g.ip,
        ...Object.entries(GATEWAYS).filter(([n]) => n !== name).flatMap(([n, o]) => ['--add-host', `${n}:${o.ip}`]),
        '-p', '127.0.0.1::8080', '-p', '127.0.0.1::8404', 'ubuntu:24.04', 'sleep', 'infinity');
      await docker('run', '-d', '--name', container(name), '--network', `container:${container(`${name}-pod`)}`,
        '-e', `HOSTNAME=${name}`, '-v', `${dir}/haproxy.cfg:/usr/local/etc/haproxy/haproxy.cfg:ro`, HAPROXY_IMAGE);
      await publish(name, g);
    }));
    writeFileSync(`${dir}/traefik.yaml`, traefikConfig());
    await docker('run', '-d', '--name', container('traefik'), '--network', NET, '-p', '127.0.0.1::8080',
      '-v', `${dir}/traefik.yaml:/gateways.yaml:ro`, TRAEFIK_IMAGE,
      '--providers.file.filename=/gateways.yaml', '--entryPoints.web.address=:8080');
    front = `http://127.0.0.1:${await portOf('traefik')}`;
    for (const url of [...Object.values(GATEWAYS).map((g) => g.url), front]) {
      await until('the gateways', 15000, async () => (await api(url, '/api/newroom')).status === 200);
    }
    await settled();
  });

  after(async () => {
    if (process.env.KEEP) return;
    await cleanUp();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  // every test starts with all boards up and empty, whatever the one before did
  afterEach(async () => {
    for (const p of everyone.splice(0)) p.stop();
    for (const [name, b] of Object.entries(BOARDS)) if (b.url === GONE) await restore(name);
    for (const [name, g] of Object.entries(GATEWAYS)) {
      if (!g.down) continue;
      await docker('start', container(name));
      await publish(name, g);
      g.down = false;
      await settled();
    }
    await sleep(CHECKED_MS);
  });

  it('fills every board, each room on one, then says it is full', async () => {
    const games = [];
    for (let i = 0; i < 5; i++) games.push(await newGame());
    const at = {};
    for (const g of games) {
      const w = await whereIs(g.room);
      assert.deepEqual(w.map(([, n]) => n), [3], 'one board has the whole room');
      at[w[0][0]] = (at[w[0][0]] || 0) + 1;
    }
    assert.deepEqual(at, { 'k64f-1': 1, 'k64f-2': 1, 'big-1': 3 }, 'the boards come first');
    await sleep(CHECKED_MS);
    const overflow = await newGame();
    assert.deepEqual(await whereIs(overflow.room), [['linux-1', 3]], 'then the Linux fallback');
    games.push(overflow);
    await sleep(CHECKED_MS);
    for (const g of Object.values(GATEWAYS)) {
      assert.equal((await api(g.url, '/api/newroom')).status, 429);
      assert.equal((await api(g.url, '/__metrics')).status, 404, 'only the API is exposed');
    }
    // one player too many is refused, not given an empty copy of the room
    const extra = new Player(games[0].room, 102);
    assert.equal(await extra.connect(), false);
    extra.done = true;
    await Promise.all(games.map((g) => g.stop()));
  });

  it('a room without a board goes to the same one for everybody, past the busy ones', async () => {
    // both small boards busy: the hash often picks one of them, and must move on from both
    const busy = [];
    const extra = [];
    while (busy.length < 2) {
      const g = await newGame();
      ((await whereIs(g.room))[0][0].startsWith('k64f') ? busy : extra).push(g);
    }
    await Promise.all(extra.map((g) => g.stop()));
    await sleep(CHECKED_MS);
    const [a, b] = Object.values(GATEWAYS).map((g) => g.url);
    for (let i = 0; i < 40; i++) {
      const room = mint();
      const all = [[1, a], [100, b], [101, a]].map(([id, url]) => new Player(room, id, url));
      assert.deepEqual(await Promise.all(all.map((p) => p.connect())), [true, true, true], `room ${i}: everyone got in`);
      assert.deepEqual(await whereIs(room), [['big-1', 3]], `room ${i}`);
      for (const p of all) p.stop();
      await until('the room to end', 3000, async () => (await whereIs(room)).length === 0);
    }
    await Promise.all(busy.map((g) => g.stop()));
  });

  it('a game goes on when its board crashes, and stays put when the board returns', async (t) => {
    const g = await newGame();
    const dead = await survives(t, g, crash);
    const [[now]] = await whereIs(g.room);
    await restore(dead);
    for (const gw of Object.values(GATEWAYS)) {
      assert.equal((await api(gw.url, `/api/room/${g.room}`)).body.players, 3, `still on ${now}`);
    }
    await g.stop();
  });

  it('a game goes on in the Linux fallback when no other board is free', async (t) => {
    const games = [];
    for (let i = 0; i < 5; i++) games.push(await newGame());
    await sleep(CHECKED_MS);
    let g;
    for (const one of games) if ((await whereIs(one.room))[0][0] === 'k64f-1') g = one;
    await survives(t, g, cutOff);
    assert.deepEqual(await whereIs(g.room), [['linux-1', 3]]);
    // back again, the board gets new rooms, and the game stays where it is
    await restore('k64f-1');
    await sleep(CHECKED_MS);
    const next = await newGame();
    assert.deepEqual(await whereIs(next.room), [['k64f-1', 3]]);
    assert.deepEqual(await whereIs(g.room), [['linux-1', 3]]);
    for (const one of games) if (one !== g) assert.ok(one.worst() < 1000, 'the other games never noticed');
  });

  // the tightest one: only the checks can tell. On every kind of board, as a full one is in a
  // different state at the gateway. POWER_CUTS repeats it, as the timing is random
  for (let i = 1; i <= Number(process.env.POWER_CUTS || 2); i++) {
    it(`a game goes on when its board loses power (${i})`, async (t) => {
      const g = await newGame(i % 2 ? 'k64f' : 'big');
      await sleep(Math.random() * 300);
      await survives(t, g, cutOff);
      await g.stop();
    });
  }

  for (const gateway of Object.keys(GATEWAYS)) it(`a game goes on when ${gateway} dies`, async (t) => {
    const g = await newGame();
    const [[board]] = await whereIs(g.room);
    await docker('kill', container(gateway));
    GATEWAYS[gateway].down = true;
    await sleep(6000);
    t.diagnostic(`${board} -> ${JSON.stringify(await whereIs(g.room))}, longest silence ${g.worst()} ms`);
    assert.deepEqual(await whereIs(g.room), [[board, 3]], 'everyone is back on the same board');
    assert.ok(g.worst() < DOOM_TIMEOUT_MS, `longest silence ${g.worst()} ms`);
    await g.stop();
  });
});
