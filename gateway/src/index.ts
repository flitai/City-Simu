// 数据接入网关：UDP(Protobuf) -> 校验/去重/坐标转换 -> 内存状态 -> WebSocket 推送前端
// 环境变量：UDP_PORT(默认 9000)  HTTP_PORT(默认 8080)  PUSH_MS(默认 500)  OFFLINE_MS(默认 30000)
import dgram from 'node:dgram';
import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { decodeEnvelope, SCHEMA_VERSION, CoordSystem, EntityState, type EnvelopeObj, type PositionObj } from '../../shared/proto.ts';
import { gcj02ToWgs84, bd09ToWgs84 } from '../../shared/geo.ts';
import { listCities, loadCity, loadStations, loadStores } from '../../shared/config.ts';

const UDP_PORT = Number(process.env.UDP_PORT ?? 9000);
const HTTP_PORT = Number(process.env.HTTP_PORT ?? 8080);
const PUSH_MS = Number(process.env.PUSH_MS ?? 500);
const OFFLINE_MS = Number(process.env.OFFLINE_MS ?? 30000);

// ---------------- 状态 ----------------
interface Entity {
  idx: number; key: string; id: string; source: string; type: number; state: number;
  lon: number; lat: number; speed: number; heading: number; ts: number; lastSeen: number; online: boolean;
  soc: number; rangeKm: number; stationId: string; orders: number; zoneId: string; vehicleKind: number;
}
interface StationLive { stationId: string; ts: number; total: number; available: number; queue: number; powerKw: number }

class CityState {
  entities = new Map<string, Entity>();
  byIdx: Entity[] = [];
  dirty = new Set<number>();
  removed = new Set<number>();
  newDict: Entity[] = [];
  stations = new Map<string, StationLive>();
  stationsDirty = false;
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
let badPackets = 0, rejectedVersion = 0, staleRecords = 0;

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
  return { t: 'stats', sources: out, badPackets, rejectedVersion, staleRecords, cityOnline };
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
const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const parts = url.pathname.split('/').filter(Boolean); // api, cities, :id, stations
  try {
    if (parts[0] !== 'api') return json(res, 404, { error: 'not found' });
    if (parts[1] === 'cities' && parts.length === 2) return json(res, 200, listCities().map(({ city_id, name, center, zoom }) => ({ city_id, name, center, zoom })));
    if (parts[1] === 'cities' && parts.length >= 3) {
      if (!/^[a-z0-9_-]+$/i.test(parts[2])) return json(res, 400, { error: 'bad city id' });
      const city = loadCity(parts[2]);
      if (parts.length === 3) return json(res, 200, city);
      if (parts[3] === 'stations') return json(res, 200, loadStations(city));
      if (parts[3] === 'stores') return json(res, 200, loadStores(city));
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
  ws.on('close', () => city.clients.delete(ws));
});

server.listen(HTTP_PORT, () => console.log(`[gateway] HTTP/WebSocket 监听 http://localhost:${HTTP_PORT}  (WebSocket: /ws?city=<城市>)`));
