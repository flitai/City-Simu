// 数据接入网关：UDP(Protobuf) -> 校验/去重/坐标转换 -> 内存状态 -> WebSocket 推送前端
// 环境变量：UDP_PORT(默认 9000)  HTTP_PORT(默认 8080)  PUSH_MS(默认 500)  OFFLINE_MS(默认 30000)
//           ORDER_TTL_MS(未完成订单多久没刷新就按已结束处理，默认 30000)
//           TILES_DIR(本地底图目录，默认 <项目>/tiles)
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { decodeEnvelope, SCHEMA_VERSION, CoordSystem, EntityState, OrderStatus, type EnvelopeObj, type PositionObj, type OrderObj, type KpiObj } from '../../shared/proto.ts';
import { gcj02ToWgs84, bd09ToWgs84 } from '../../shared/geo.ts';
import { listCities, loadCity, loadStations, loadStores, loadDispatchStores, CONFIG_DIR } from '../../shared/config.ts';

const UDP_PORT = Number(process.env.UDP_PORT ?? 9000);
const HTTP_PORT = Number(process.env.HTTP_PORT ?? 8080);
const PUSH_MS = Number(process.env.PUSH_MS ?? 500);
const OFFLINE_MS = Number(process.env.OFFLINE_MS ?? 30000);
const ORDER_TTL_MS = Number(process.env.ORDER_TTL_MS ?? 30000);
const TILES_DIR = path.resolve(process.env.TILES_DIR ?? path.join(CONFIG_DIR, '../tiles'));

// ---------------- 状态 ----------------
interface Entity {
  idx: number; key: string; id: string; source: string; type: number; state: number;
  lon: number; lat: number; speed: number; heading: number; ts: number; lastSeen: number; online: boolean;
  soc: number; rangeKm: number; stationId: string; orders: number; zoneId: string; vehicleKind: number;
}
interface StationLive { stationId: string; ts: number; total: number; available: number; queue: number; powerKw: number }
/** 未完成订单。oid 是网关分配的整数编号，推给前端时只带它 */
interface OrderLive {
  oid: number; key: string; id: string; source: string; service: number; status: number;
  lon: number; lat: number; dlon: number; dlat: number; createdS: number; ts: number; lastSeen: number;
}

class CityState {
  entities = new Map<string, Entity>();
  byIdx: Entity[] = [];
  dirty = new Set<number>();
  removed = new Set<number>();
  newDict: Entity[] = [];
  stations = new Map<string, StationLive>();
  stationsDirty = false;
  orders = new Map<string, OrderLive>();
  ordersDirty = new Set<OrderLive>();
  ordersRemoved: number[] = [];
  nextOid = 0;
  /** 各业务线最近一次的指标快照，以及是否有还没推给前端的 */
  kpi = new Map<string, KpiObj>();
  kpiDirty = new Set<string>();
  clients = new Set<WebSocket>();
  constructor(readonly cityId: string) {}
}
const cities = new Map<string, CityState>();
const cityState = (id: string) => { let c = cities.get(id); if (!c) { c = new CityState(id); cities.set(id, c); } return c; };

interface SourceStats {
  packets: number; bytes: number; positions: number; lastSeq: number; lost: number; outOfOrder: number;
  latencyMs: number; heartbeatOnline: number; lastSeen: number;
  pps: number; posPerSec: number; _p: number; _pos: number;
}
const sources = new Map<string, SourceStats>();
let badPackets = 0, rejectedVersion = 0, staleRecords = 0, expiredOrders = 0;

function toWgs(coord: number, lon: number, lat: number): [number, number] {
  if (coord === CoordSystem.GCJ02) return gcj02ToWgs84(lon, lat);
  if (coord === CoordSystem.BD09) return bd09ToWgs84(lon, lat);
  return [lon, lat];
}

function applyPosition(city: CityState, source: string, coord: number, p: PositionObj, now: number) {
  const key = `${source}:${p.entityId}`;
  let e = city.entities.get(key);
  if (e && p.tsMs <= e.ts) { staleRecords++; return; } // 乱序或重复的旧数据
  const [lon, lat] = toWgs(coord, p.lonE7 / 1e7, p.latE7 / 1e7);
  if (!e) {
    e = {
      idx: city.byIdx.length, key, id: p.entityId, source, type: p.entityType, state: 0,
      lon, lat, speed: 0, heading: 0, ts: 0, lastSeen: 0, online: false,
      soc: 0, rangeKm: 0, stationId: '', orders: 0, zoneId: '', vehicleKind: 0,
    };
    city.entities.set(key, e); city.byIdx.push(e); city.newDict.push(e);
  }
  e.type = p.entityType; e.state = p.state; e.lon = lon; e.lat = lat;
  e.speed = p.speedDmps / 10; e.heading = p.headingDdeg / 10; e.ts = p.tsMs; e.lastSeen = now;
  if (p.ev) { e.soc = p.ev.socPct; e.rangeKm = p.ev.rangeKm; e.stationId = p.ev.stationId; }
  if (p.rider) { e.orders = p.rider.activeOrders; e.zoneId = p.rider.zoneId; e.vehicleKind = p.rider.vehicleKind; }
  if (e.state === EntityState.OFFLINE) {
    if (e.online) { e.online = false; city.removed.add(e.idx); city.dirty.delete(e.idx); }
    return;
  }
  if (!e.online) { e.online = true; city.removed.delete(e.idx); }
  city.dirty.add(e.idx);
}

// 订单：未完成的存下来，已结束的删掉。同一订单按 ts_ms 去重；已删掉的订单迟到的旧记录会被当成新订单存一次，
// 之后因为没有刷新而过期（发送端每次重发都带新的 ts_ms，所以正常情况下不会出现）
function applyOrder(city: CityState, source: string, coord: number, o: OrderObj, now: number) {
  const key = `${source}:${o.orderId}`;
  let e = city.orders.get(key);
  if (e && o.tsMs <= e.ts) { staleRecords++; return; }
  if (o.status === OrderStatus.CLOSED) {
    if (e) { city.orders.delete(key); city.ordersDirty.delete(e); city.ordersRemoved.push(e.oid); }
    return;
  }
  const [lon, lat] = toWgs(coord, o.lonE7 / 1e7, o.latE7 / 1e7);
  const [dlon, dlat] = toWgs(coord, o.destLonE7 / 1e7, o.destLatE7 / 1e7);
  if (!e) {
    e = { oid: city.nextOid++, key, id: o.orderId, source, service: o.service, status: 0, lon, lat, dlon, dlat, createdS: o.createdS, ts: 0, lastSeen: 0 };
    city.orders.set(key, e);
  }
  // 只有新订单和状态变化才推给前端；周期性的重发只刷新 lastSeen
  if (e.status !== o.status || e.lon !== lon || e.lat !== lat) city.ordersDirty.add(e);
  e.service = o.service; e.status = o.status; e.lon = lon; e.lat = lat; e.dlon = dlon; e.dlat = dlat; e.createdS = o.createdS;
  e.ts = o.tsMs; e.lastSeen = now;
}

function handlePacket(buf: Buffer) {
  let env: EnvelopeObj;
  try { env = decodeEnvelope(buf); } catch { badPackets++; return; }
  if (env.schemaVersion !== SCHEMA_VERSION) { rejectedVersion++; return; }
  const now = Date.now();
  let s = sources.get(env.sourceId);
  if (!s) {
    s = { packets: 0, bytes: 0, positions: 0, lastSeq: env.seq - 1, lost: 0, outOfOrder: 0, latencyMs: 0, heartbeatOnline: 0, lastSeen: 0, pps: 0, posPerSec: 0, _p: 0, _pos: 0 };
    sources.set(env.sourceId, s);
  }
  s.packets++; s._p++; s.bytes += buf.length; s.lastSeen = now;
  if (env.seq > s.lastSeq) { s.lost += env.seq - s.lastSeq - 1; s.lastSeq = env.seq; }
  else { s.outOfOrder++; if (s.lost > 0) s.lost--; } // 迟到的包不算丢失
  s.latencyMs = s.latencyMs * 0.95 + Math.max(0, now - env.sentAtMs) * 0.05;

  const city = cityState(env.cityId || 'default');
  if (env.positions) {
    for (const p of env.positions.items) applyPosition(city, env.sourceId, env.coordSystem, p, now);
    s.positions += env.positions.items.length; s._pos += env.positions.items.length;
  } else if (env.stations) {
    for (const st of env.stations.items) {
      const old = city.stations.get(st.stationId);
      if (old && st.tsMs <= old.ts) continue;
      city.stations.set(st.stationId, { stationId: st.stationId, ts: st.tsMs, total: st.totalPorts, available: st.availablePorts, queue: st.queueLength, powerKw: st.powerKw });
      city.stationsDirty = true;
    }
  } else if (env.heartbeat) {
    s.heartbeatOnline = env.heartbeat.onlineEntities;
  } else if (env.orders) {
    for (const o of env.orders.items) applyOrder(city, env.sourceId, env.coordSystem, o, now);
  } else if (env.kpi) {
    const old = city.kpi.get(env.kpi.service);
    if (!old || env.kpi.tsMs > old.tsMs) { city.kpi.set(env.kpi.service, env.kpi); city.kpiDirty.add(env.kpi.service); }
  }
}

// ---------------- UDP ----------------
const udp = dgram.createSocket('udp4');
udp.on('message', handlePacket);
udp.on('error', (err) => { console.error('[gateway] UDP 错误', err); });
udp.bind(UDP_PORT, () => {
  for (const size of [8 << 20, 4 << 20, 2 << 20]) {
    try { udp.setRecvBufferSize(size); break; } catch { /* 系统上限更低时逐级降低 */ }
  }
  console.log(`[gateway] UDP 监听 0.0.0.0:${UDP_PORT}，接收缓冲 ${(udp.getRecvBufferSize() / 1048576).toFixed(1)} MB`);
});

// ---------------- 推送给前端的二进制帧 ----------------
// 帧格式见 docs/ws-protocol.md
const HEADER = 20, REC = 28;
function positionsFrame(city: CityState, idxs: Iterable<number>, removed: Iterable<number>): Buffer {
  const upd = [...idxs], rem = [...removed];
  const buf = Buffer.alloc(HEADER + upd.length * REC + rem.length * 4);
  buf.writeUInt8(1, 0);
  buf.writeDoubleLE(Date.now(), 4);
  buf.writeUInt32LE(upd.length, 12);
  buf.writeUInt32LE(rem.length, 16);
  let o = HEADER;
  for (const i of upd) {
    const e = city.byIdx[i];
    buf.writeUInt32LE(e.idx, o);
    buf.writeDoubleLE(e.lon, o + 4);
    buf.writeDoubleLE(e.lat, o + 12);
    buf.writeUInt16LE(Math.min(65535, Math.round(e.speed * 10)), o + 20);
    buf.writeUInt16LE(Math.round(e.heading * 10) % 3600, o + 22);
    buf.writeUInt8(e.type, o + 24);
    buf.writeUInt8(e.state, o + 25);
    buf.writeUInt8(Math.min(255, e.soc), o + 26);
    buf.writeUInt8(Math.min(255, e.orders), o + 27);
    o += REC;
  }
  for (const i of rem) { buf.writeUInt32LE(i, o); o += 4; }
  return buf;
}
const dictMsg = (ents: Entity[]) => JSON.stringify({ t: 'dict', items: ents.map((e) => [e.idx, e.id, e.source, e.type]) });
// 订单和指标的 JSON 消息，格式见 docs/ws-protocol.md
const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
const ordersMsg = (upsert: Iterable<OrderLive>, remove: number[], full = false) => JSON.stringify({
  t: 'orders', full, remove,
  upsert: [...upsert].map((o) => [o.oid, o.service, o.status, r6(o.lon), r6(o.lat), r6(o.dlon), r6(o.dlat), o.createdS, o.id]),
});
const kpiMsg = (k: KpiObj) => JSON.stringify({ t: 'kpi', service: k.service, policy: k.policy, simTime: k.simTimeS, speed: k.speed, ts: k.tsMs, items: k.items.map((i) => [i.key, i.value, i.label, i.unit, i.digits]) });
const stationsMsg = (city: CityState) => JSON.stringify({ t: 'stations', items: [...city.stations.values()].map((s) => [s.stationId, s.total, s.available, s.queue, s.powerKw]) });

function send(ws: WebSocket, data: string | Buffer) { if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 16 << 20) ws.send(data); }

setInterval(() => {
  const now = Date.now();
  for (const city of cities.values()) {
    for (const e of city.byIdx) {
      if (e.online && now - e.lastSeen > OFFLINE_MS) { e.online = false; city.removed.add(e.idx); city.dirty.delete(e.idx); }
    }
    if (city.clients.size) {
      if (city.newDict.length) { const m = dictMsg(city.newDict); city.clients.forEach((c) => send(c, m)); }
      if (city.dirty.size || city.removed.size) { const f = positionsFrame(city, city.dirty, city.removed); city.clients.forEach((c) => send(c, f)); }
    }
    city.newDict = []; city.dirty.clear(); city.removed.clear();
    // 订单：过期的按已结束处理；有变化才推
    for (const o of city.orders.values()) {
      if (now - o.lastSeen > ORDER_TTL_MS) { city.orders.delete(o.key); city.ordersDirty.delete(o); city.ordersRemoved.push(o.oid); expiredOrders++; }
    }
    if (city.ordersDirty.size || city.ordersRemoved.length) {
      if (city.clients.size) { const m = ordersMsg(city.ordersDirty, city.ordersRemoved); city.clients.forEach((c) => send(c, m)); }
      city.ordersDirty.clear(); city.ordersRemoved = [];
    }
    for (const svc of city.kpiDirty) { const m = kpiMsg(city.kpi.get(svc)!); city.clients.forEach((c) => send(c, m)); }
    city.kpiDirty.clear();
  }
}, PUSH_MS);

setInterval(() => {
  for (const city of cities.values()) {
    if (city.stationsDirty && city.clients.size) { const m = stationsMsg(city); city.clients.forEach((c) => send(c, m)); }
    city.stationsDirty = false;
  }
}, 2000);

function statsJson() {
  const out: Record<string, unknown> = {};
  for (const [id, s] of sources) {
    const expected = s.packets + s.lost;
    out[id] = { packets: s.packets, pps: s.pps, posPerSec: s.posPerSec, lossPct: expected ? +(100 * s.lost / expected).toFixed(2) : 0, outOfOrder: s.outOfOrder, latencyMs: Math.round(s.latencyMs), heartbeatOnline: s.heartbeatOnline, ageMs: Date.now() - s.lastSeen };
  }
  const cityOnline: Record<string, number> = {};
  for (const c of cities.values()) cityOnline[c.cityId] = c.byIdx.filter((e) => e.online).length;
  const cityOrders: Record<string, number> = {};
  for (const c of cities.values()) if (c.orders.size) cityOrders[c.cityId] = c.orders.size;
  return { t: 'stats', sources: out, badPackets, rejectedVersion, staleRecords, cityOnline, cityOrders, expiredOrders };
}
setInterval(() => {
  for (const s of sources.values()) { s.pps = s._p; s.posPerSec = s._pos; s._p = 0; s._pos = 0; }
  const m = JSON.stringify(statsJson());
  for (const city of cities.values()) city.clients.forEach((c) => send(c, m));
}, 1000);
setInterval(() => {
  const st = statsJson();
  const parts = Object.entries(st.sources as Record<string, any>).map(([k, v]) => `${k}: ${v.pps} 包/秒, 丢包 ${v.lossPct}%, 延迟 ${v.latencyMs}ms`);
  console.log(`[gateway] 在线 ${JSON.stringify(st.cityOnline)} | ${parts.join(' | ') || '暂无数据源'}`);
}, 10000);

// ---------------- HTTP + WebSocket ----------------
function json(res: http.ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' });
  res.end(JSON.stringify(body));
}
// ---------------- 本地底图（PMTiles 矢量瓦片 + DEM 高程瓦片）----------------
// 浏览器端的 pmtiles 库用 HTTP Range 从单个大文件里按字节区间取瓦片，所以这里必须
// 正确实现 Range（返回 206 + Content-Range）。忽略 Range 的服务器会对每个瓦片请求
// 返回整个文件，planet.pmtiles 有一百多 GB。
// 只放行两种路径：<名字>.pmtiles 和 dem/{z}/{x}/{y}.png。文件可以是指向项目外的符号链接。
const TILE_PATH = /^(?:[\w.-]+\.pmtiles|dem\/\d+\/\d+\/\d+\.png)$/;

// PMTiles v3 文件头固定 127 字节：第 100、101 字节是最小、最大缩放级，
// 第 102 字节起是 4 个 int32（1e-7 度）的范围：西、南、东、北。
function listTiles() {
  const pmtiles: { name: string; bytes: number; minZoom: number; maxZoom: number; bounds: number[] }[] = [];
  let names: string[] = [];
  try { names = fs.readdirSync(TILES_DIR); } catch { /* 目录不存在：没有本地底图 */ }
  for (const name of names) {
    if (!name.endsWith('.pmtiles') || !TILE_PATH.test(name)) continue;
    try {
      const file = path.join(TILES_DIR, name);
      const head = Buffer.alloc(127);
      const fd = fs.openSync(file, 'r');
      try { if (fs.readSync(fd, head, 0, 127, 0) < 127) continue; } finally { fs.closeSync(fd); }
      if (head.toString('latin1', 0, 7) !== 'PMTiles' || head[7] !== 3) continue;
      pmtiles.push({
        name, bytes: fs.statSync(file).size, minZoom: head[100], maxZoom: head[101],
        bounds: [102, 106, 110, 114].map((o) => head.readInt32LE(o) / 1e7),
      });
    } catch { /* 断开的符号链接或无权限：跳过 */ }
  }
  return { pmtiles, dem: fs.existsSync(path.join(TILES_DIR, 'dem/0/0/0.png')) };
}

function serveTile(req: http.IncomingMessage, res: http.ServerResponse, rel: string) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' });
  if (!TILE_PATH.test(rel)) return json(res, 404, { error: 'not found' });
  const file = path.join(TILES_DIR, rel);
  let size: number;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return json(res, 404, { error: 'not found' });
    size = st.size;
  } catch { return json(res, 404, { error: 'not found' }); }

  const head: Record<string, string | number> = {
    'content-type': rel.endsWith('.png') ? 'image/png' : 'application/octet-stream',
    'accept-ranges': 'bytes',
    'access-control-allow-origin': '*',
    'access-control-expose-headers': 'content-range, accept-ranges',
  };
  if (rel.endsWith('.png')) head['cache-control'] = 'public, max-age=86400';

  let start = 0, end = size - 1, code = 200;
  const range = req.headers.range;
  if (range) {
    // 支持 bytes=a-b、bytes=a-、bytes=-n 三种写法；不支持一次请求多个区间
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!m || (m[1] === '' && m[2] === '')) return json(res, 400, { error: 'malformed range' });
    if (m[1] === '') { start = Math.max(0, size - Number(m[2])); } else {
      start = Number(m[1]);
      if (m[2] !== '') end = Math.min(end, Number(m[2]));
    }
    if (start > end || start >= size) {
      res.writeHead(416, { ...head, 'content-range': `bytes */${size}` });
      return res.end();
    }
    head['content-range'] = `bytes ${start}-${end}/${size}`;
    code = 206;
  }
  head['content-length'] = end - start + 1;
  res.writeHead(code, head);
  if (req.method === 'HEAD' || size === 0) return res.end();
  const stream = fs.createReadStream(file, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const parts = url.pathname.split('/').filter(Boolean); // api, cities, :id, stations
  try {
    if (parts[0] === 'tiles') return serveTile(req, res, parts.slice(1).join('/'));
    if (parts[0] !== 'api') return json(res, 404, { error: 'not found' });
    if (parts[1] === 'tiles') return json(res, 200, listTiles());
    if (parts[1] === 'cities' && parts.length === 2) return json(res, 200, listCities().map(({ city_id, name, center, zoom }) => ({ city_id, name, center, zoom })));
    if (parts[1] === 'cities' && parts.length >= 3) {
      if (!/^[a-z0-9_-]+$/i.test(parts[2])) return json(res, 400, { error: 'bad city id' });
      const city = loadCity(parts[2]);
      if (parts.length === 3) return json(res, 200, city);
      if (parts[3] === 'stations') return json(res, 200, loadStations(city));
      // ?set=dispatch：派单演示用的门店（外卖需求模型的门店），没有这份文件时退回普通门店
      if (parts[3] === 'stores') return json(res, 200, url.searchParams.get('set') === 'dispatch' ? loadDispatchStores(city) ?? loadStores(city) : loadStores(city));
      if (parts[3] === 'kpi') return json(res, 200, Object.fromEntries(cities.get(parts[2])?.kpi ?? []));
    }
    if (parts[1] === 'entity') {
      const c = cities.get(url.searchParams.get('city') ?? '');
      const e = c?.byIdx[Number(url.searchParams.get('idx'))];
      return e ? json(res, 200, e) : json(res, 404, { error: 'not found' });
    }
    if (parts[1] === 'stats') return json(res, 200, statsJson());
    json(res, 404, { error: 'not found' });
  } catch (err) {
    json(res, 500, { error: String(err) });
  }
});

const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (ws, req) => {
  const cityId = new URL(req.url ?? '/', 'http://x').searchParams.get('city') ?? 'beijing';
  const city = cityState(cityId);
  city.clients.add(ws);
  send(ws, JSON.stringify({ t: 'hello', city: cityId, pushMs: PUSH_MS }));
  const online = city.byIdx.filter((e) => e.online);
  send(ws, dictMsg(city.byIdx));
  send(ws, positionsFrame(city, online.map((e) => e.idx), []));
  if (city.stations.size) send(ws, stationsMsg(city));
  if (city.orders.size) send(ws, ordersMsg(city.orders.values(), [], true));
  for (const k of city.kpi.values()) send(ws, kpiMsg(k));
  ws.on('close', () => city.clients.delete(ws));
});

server.listen(HTTP_PORT, () => console.log(`[gateway] HTTP/WebSocket 监听 http://localhost:${HTTP_PORT}  (WebSocket: /ws?city=<城市>)`));
