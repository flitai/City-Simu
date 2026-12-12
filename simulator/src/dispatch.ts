// 派单演示的实时入口：用派单算法实验的仿真内核和策略驱动车辆、骑手，按 telemetry.proto 发往网关。
// 与 simulator/src/index.ts 相互独立，原有的 npm run sim 不受影响。
//
// 环境变量：
//   SCENARIO         场景名（experiments/scenarios/<名字>.json），默认 base
//   RIDE_POLICY      网约车策略，默认 R3；none 表示不跑网约车
//   DELIVERY_POLICY  外卖策略，默认 D5；none 表示不跑外卖
//   VALUE            R6-TD 的价值表文件（可选）
//   SEED             需求和行程噪声的种子，默认 1
//   START_HOUR       从当日几点开始演示，默认 10.5；之前的时段先快速算完（预热）
//   SPEED            仿真时间相对真实时间的倍速，默认 10
//   UDP_HOST UDP_PORT  网关地址，默认 127.0.0.1:9000
//   LOSS             模拟丢包率 0-1，默认 0
//   SET              场景改写，多项用逗号分隔，如 ridehail.fleet=3000,delivery.riders=6000
import dgram from 'node:dgram';
import fs from 'node:fs';
import { encodeEnvelope, CoordSystem, EntityType as T, EntityState as S, OrderService, OrderStatus, SCHEMA_VERSION } from '../../shared/proto.ts';
import { loadScenario, applyOverride } from '../../experiments/lib/scenario.ts';
import { cityContext, setupRide } from '../../experiments/lib/ride-run.ts';
import { setupDelivery } from '../../experiments/lib/delivery-run.ts';
import { loadHistory } from '../../experiments/lib/history-cache.ts';
import { makeRidePolicy, NEEDS_LP } from '../../policies/ridehail/index.ts';
import { makeDeliveryPolicy } from '../../policies/delivery/index.ts';
import { loadLpSolver } from '../../policies/solvers/lp.ts';
import { RS, VS, type RideSim, type Vehicle } from '../../sim-core/ridehail.ts';
import { CS, OS, PICK, DROP, type DeliverySim, type Rider } from '../../sim-core/delivery.ts';
import { tripPose, type Pose } from '../../sim-core/motion.ts';
import type { RideEnv } from '../../policies/ridehail/env.ts';

const env = (k: string, d: string) => process.env[k] ?? d;
const SCENARIO = env('SCENARIO', 'base');
const RIDE_POLICY = env('RIDE_POLICY', 'R3');
const DELIVERY_POLICY = env('DELIVERY_POLICY', 'D5');
const SEED = Number(env('SEED', '1'));
const START_HOUR = Number(env('START_HOUR', '10.5'));
const SPEED = Number(env('SPEED', '10'));
const HOST = env('UDP_HOST', '127.0.0.1');
const PORT = Number(env('UDP_PORT', '9000'));
const LOSS = Number(env('LOSS', '0'));
const TICK_MS = 100, SLICES = 10, MAX_PACKET = 1400;
const ORDER_MS = 1000, ORDER_FULL_MS = 10000;
const SRC_RIDE = 'dispatch-ride', SRC_DELIVERY = 'dispatch-delivery';

const sc = loadScenario(SCENARIO);
for (const s of env('SET', '').split(',').filter(Boolean)) applyOverride(sc, s);
const ctx = cityContext(sc.city);
const graph = ctx.w.graph;
const log = (m: string) => console.log(`[dispatch] ${m}`);
log(`场景 ${sc.name}，城市 ${sc.city}，路网 ${graph.n} 个节点；网约车策略 ${RIDE_POLICY}，外卖策略 ${DELIVERY_POLICY}，种子 ${SEED}`);

// ---------------- 搭建 ----------------
let ride: RideSim | null = null, deliv: DeliverySim | null = null;
if (RIDE_POLICY !== 'none') {
  const extras: Partial<RideEnv> = {};
  if (NEEDS_LP.has(RIDE_POLICY)) {
    extras.lp = await loadLpSolver();
    extras.history = loadHistory(ctx, sc, 5, undefined, log);
    const vf = process.env.VALUE;
    if (vf) extras.valueTable = JSON.parse(fs.readFileSync(vf, 'utf8'));
  }
  ride = setupRide(ctx, sc, (e) => makeRidePolicy(RIDE_POLICY, {}, e), SEED, extras).sim;
  ride.start(sc.horizon.start_s, sc.horizon.end_s);
  log(`网约车：${ride.vehicles.length} 辆车，${ride.stations.length} 个充电站`);
}
if (DELIVERY_POLICY !== 'none') {
  deliv = setupDelivery(ctx, sc, (e) => makeDeliveryPolicy(DELIVERY_POLICY, {}, e), SEED).sim;
  deliv.start(sc.horizon.start_s, sc.horizon.end_s);
  log(`外卖：${deliv.riders.length} 个骑手`);
}
if (!ride && !deliv) throw new Error('RIDE_POLICY 和 DELIVERY_POLICY 不能都是 none');

// 预热：把开始时刻之前的时段快速算完
const tBegin = Math.max(sc.horizon.start_s, Math.min(START_HOUR * 3600, sc.horizon.end_s));
const tEnd = sc.horizon.end_s + sc.horizon.drain_s;
{
  const w0 = Date.now();
  ride?.eng.runUntil(tBegin); deliv?.eng.runUntil(tBegin);
  log(`预热到 ${hhmm(tBegin)}，用时 ${((Date.now() - w0) / 1000).toFixed(1)} 秒`);
}
function hhmm(t: number) { const m = Math.floor(t / 60); return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; }

// ---------------- 发送 ----------------
const sock = dgram.createSocket('udp4');
const seq: Record<string, number> = { [SRC_RIDE]: 0, [SRC_DELIVERY]: 0 };
let sentPackets = 0, droppedPackets = 0;
function sendRaw(buf: Uint8Array) {
  if (LOSS > 0 && Math.random() < LOSS) { droppedPackets++; return; }
  sock.send(Buffer.from(buf), PORT, HOST);
  sentPackets++;
}
function envelope(source: string, payload: object) {
  return { schemaVersion: SCHEMA_VERSION, sourceId: source, seq: ++seq[source], sentAtMs: Date.now(), cityId: sc.city, coordSystem: CoordSystem.WGS84, ...payload };
}
/** 按 chunk 条一包发送；超过 1400 字节的包减半重发 */
function sendBatch(source: string, field: 'positions' | 'orders', items: object[], chunk0: number) {
  let start = 0, chunk = chunk0;
  while (start < items.length) {
    const part = items.slice(start, start + chunk);
    const buf = encodeEnvelope(envelope(source, { [field]: { items: part } }) as never);
    if (buf.length > MAX_PACKET && part.length > 1) { seq[source]--; chunk = Math.max(1, Math.floor(part.length / 2)); continue; }
    sendRaw(buf);
    start += part.length;
  }
}

// ---------------- 位置 ----------------
const RIDE_STATE = [S.IDLE, S.TO_PASSENGER, S.WITH_PASSENGER, S.REPOSITIONING, S.SEEKING_CHARGER, S.QUEUING, S.CHARGING];
const RIDER_STATE = [S.OFFLINE, S.IDLE, S.TO_PICKUP, S.AT_PICKUP, S.DELIVERING, S.DELIVERING, S.REPOSITIONING];
const pose: Pose = { lon: 0, lat: 0, heading: 0, speed: 0 };
const vehHeading = new Float32Array(ride ? ride.vehicles.length : 0);
const riderHeading = new Float32Array(deliv ? deliv.riders.length : 0);
/** 骑手上一次上报时是否离线：离线只报一次，之后不再发 */
const riderWasOffline = new Uint8Array(deliv ? deliv.riders.length : 0).fill(1);
const pad = (i: number) => String(i).padStart(6, '0');

function vehiclePosition(sim: RideSim, v: Vehicle, now: number, tsMs: number) {
  if (v.trip) { tripPose(v.trip, now, graph, pose); if (pose.speed > 0) vehHeading[v.id] = pose.heading; }
  else { pose.lon = graph.lon[v.node]; pose.lat = graph.lat[v.node]; pose.speed = 0; }
  const e = sim.energy(v), p = sim.p;
  const atStation = v.station >= 0 && (v.state === VS.TO_CHARGER || v.state === VS.QUEUING || v.state === VS.CHARGING);
  return {
    entityId: `RV${pad(v.id)}`, entityType: T.ELECTRIC_VEHICLE, tsMs,
    lonE7: Math.round(pose.lon * 1e7), latE7: Math.round(pose.lat * 1e7),
    speedDmps: Math.round(pose.speed * 10), headingDdeg: Math.round(vehHeading[v.id] * 10) % 3600, state: RIDE_STATE[v.state],
    ev: { socPct: Math.max(0, Math.min(100, Math.round((100 * e) / p.battery_kwh))), rangeKm: Math.max(0, Math.round(e / p.kwh_per_km)), stationId: atStation ? sim.stations[v.station].id : '' },
  };
}
function riderPosition(sim: DeliverySim, r: Rider, tsMs: number) {
  sim.pose(r, pose);
  if (pose.speed > 0) riderHeading[r.id] = pose.heading;
  let orders = 0;
  for (const s of r.plan) if (s.kind === DROP) orders++;
  return {
    entityId: `DR${pad(r.id)}`, entityType: T.DELIVERY_RIDER, tsMs,
    lonE7: Math.round(pose.lon * 1e7), latE7: Math.round(pose.lat * 1e7),
    speedDmps: Math.round(pose.speed * 10), headingDdeg: Math.round(riderHeading[r.id] * 10) % 3600, state: RIDER_STATE[r.state],
    rider: { activeOrders: orders, zoneId: '', vehicleKind: 1 },
  };
}

// ---------------- 未完成订单 ----------------
// 每秒比较一次"现在未完成的订单"和"上次发过的"，只发有变化的；每 10 秒把全部未完成订单重发一遍（对付丢包，
// 也让网关知道它们还在）。已上车、已取餐、已放弃的订单发一条 CLOSED。
interface OpenOrder { status: number; o: number; d: number; t: number }
const sentOrders: Record<string, Map<string, number>> = { [SRC_RIDE]: new Map(), [SRC_DELIVERY]: new Map() };
function collectRide(sim: RideSim, cur: Map<string, OpenOrder>) {
  for (const q of sim.waiting) cur.set(`R${q.id}`, { status: OrderStatus.WAITING, o: q.o, d: q.d, t: q.t });
  for (const v of sim.vehicles) {
    const q = v.req;
    if (v.state === VS.TO_PICKUP && q && q.state === RS.ASSIGNED) cur.set(`R${q.id}`, { status: OrderStatus.ASSIGNED, o: q.o, d: q.d, t: q.t });
  }
}
function collectDelivery(sim: DeliverySim, cur: Map<string, OpenOrder>) {
  for (const q of sim.open) cur.set(`D${q.id}`, { status: OrderStatus.WAITING, o: q.o, d: q.d, t: q.t });
  for (const r of sim.riders) {
    for (const s of r.plan) {
      if (s.kind === PICK && s.o.state === OS.ASSIGNED) cur.set(`D${s.o.id}`, { status: OrderStatus.ASSIGNED, o: s.o.o, d: s.o.d, t: s.o.t });
    }
  }
}
function sendOrders(source: string, service: number, cur: Map<string, OpenOrder>, full: boolean) {
  const sent = sentOrders[source], tsMs = Date.now(), items: object[] = [];
  const rec = (id: string, q: OpenOrder | null, status: number) => ({
    orderId: id, service, status, tsMs,
    lonE7: q ? Math.round(graph.lon[q.o] * 1e7) : 0, latE7: q ? Math.round(graph.lat[q.o] * 1e7) : 0,
    destLonE7: q ? Math.round(graph.lon[q.d] * 1e7) : 0, destLatE7: q ? Math.round(graph.lat[q.d] * 1e7) : 0,
    createdS: q ? Math.max(0, Math.round(q.t)) : 0,
  });
  for (const [id, q] of cur) {
    if (full || sent.get(id) !== q.status) { items.push(rec(id, q, q.status)); sent.set(id, q.status); }
  }
  for (const id of [...sent.keys()]) {
    if (!cur.has(id)) { items.push(rec(id, null, OrderStatus.CLOSED)); sent.delete(id); }
  }
  if (items.length) sendBatch(source, 'orders', items, 28);
}

// ---------------- 指标 ----------------
type Item = { key: string; value: number; label: string; unit: string; digits: number };
const item = (key: string, label: string, value: number, unit = '', digits = 0): Item => ({ key, label, value: Number.isFinite(value) ? value : 0, unit, digits });
/** 数组的均值，增量地累加（数组只增不减） */
function runningMean(a: number[]) {
  let n = 0, sum = 0;
  return () => { for (; n < a.length; n++) sum += a[n]; return n ? sum / n : 0; };
}
const rideWait = ride ? runningMean(ride.m.waits) : null;
const delivDur = deliv ? runningMean(deliv.m.durations) : null;

function rideKpi(sim: RideSim): Item[] {
  const m = sim.m;
  const done = m.served + m.abandoned;
  const total = m.dist.reduce((a, b) => a + b, 0);
  let soc = 0, charging = 0, queuing = 0, busy = 0;
  for (const v of sim.vehicles) {
    soc += sim.energy(v);
    if (v.state === VS.CHARGING) charging++; else if (v.state === VS.QUEUING) queuing++;
    else if (v.state === VS.TO_PICKUP || v.state === VS.OCCUPIED) busy++;
  }
  return [
    item('requests', '今日订单', m.requests, '单'),
    item('served_rate', '完成率', done ? (100 * m.served) / done : 0, '%', 1),
    item('abandoned', '放弃订单', m.abandoned, '单'),
    item('waiting', '等待派单', sim.waiting.length, '单'),
    item('wait_mean', '平均等待上车', rideWait!(), '秒'),
    item('busy_share', '接驾或载客的车', (100 * busy) / Math.max(1, sim.vehicles.length), '%', 1),
    item('empty_share', '空驶里程占比', total ? (100 * (m.dist[0] + m.dist[2] + m.dist[3])) / total : 0, '%', 1),
    item('soc_mean', '车队平均电量', (100 * soc) / (sim.vehicles.length * sim.p.battery_kwh), '%', 1),
    item('charging', '充电 / 排队', charging, ` / ${queuing} 辆`),
    item('revenue', '累计车费', m.revenue / 1e4, '万元', 1),
  ];
}
function deliveryKpi(sim: DeliverySim): Item[] {
  const m = sim.m;
  let online = 0, idle = 0, carried = 0;
  for (const r of sim.riders) {
    if (!r.online) continue;
    online++;
    if (r.plan.length === 0) idle++;
    for (const s of r.plan) if (s.kind === DROP) carried++;
  }
  return [
    item('orders', '今日订单', m.orders, '单'),
    item('delivered', '已送达', m.delivered, '单'),
    item('on_time', '准时率', m.delivered ? (100 * m.onTime) / m.delivered : 0, '%', 1),
    item('dur_mean', '平均配送时长', delivDur!() / 60, '分钟', 1),
    item('open', '待指派', sim.open.length, '单'),
    item('carried', '骑手手上的订单', carried, '单'),
    item('online', '在线骑手', online, '人'),
    item('idle_share', '空闲骑手', online ? (100 * idle) / online : 0, '%', 1),
    item('bundle', '并单率', m.picked ? (100 * m.bundled) / m.picked : 0, '%', 1),
  ];
}

// ---------------- 主循环 ----------------
const wall0 = Date.now();
let slice = 0, lastOrders = 0, lastFull = 0, lastKpi = 0, lastStations = 0, lastBeat = 0, lastLog = Date.now(), finished = false;
log(`开始演示：仿真时间从 ${hhmm(tBegin)} 起，${SPEED} 倍速，发往 udp://${HOST}:${PORT}`);

setInterval(() => {
  const wall = Date.now();
  const now = Math.min(tEnd, tBegin + ((wall - wall0) / 1000) * SPEED);
  ride?.eng.runUntil(now); deliv?.eng.runUntil(now);

  // 位置：实体分 10 片轮流上报，每个实体每秒一次
  if (ride) {
    const items: object[] = [];
    for (let i = slice; i < ride.vehicles.length; i += SLICES) items.push(vehiclePosition(ride, ride.vehicles[i], now, wall));
    sendBatch(SRC_RIDE, 'positions', items, 24);
  }
  if (deliv) {
    const items: object[] = [];
    for (let i = slice; i < deliv.riders.length; i += SLICES) {
      const r = deliv.riders[i], off = r.state === CS.OFFLINE;
      if (off && riderWasOffline[i]) continue;
      riderWasOffline[i] = off ? 1 : 0;
      items.push(riderPosition(deliv, r, wall));
    }
    sendBatch(SRC_DELIVERY, 'positions', items, 24);
  }
  slice = (slice + 1) % SLICES;

  if (wall - lastOrders >= ORDER_MS) {
    const full = wall - lastFull >= ORDER_FULL_MS;
    if (ride) { const cur = new Map<string, OpenOrder>(); collectRide(ride, cur); sendOrders(SRC_RIDE, OrderService.RIDE_HAILING, cur, full); }
    if (deliv) { const cur = new Map<string, OpenOrder>(); collectDelivery(deliv, cur); sendOrders(SRC_DELIVERY, OrderService.FOOD_DELIVERY, cur, full); }
    lastOrders = wall; if (full) lastFull = wall;
  }
  if (wall - lastKpi >= 1000) {
    if (ride) sendRaw(encodeEnvelope(envelope(SRC_RIDE, { kpi: { service: 'ridehail', tsMs: wall, simTimeS: now, speed: SPEED, policy: RIDE_POLICY, items: rideKpi(ride) } }) as never));
    if (deliv) sendRaw(encodeEnvelope(envelope(SRC_DELIVERY, { kpi: { service: 'delivery', tsMs: wall, simTimeS: now, speed: SPEED, policy: DELIVERY_POLICY, items: deliveryKpi(deliv) } }) as never));
    lastKpi = wall;
  }
  if (ride && wall - lastStations >= 5000) {
    const items = ride.stations.map((s) => ({ stationId: s.id, tsMs: wall, totalPorts: s.ports, availablePorts: Math.max(0, s.ports - s.busy), queueLength: s.queue.length, powerKw: Math.round(s.busy * s.kw) }));
    for (let i = 0; i < items.length; i += 30) sendRaw(encodeEnvelope(envelope(SRC_RIDE, { stations: { items: items.slice(i, i + 30) } }) as never));
    lastStations = wall;
  }
  if (wall - lastBeat >= 2000) {
    if (ride) sendRaw(encodeEnvelope(envelope(SRC_RIDE, { heartbeat: { onlineEntities: ride.vehicles.length } }) as never));
    if (deliv) sendRaw(encodeEnvelope(envelope(SRC_DELIVERY, { heartbeat: { onlineEntities: deliv.riders.reduce((a, r) => a + (r.state === CS.OFFLINE ? 0 : 1), 0) } }) as never));
    lastBeat = wall;
  }
  if (wall - lastLog >= 10000) {
    const parts = [`仿真时间 ${hhmm(now)}`, `已发送 ${sentPackets} 包`];
    if (LOSS > 0) parts.push(`模拟丢弃 ${droppedPackets} 包`);
    if (ride) parts.push(`网约车等待 ${ride.waiting.length} 单`);
    if (deliv) parts.push(`外卖待指派 ${deliv.open.length} 单`);
    parts.push(`未完成订单 ${sentOrders[SRC_RIDE].size + sentOrders[SRC_DELIVERY].size} 个`);
    log(parts.join('，'));
    lastLog = wall;
  }
  if (now >= tEnd && !finished) {
    finished = true;
    log(`仿真时间到 ${hhmm(tEnd)}，这一天结束。实体停在原地继续上报；重新运行可以再看一遍`);
  }
}, TICK_MS);
