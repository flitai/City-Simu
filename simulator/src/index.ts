// UDP 模拟器：按 telemetry.proto 格式模拟一万级电动车和配送骑手，发往网关。
// 环境变量：CITY  EV_COUNT  RIDER_COUNT  UDP_HOST  UDP_PORT  LOSS(丢包率 0-1)  REORDER(乱序率 0-1)  SPEEDUP(充电/耗电加速倍数)
import dgram from 'node:dgram';
import { loadCity, loadStations, loadStores } from '../../shared/config.ts';
import { loadRoadGraph, type RoadGraph } from '../../shared/roads.ts';
import { encodeEnvelope, CoordSystem, EntityType as T, EntityState as S, SCHEMA_VERSION } from '../../shared/proto.ts';

const env = (k: string, d: string) => process.env[k] ?? d;
const CITY = env('CITY', 'beijing');
const EV_COUNT = Number(env('EV_COUNT', '6000'));
const RIDER_COUNT = Number(env('RIDER_COUNT', '6000'));
const HOST = env('UDP_HOST', '127.0.0.1');
const PORT = Number(env('UDP_PORT', '9000'));
const LOSS = Number(env('LOSS', '0'));
const REORDER = Number(env('REORDER', '0'));
const SPEEDUP = Number(env('SPEEDUP', '10'));
const TICK_MS = 1000;
const SLICES = 10;
const MAX_PACKET = 1400;

const city = loadCity(CITY);
const graph = loadRoadGraph(city);
const stationsDef = loadStations(city);
const storesDef = loadStores(city);
console.log(`[sim] 城市 ${city.name}，路网 ${graph.n} 个节点（${graph.source}），充电站 ${stationsDef.length}，门店 ${storesDef.length}`);
console.log(`[sim] 电动车 ${EV_COUNT}，骑手 ${RIDER_COUNT}，发往 udp://${HOST}:${PORT}，丢包率 ${LOSS}，乱序率 ${REORDER}`);

const stations = stationsDef.map((s) => ({ ...s, node: graph.nearest(...graph.proj.toXY(s.lon, s.lat)), charging: new Set<number>(), queue: [] as number[] }));
const stores = storesDef.map((s) => ({ ...s, node: graph.nearest(...graph.proj.toXY(s.lon, s.lat)) }));

// ---------------- 实体 ----------------
interface Agent {
  idx: number; id: string; type: number; state: number;
  path: number[]; k: number; prog: number; // 当前位于 path[k] -> path[k+1] 边上，已走 prog 米
  maxSpeed: number; speed: number; heading: number;
  lon: number; lat: number;
  waitUntil: number;
  soc: number; station: number; // EV
  orders: number; store: number; zone: string; // 骑手
}
const agents: Agent[] = [];
const randNode = () => { let n; do { n = Math.floor(Math.random() * graph.n); } while (graph.adj[n].length === 0); return n; };

function makeAgent(type: number, i: number): Agent {
  const node = randNode();
  const a: Agent = {
    idx: agents.length, type, state: S.IDLE, path: [node], k: 0, prog: 0,
    id: type === T.ELECTRIC_VEHICLE ? `EV${String(i).padStart(6, '0')}` : `RD${String(i).padStart(6, '0')}`,
    maxSpeed: type === T.ELECTRIC_VEHICLE ? 11 + Math.random() * 8 : 4 + Math.random() * 2.5,
    speed: 0, heading: Math.random() * 360, lon: graph.lon[node], lat: graph.lat[node],
    waitUntil: Date.now() + Math.random() * 20000,
    soc: 15 + Math.random() * 85, station: -1,
    orders: 0, store: -1, zone: '',
  };
  return a;
}
for (let i = 0; i < EV_COUNT; i++) agents.push(makeAgent(T.ELECTRIC_VEHICLE, i));
for (let i = 0; i < RIDER_COUNT; i++) agents.push(makeAgent(T.DELIVERY_RIDER, i));

const curNode = (a: Agent) => a.path[Math.min(a.k, a.path.length - 1)];

function setTrip(a: Agent, goal: number): boolean {
  const p = graph.route(curNode(a), goal, a.maxSpeed);
  if (!p || p.length < 2) return false;
  a.path = p; a.k = 0; a.prog = 0;
  return true;
}

function nearestStation(a: Agent): number {
  let best = -1, bd = Infinity;
  const n = curNode(a);
  for (let i = 0; i < stations.length; i++) {
    const d = graph.dist(n, stations[i].node);
    if (d < bd) { bd = d; best = i; }
  }
  return best;
}

/** 沿路径前进 dt 秒，到达终点返回 true */
function move(a: Agent, dt: number): boolean {
  let remain = a.speed * dt;
  while (a.k < a.path.length - 1) {
    const u = a.path[a.k], v = a.path[a.k + 1];
    const len = graph.dist(u, v);
    const edgeSpeed = graph.adjSpeed[u][graph.adj[u].indexOf(v)] ?? a.maxSpeed;
    a.speed = Math.min(a.maxSpeed, edgeSpeed) * (0.75 + Math.random() * 0.25);
    if (a.prog + remain < len) {
      a.prog += remain;
      const t = a.prog / len;
      a.lon = graph.lon[u] + (graph.lon[v] - graph.lon[u]) * t;
      a.lat = graph.lat[u] + (graph.lat[v] - graph.lat[u]) * t;
      a.heading = (Math.atan2(graph.x[v] - graph.x[u], graph.y[v] - graph.y[u]) * 180 / Math.PI + 360) % 360;
      if (a.type === T.ELECTRIC_VEHICLE) a.soc = Math.max(0, a.soc - remain / 1000 * 0.2 * SPEEDUP / 10);
      return false;
    }
    remain -= len - a.prog;
    if (a.type === T.ELECTRIC_VEHICLE) a.soc = Math.max(0, a.soc - (len - a.prog) / 1000 * 0.2 * SPEEDUP / 10);
    a.prog = 0; a.k++;
  }
  const n = a.path[a.path.length - 1];
  a.lon = graph.lon[n]; a.lat = graph.lat[n]; a.speed = 0;
  return true;
}

function stepEV(a: Agent, dt: number, now: number) {
  switch (a.state) {
    case S.IDLE:
      if (now < a.waitUntil) return;
      if (a.soc < 25 && stations.length) { goCharge(a); return; }
      if (setTrip(a, graph.randomNear(curNode(a), 1500, 8000))) a.state = S.DRIVING;
      else a.waitUntil = now + 5000;
      return;
    case S.DRIVING:
      if (move(a, dt)) {
        a.state = S.IDLE; a.waitUntil = now + 3000 + Math.random() * 30000;
        if (a.soc < 25 && stations.length) goCharge(a);
      }
      return;
    case S.SEEKING_CHARGER:
      if (move(a, dt)) {
        const st = stations[a.station];
        if (st.charging.size < st.ports) { st.charging.add(a.idx); a.state = S.CHARGING; }
        else { st.queue.push(a.idx); a.state = S.QUEUING; }
      }
      return;
    case S.QUEUING: {
      const st = stations[a.station];
      if (st.charging.size < st.ports && st.queue[0] === a.idx) {
        st.queue.shift(); st.charging.add(a.idx); a.state = S.CHARGING;
      }
      return;
    }
    case S.CHARGING:
      a.soc = Math.min(100, a.soc + dt * 0.05 * SPEEDUP);
      if (a.soc >= 80 + Math.random() * 15) {
        stations[a.station].charging.delete(a.idx);
        a.station = -1; a.state = S.IDLE; a.waitUntil = now + 2000;
      }
      return;
  }
}
function goCharge(a: Agent) {
  const si = nearestStation(a);
  if (si < 0) return;
  a.station = si;
  if (curNode(a) === stations[si].node || setTrip(a, stations[si].node)) a.state = S.SEEKING_CHARGER;
  if (curNode(a) === stations[si].node) { a.path = [curNode(a)]; a.k = 0; }
}

function stepRider(a: Agent, dt: number, now: number) {
  switch (a.state) {
    case S.IDLE:
      if (now < a.waitUntil || stores.length === 0) return;
      { // 接单：附近 3 公里内随机门店
        const here = curNode(a);
        let si = -1;
        for (let t = 0; t < 20; t++) {
          const c = Math.floor(Math.random() * stores.length);
          if (graph.dist(here, stores[c].node) < 2000) { si = c; break; }
        }
        if (si < 0) si = Math.floor(Math.random() * stores.length);
        a.store = si; a.zone = stores[si].zone_id ?? ''; a.orders = Math.random() < 0.3 ? 2 : 1;
        if (setTrip(a, stores[si].node)) a.state = S.TO_PICKUP;
        else { a.state = S.AT_PICKUP; a.waitUntil = now + 10000; }
      }
      return;
    case S.TO_PICKUP:
      if (move(a, dt)) { a.state = S.AT_PICKUP; a.waitUntil = now + 10000 + Math.random() * 50000; }
      return;
    case S.AT_PICKUP:
      if (now < a.waitUntil) return;
      if (setTrip(a, graph.randomNear(curNode(a), 500, 3500))) a.state = S.DELIVERING;
      else { a.state = S.IDLE; a.orders = 0; }
      return;
    case S.DELIVERING:
      if (move(a, dt)) {
        a.orders = Math.max(0, a.orders - 1);
        if (a.orders > 0 && setTrip(a, graph.randomNear(curNode(a), 300, 1500))) return;
        a.state = S.IDLE; a.orders = 0; a.waitUntil = now + 5000 + Math.random() * 40000;
      }
      return;
  }
}

// ---------------- 预热：先快进几分钟，让各种状态分布接近稳态 ----------------
{
  const WARMUP_S = Number(env('WARMUP_S', '900'));
  const t0 = Date.now(), start = t0 - WARMUP_S * 1000;
  for (const a of agents) a.waitUntil = start + Math.random() * 60000;
  for (let sim = 0; sim < WARMUP_S; sim += 3) {
    const now = start + sim * 1000;
    for (const a of agents) { if (a.type === T.ELECTRIC_VEHICLE) stepEV(a, 3, now); else stepRider(a, 3, now); }
  }
  console.log(`[sim] 预热 ${WARMUP_S} 秒模拟时间，用时 ${Date.now() - t0} ms`);
}

// ---------------- 发送 ----------------
const sock = dgram.createSocket('udp4');
const seq: Record<string, number> = { 'sim-ev-platform': 0, 'sim-rider-platform': 0 };
let held: Buffer | null = null; // 用于模拟乱序
let sentPackets = 0, droppedPackets = 0;

function sendRaw(buf: Uint8Array) {
  if (Math.random() < LOSS) { droppedPackets++; return; }
  const b = Buffer.from(buf);
  if (REORDER > 0 && !held && Math.random() < REORDER) { held = b; return; }
  sock.send(b, PORT, HOST);
  sentPackets++;
  if (held) { sock.send(held, PORT, HOST); sentPackets++; held = null; }
}

function envelope(source: string, payload: object) {
  return { schemaVersion: SCHEMA_VERSION, sourceId: source, seq: ++seq[source], sentAtMs: Date.now(), cityId: city.city_id, coordSystem: CoordSystem.WGS84, ...payload };
}

function sendPositions(source: string, items: object[]) {
  let start = 0, chunk = 24;
  while (start < items.length) {
    const part = items.slice(start, start + chunk);
    const buf = encodeEnvelope(envelope(source, { positions: { items: part } }) as never);
    if (buf.length > MAX_PACKET && part.length > 1) { seq[source]--; chunk = Math.max(1, Math.floor(part.length / 2)); continue; }
    sendRaw(buf);
    start += part.length;
  }
}

function toPosition(a: Agent, now: number) {
  const base = {
    entityId: a.id, entityType: a.type, tsMs: now,
    lonE7: Math.round(a.lon * 1e7), latE7: Math.round(a.lat * 1e7),
    speedDmps: Math.round(a.speed * 10), headingDdeg: Math.round(a.heading * 10), state: a.state,
  };
  return a.type === T.ELECTRIC_VEHICLE
    ? { ...base, ev: { socPct: Math.round(a.soc), rangeKm: Math.round(a.soc * 4.5), stationId: a.station >= 0 ? stations[a.station].id : '' } }
    : { ...base, rider: { activeOrders: a.orders, zoneId: a.zone, vehicleKind: 1 } };
}

let slice = 0;
setInterval(() => {
  const now = Date.now();
  const dt = TICK_MS / 1000;
  const evItems: object[] = [], rdItems: object[] = [];
  for (let i = slice; i < agents.length; i += SLICES) {
    const a = agents[i];
    if (a.type === T.ELECTRIC_VEHICLE) { stepEV(a, dt, now); evItems.push(toPosition(a, now)); }
    else { stepRider(a, dt, now); rdItems.push(toPosition(a, now)); }
  }
  sendPositions('sim-ev-platform', evItems);
  sendPositions('sim-rider-platform', rdItems);
  slice = (slice + 1) % SLICES;
}, TICK_MS / SLICES);

// 充电站状态，每 5 秒
setInterval(() => {
  const now = Date.now();
  const items = stations.map((s) => ({
    stationId: s.id, tsMs: now, totalPorts: s.ports, availablePorts: Math.max(0, s.ports - s.charging.size),
    queueLength: s.queue.length, powerKw: Math.round(s.charging.size * Math.min(s.max_power_kw, 60)),
  }));
  for (let i = 0; i < items.length; i += 30) {
    sendRaw(encodeEnvelope(envelope('sim-ev-platform', { stations: { items: items.slice(i, i + 30) } }) as never));
  }
}, 5000);

// 心跳，每 2 秒
setInterval(() => {
  sendRaw(encodeEnvelope(envelope('sim-ev-platform', { heartbeat: { onlineEntities: EV_COUNT } }) as never));
  sendRaw(encodeEnvelope(envelope('sim-rider-platform', { heartbeat: { onlineEntities: RIDER_COUNT } }) as never));
}, 2000);

setInterval(() => {
  console.log(`[sim] 已发送 ${sentPackets} 包，模拟丢弃 ${droppedPackets} 包`);
}, 10000);
