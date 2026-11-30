#!/usr/bin/env node
// Benchmark of isere-doom-worker: how fast, and at what CPU cost, isère relays
// WebSocket messages between peers. Two modes:
//
//   paced  a host and N players at Doom's 35 tics a second: each tic, every player sends
//          the host a packet and the host sends each player one (2N packets a tic). The
//          question is latency: does the relay keep up, and how late do packets arrive?
//   flood  one player and the host bounce packets through the router as fast as it
//          relays them, a window of them in flight. The question is the ceiling.
//
//   node tools/bench-relay.mjs --build build                          # Linux: starts ./isere_doom_worker
//   node tools/bench-relay.mjs --url http://10.0.0.109:8080           # a board running the router
//
// Options:
//   --players N     players besides the host in paced mode (default 3: four peers)
//   --duration SEC  seconds per mode (default 20)
//   --window N      packets in flight in flood mode (default 8)
//   --size BYTES    Doom packet size after the 8-byte header (default 24)
//   --md FILE       write the results as Markdown (default: print them)
//
// Latency is measured on this machine: each packet carries the time it was sent. Server
// figures come from /__metrics: CPU per relayed message (the JS listener's stretch), and
// the lowest free heap. The run fails if a packet is lost, duplicated or reordered.

import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

const opts = { build: null, url: null, players: 3, duration: 20, window: 8, size: 24, md: null, port: 8080 };
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  const v = () => process.argv[++i];
  if (a === '--build') opts.build = path.resolve(v());
  else if (a === '--url') opts.url = v().replace(/\/$/, '');
  else if (a === '--players') opts.players = Number(v());
  else if (a === '--duration') opts.duration = Number(v());
  else if (a === '--window') opts.window = Number(v());
  else if (a === '--size') opts.size = Number(v());
  else if (a === '--md') opts.md = v();
  else { console.error(`unknown option ${a}`); process.exit(2); }
}
if (!opts.url && !opts.build) {
  console.error('give --build <dir with isere_doom_worker> (Linux) or --url (a running router)');
  process.exit(2);
}

const HOST = 1;
const TIC_MS = 1000 / 35;

async function getJson(url, p) {
  const res = await fetch(url + p);
  if (!res.ok) throw new Error(`${p}: ${res.status}`);
  return res.json();
}

async function start() {
  if (opts.url) return { url: opts.url, stop: async () => {} };
  const url = `http://127.0.0.1:${opts.port}`;
  const child = spawn(path.join(opts.build, 'isere_doom_worker'), [], {
    env: { ...process.env, ISERE_NDJSON: '0' }, stdio: ['ignore', 'ignore', 'inherit'],
  });
  for (let i = 0; i < 100; i++) {
    try { await getJson(url, '/__version'); break; } catch { await sleep(50); }
  }
  return {
    url,
    stop: async () => { child.kill('SIGINT'); await new Promise((r) => child.on('exit', r)); },
  };
}

// [to][from][seq u32][sent f64][padding]
function packet(to, from, seq) {
  const b = new ArrayBuffer(8 + Math.max(12, opts.size));
  const v = new DataView(b);
  v.setUint32(0, to, true);
  v.setUint32(4, from, true);
  v.setUint32(8, seq, true);
  v.setFloat64(12, performance.now(), true);
  return b;
}

function connect(url, room, id, onPacket) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url.replace(/^http/, 'ws') + '/api/ws/' + room);
    ws.binaryType = 'arraybuffer';
    ws.addEventListener('message', (e) => {
      const v = new DataView(e.data);
      // [from][seq][sent]: the router dropped `to`
      onPacket(v.getUint32(0, true), v.getUint32(4, true), performance.now() - v.getFloat64(8, true));
    });
    ws.addEventListener('open', () => resolve(ws), { once: true });
    ws.addEventListener('error', () => reject(new Error(`peer ${id} could not connect`)), { once: true });
  });
}

function percentile(sorted, p) {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : 0;
}

// receives packets per sender, checking each arrives once and in order
function tracker() {
  const next = new Map();
  const latencies = [];
  let problems = 0;
  return {
    latencies,
    get problems() { return problems; },
    on: (from, seq, ms) => {
      const want = next.has(from) ? next.get(from) : seq;
      if (seq !== want) problems++;
      next.set(from, seq + 1);
      latencies.push(ms);
    },
  };
}

async function serverFigures(url) {
  const m = await getJson(url, '/__metrics').catch(() => null);
  return m && { ws: m.websockets, heapMinFree: m.device.heap_min_free, runtime: m.runtime };
}

function serverDelta(before, after) {
  if (!before || !after) return {};
  const calls = after.ws.handler_calls - before.ws.handler_calls;
  const cpuUs = after.ws.mean_handler_cpu_us * after.ws.handler_calls - before.ws.mean_handler_cpu_us * before.ws.handler_calls;
  return { cpu_us_per_message: calls ? cpuUs / calls : 0, heap_min_free: after.heapMinFree, handler_timeouts: after.ws.handler_timeouts - before.ws.handler_timeouts };
}

async function paced(url) {
  const { room } = await getJson(url, '/api/newroom');
  // each receiver checks its own stream: every player gets the host's sequence numbers
  const trackers = [tracker()];
  const host = await connect(url, room, HOST, trackers[0].on);
  host.send(packet(0, HOST, 0));
  const players = [];
  for (let i = 0; i < opts.players; i++) {
    const id = 100 + i;
    const t = tracker();
    trackers.push(t);
    const ws = await connect(url, room, id, t.on);
    ws.send(packet(HOST, id, 0));
    players.push({ id, ws });
  }
  await sleep(300);
  for (const t of trackers) t.latencies.length = 0;

  const before = await serverFigures(url);
  const tics = Math.round(opts.duration * 35);
  const start = performance.now();
  for (let seq = 1; seq <= tics; seq++) {
    for (const p of players) {
      p.ws.send(packet(HOST, p.id, seq));
      host.send(packet(p.id, HOST, seq));
    }
    const wait = start + seq * TIC_MS - performance.now();
    if (wait > 0) await sleep(wait);
  }
  await sleep(500);
  const after = await serverFigures(url);
  const sent = tics * players.length * 2;
  for (const p of players) p.ws.close();
  host.close();
  const all = trackers.flatMap((t) => t.latencies);
  const sorted = all.sort((a, b) => a - b);
  return {
    mode: `paced, ${players.length + 1} peers`, sent, received: all.length,
    problems: trackers.reduce((n, t) => n + t.problems, 0), rate: all.length / opts.duration, p50_ms: percentile(sorted, 0.5), p99_ms: percentile(sorted, 0.99),
    ...serverDelta(before, after),
  };
}

async function flood(url) {
  const { room } = await getJson(url, '/api/newroom');
  const PLAYER = 100;
  const t = tracker();
  let received = 0;
  let seq = 0;
  let running = true;
  let player;
  const host = await connect(url, room, HOST, (from, s, ms) => {
    t.on(from, s, ms);
    received++;
    // the host bounces each packet straight back to the player
    if (running) host.send(packet(PLAYER, HOST, s));
  });
  host.send(packet(0, HOST, 0));
  player = await connect(url, room, PLAYER, (from, s, ms) => {
    t.on(from, s, ms);
    received++;
    if (running) player.send(packet(HOST, PLAYER, ++seq));
  });
  player.send(packet(HOST, PLAYER, 0));
  await sleep(300);

  const before = await serverFigures(url);
  received = 0;
  t.latencies.length = 0;
  for (let i = 0; i < opts.window; i++) player.send(packet(HOST, PLAYER, ++seq));
  await sleep(opts.duration * 1000);
  running = false;
  const rate = received / opts.duration;
  await sleep(500);
  const after = await serverFigures(url);
  host.close();
  player.close();
  const sorted = [...t.latencies].sort((a, b) => a - b);
  return {
    mode: `flood, window ${opts.window}`, sent: null, received, problems: t.problems,
    rate, p50_ms: percentile(sorted, 0.5), p99_ms: percentile(sorted, 0.99), ...serverDelta(before, after),
  };
}

const server = await start();
let runtime = 'unknown';
const rows = [];
let failed = false;
try {
  runtime = (await getJson(server.url, '/__version')).runtime;
  for (const mode of [paced, flood]) {
    process.stderr.write(`[bench-relay] ${runtime} ${mode.name} ... `);
    const r = await mode(server.url);
    rows.push(r);
    const lost = r.sent !== null && r.received !== r.sent;
    if (r.problems > 0 || lost) failed = true;
    process.stderr.write(`${r.rate.toFixed(0)} msgs/s, p50 ${r.p50_ms.toFixed(2)} ms, p99 ${r.p99_ms.toFixed(2)} ms` +
      `${lost ? `, LOST ${r.sent - r.received}` : ''}${r.problems ? `, ${r.problems} OUT OF ORDER` : ''}\n`);
  }
} finally {
  await server.stop();
}

const md = [
  `### relay, ${runtime}`, '',
  `${opts.duration} s per mode, ${opts.size}-byte packets, ${process.platform}/${process.arch} client.`, '',
  '| mode | messages/s relayed | p50 | p99 | CPU per message | min free heap | lost or reordered |',
  '|---|---:|---:|---:|---:|---:|---:|',
  ...rows.map((r) => `| ${r.mode} | ${r.rate.toFixed(0)} | ${r.p50_ms.toFixed(2)} ms | ${r.p99_ms.toFixed(2)} ms | ` +
    `${r.cpu_us_per_message === undefined ? '–' : r.cpu_us_per_message.toFixed(1) + ' µs'} | ` +
    `${r.heap_min_free === undefined ? '–' : (r.heap_min_free / 1024).toFixed(0) + ' KB'} | ` +
    `${(r.sent === null ? 0 : r.sent - r.received) + r.problems} |`),
  '',
].join('\n');
if (opts.md) writeFileSync(opts.md, md + '\n');
else console.log(md);
process.exit(failed ? 1 : 0);
