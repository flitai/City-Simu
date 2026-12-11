import * as maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { MapboxOverlay } from '@deck.gl/mapbox';
import { ScatterplotLayer, PathLayer } from '@deck.gl/layers';
import { HexagonLayer } from '@deck.gl/aggregation-layers';
import type { PickingInfo, Layer } from '@deck.gl/core';
import './style.css';

// ---------------- 常量 ----------------
const EV = 1, RIDER = 2;
type RGB = [number, number, number];
const STATES: Record<number, { label: string; color: RGB; type: number }> = {
  2: { label: '空闲', color: [120, 144, 156], type: 0 },
  10: { label: '行驶中', color: [30, 136, 229], type: EV },
  11: { label: '寻找充电桩', color: [251, 140, 0], type: EV },
  12: { label: '排队等桩', color: [229, 57, 53], type: EV },
  13: { label: '充电中', color: [67, 160, 71], type: EV },
  20: { label: '前往取货', color: [142, 36, 170], type: RIDER },
  21: { label: '到店等待', color: [255, 179, 0], type: RIDER },
  22: { label: '配送中', color: [216, 27, 96], type: RIDER },
};
const EV_STATES = [2, 10, 11, 12, 13], RIDER_STATES = [2, 20, 21, 22];
const TYPE_NAME: Record<number, string> = { [EV]: '电动车', [RIDER]: '骑手' };
const stateColor = (s: number): RGB => STATES[s]?.color ?? [80, 80, 80];

interface Ent {
  idx: number; id: string; src: string; type: number; state: number; soc: number; orders: number;
  speed: number; heading: number; online: boolean;
  fx: number; fy: number; tx: number; ty: number; t0: number; dur: number; lastRecv: number;
  x: number; y: number; trail: [number, number][];
}
interface Station { id: string; name: string; lon: number; lat: number; ports: number; max_power_kw: number; operator?: string; live?: { available: number; queue: number; powerKw: number } }
interface Store { id: string; name: string; lon: number; lat: number; category: string; zone_id?: string }

// ---------------- 状态 ----------------
const params = new URLSearchParams(location.search);
let cityId = params.get('city') ?? '';
const ents: (Ent | undefined)[] = [];
let stations: Station[] = [];
const stationById = new Map<string, Station>();
let stores: Store[] = [];
const hiddenStates = { [EV]: new Set<number>(), [RIDER]: new Set<number>() } as Record<number, Set<number>>;
const layerOn = { ev: true, rider: true, stations: true, stores: true, trails: false, hex: false };
let dataVersion = 0;
let lastStats: any = null;

// ---------------- 地图 ----------------
// 网关可能比前端晚启动，取不到配置时每 2 秒重试
async function getJson<T>(url: string): Promise<T> {
  for (;;) {
    try {
      const r = await fetch(url);
      if (r.ok) return (await r.json()) as T;
    } catch { /* 重试 */ }
    document.getElementById('footer')!.textContent = '正在等待数据网关启动（http://localhost:8080）…';
    await new Promise((res) => setTimeout(res, 2000));
  }
}
const cityList = await getJson<{ city_id: string; name: string }[]>('/api/cities');
document.getElementById('footer')!.textContent = '';
if (!cityId || !cityList.some((c) => c.city_id === cityId)) cityId = cityList[0]?.city_id ?? 'beijing';
const city = await getJson<any>(`/api/cities/${cityId}`);
stations = await getJson<Station[]>(`/api/cities/${cityId}/stations`);
stations.forEach((s) => stationById.set(s.id, s));
stores = await getJson<Store[]>(`/api/cities/${cityId}/stores`);

const citySel = document.getElementById('city') as HTMLSelectElement;
citySel.innerHTML = cityList.map((c) => `<option value="${c.city_id}" ${c.city_id === cityId ? 'selected' : ''}>${c.name}</option>`).join('');
citySel.onchange = () => { location.search = `?city=${citySel.value}`; };

const blankStyle = { version: 8 as const, sources: {}, layers: [{ id: 'bg', type: 'background' as const, paint: { 'background-color': city.basemap.fallback_background ?? '#eef0f3' } }] };
const map = new maplibregl.Map({
  container: 'map', style: city.basemap.style, center: city.center, zoom: city.zoom, pitch: city.pitch ?? 0,
  maxBounds: [[city.bounds[0] - 0.5, city.bounds[1] - 0.5], [city.bounds[2] + 0.5, city.bounds[3] + 0.5]],
});
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-right');
// 在线底图加载失败（离线或网络受限）时，退回纯色背景，动态数据照常显示
let styleOk = false;
map.once('styledata', () => { styleOk = true; });
const footer = document.getElementById('footer')!;
setTimeout(() => {
  if (!styleOk) { map.setStyle(blankStyle); footer.textContent = '在线底图加载失败，已切换为纯色背景。'; }
}, 8000);

const overlay = new MapboxOverlay({ interleaved: false, layers: [], getTooltip });
map.addControl(overlay as unknown as maplibregl.IControl);

// ---------------- WebSocket ----------------
const connEl = document.getElementById('conn')!;
function connect() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?city=${cityId}`);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => { connEl.textContent = '实时连接'; connEl.className = 'conn on'; };
  ws.onclose = () => { connEl.textContent = '已断开，重连中'; connEl.className = 'conn off'; setTimeout(connect, 2000); };
  ws.onmessage = (ev) => {
    if (typeof ev.data === 'string') onJson(JSON.parse(ev.data));
    else onFrame(new DataView(ev.data as ArrayBuffer));
  };
}
connect();

function onJson(m: any) {
  if (m.t === 'dict') {
    for (const [idx, id, src, type] of m.items) {
      const e = ents[idx];
      if (e) { e.id = id; e.src = src; e.type = type; continue; }
      ents[idx] = { idx, id, src, type, state: 0, soc: 0, orders: 0, speed: 0, heading: 0, online: false, fx: 0, fy: 0, tx: 0, ty: 0, t0: 0, dur: 1, lastRecv: 0, x: 0, y: 0, trail: [] };
    }
  } else if (m.t === 'stations') {
    for (const [id, total, available, queue, powerKw] of m.items) {
      const s = stationById.get(id);
      if (s) { s.ports = total; s.live = { available, queue, powerKw }; }
    }
    stations = [...stations];
  } else if (m.t === 'stats') {
    lastStats = m;
  }
}

function onFrame(v: DataView) {
  if (v.getUint8(0) !== 1) return;
  const nUpd = v.getUint32(12, true), nRem = v.getUint32(16, true);
  const now = performance.now();
  let o = 20;
  for (let i = 0; i < nUpd; i++, o += 28) {
    const idx = v.getUint32(o, true);
    const e = ents[idx];
    if (!e) continue;
    const lon = v.getFloat64(o + 4, true), lat = v.getFloat64(o + 12, true);
    if (!e.online || e.lastRecv === 0) {
      e.fx = e.tx = e.x = lon; e.fy = e.ty = e.y = lat; e.dur = 1; e.trail = [];
    } else {
      e.fx = e.x; e.fy = e.y; e.tx = lon; e.ty = lat;
      e.dur = Math.min(2500, Math.max(300, now - e.lastRecv));
    }
    e.t0 = now; e.lastRecv = now; e.online = true;
    e.speed = v.getUint16(o + 20, true) / 10;
    e.heading = v.getUint16(o + 22, true) / 10;
    e.type = v.getUint8(o + 24);
    e.state = v.getUint8(o + 25);
    e.soc = v.getUint8(o + 26);
    e.orders = v.getUint8(o + 27);
    e.trail.push([lon, lat]);
    if (e.trail.length > 12) e.trail.shift();
  }
  for (let i = 0; i < nRem; i++, o += 4) {
    const e = ents[v.getUint32(o, true)];
    if (e) { e.online = false; e.lastRecv = 0; }
  }
  dataVersion++;
}

// ---------------- 渲染 ----------------
let evVis: Ent[] = [], rdVis: Ent[] = [];
let hexData: Ent[] = [];
let hexVersion = 0;
let frame = 0;

function render() {
  const now = performance.now();
  evVis = []; rdVis = [];
  for (const e of ents) {
    if (!e || !e.online) continue;
    const t = Math.min(1, (now - e.t0) / e.dur);
    e.x = e.fx + (e.tx - e.fx) * t;
    e.y = e.fy + (e.ty - e.fy) * t;
    if (e.type === EV) { if (layerOn.ev && !hiddenStates[EV].has(e.state)) evVis.push(e); }
    else if (e.type === RIDER) { if (layerOn.rider && !hiddenStates[RIDER].has(e.state)) rdVis.push(e); }
  }
  frame++;
  const layers: Layer[] = [];
  if (layerOn.stores) layers.push(new ScatterplotLayer<Store>({
    id: 'stores', data: stores, getPosition: (d) => [d.lon, d.lat], getFillColor: [121, 85, 72, 150],
    radiusUnits: 'meters', getRadius: 35, radiusMinPixels: 1.5, pickable: true,
  }));
  if (layerOn.hex) {
    if (frame % 60 === 1 || hexData.length === 0) { hexData = [...evVis, ...rdVis].map((e) => ({ ...e })); hexVersion++; }
    layers.push(new HexagonLayer<Ent>({
      id: 'hex', data: hexData, getPosition: (d) => [d.x, d.y], radius: 500, extruded: true, elevationScale: 1, elevationRange: [0, 2500],
      opacity: 0.55, coverage: 0.9, upperPercentile: 99, updateTriggers: { getPosition: hexVersion }, pickable: true,
    }));
  }
  if (layerOn.trails) layers.push(new PathLayer<Ent>({
    id: 'trails', data: [...evVis, ...rdVis].filter((e) => e.trail.length > 1), getPath: (d) => d.trail,
    getColor: (d) => [...stateColor(d.state), 110] as [number, number, number, number], widthUnits: 'pixels', getWidth: 1.5,
    updateTriggers: { getPath: dataVersion, getColor: dataVersion },
  }));
  layers.push(new ScatterplotLayer<Ent>({
    id: 'riders', data: rdVis, getPosition: (d) => [d.x, d.y], getFillColor: (d) => stateColor(d.state),
    radiusUnits: 'meters', getRadius: 22, radiusMinPixels: 1.6, radiusMaxPixels: 6, pickable: true,
    updateTriggers: { getPosition: frame, getFillColor: dataVersion },
  }));
  layers.push(new ScatterplotLayer<Ent>({
    id: 'evs', data: evVis, getPosition: (d) => [d.x, d.y], getFillColor: (d) => stateColor(d.state),
    stroked: true, getLineColor: [255, 255, 255], lineWidthMinPixels: 0.5,
    radiusUnits: 'meters', getRadius: 32, radiusMinPixels: 2.2, radiusMaxPixels: 8, pickable: true,
    updateTriggers: { getPosition: frame, getFillColor: dataVersion },
  }));
  if (layerOn.stations) layers.push(new ScatterplotLayer<Station>({
    id: 'stations', data: stations, getPosition: (d) => [d.lon, d.lat],
    getFillColor: (d) => {
      if (!d.live) return [158, 158, 158];
      if (d.live.queue > 0 || d.live.available === 0) return [211, 47, 47];
      return d.live.available / d.ports > 0.5 ? [46, 125, 50] : [249, 168, 37];
    },
    stroked: true, getLineColor: [255, 255, 255], lineWidthMinPixels: 1.5,
    radiusUnits: 'meters', getRadius: (d) => 60 + d.ports * 5, radiusMinPixels: 4, pickable: true,
    updateTriggers: { getFillColor: stations },
  }));
  overlay.setProps({ layers });
}

// 约 30 帧/秒
let lastRender = 0;
function loop(ts: number) {
  if (ts - lastRender > 33) { render(); lastRender = ts; }
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);

function getTooltip(info: PickingInfo): { html: string } | null {
  const o = info.object as any;
  if (!o) return null;
  const lid = info.layer?.id;
  if (lid === 'evs' || lid === 'riders') {
    const e = o as Ent;
    const extra = e.type === EV ? `电量：${e.soc}%` : `手上订单：${e.orders}`;
    return { html: `<b>${TYPE_NAME[e.type]} ${e.id}</b><br/>状态：${STATES[e.state]?.label ?? e.state}<br/>速度：${(e.speed * 3.6).toFixed(1)} km/h<br/>${extra}<br/><span style="opacity:.7">来源：${e.src}</span>` };
  }
  if (lid === 'stations') {
    const s = o as Station;
    const live = s.live ? `空闲桩：${s.live.available} / ${s.ports}<br/>排队：${s.live.queue}<br/>当前功率：${s.live.powerKw} kW` : `桩数：${s.ports}（暂无实时状态）`;
    return { html: `<b>${s.name}</b><br/>${live}<br/>单桩最大功率：${s.max_power_kw} kW<br/><span style="opacity:.7">${s.operator ?? ''}</span>` };
  }
  if (lid === 'stores') { const s = o as Store; return { html: `<b>${s.name}</b><br/>类别：${s.category}<br/>商圈：${s.zone_id ?? '-'}` }; }
  if (lid === 'hex') return { html: `该区域约 ${o.count ?? o.points?.length ?? 0} 个实体` };
  return null;
}

// ---------------- 面板 ----------------
const layersEl = document.getElementById('layers')!;
const layerLabels: [keyof typeof layerOn, string][] = [
  ['ev', '电动车'], ['rider', '骑手'], ['stations', '充电站'], ['stores', '门店'], ['trails', '短轨迹'], ['hex', '2.5D 密度柱'],
];
layersEl.innerHTML = layerLabels.map(([k, l]) => `<label><input type="checkbox" data-k="${k}" ${layerOn[k] ? 'checked' : ''}/> ${l}</label>`).join('');
layersEl.querySelectorAll('input').forEach((el) => el.addEventListener('change', () => {
  layerOn[(el as HTMLInputElement).dataset.k as keyof typeof layerOn] = (el as HTMLInputElement).checked;
}));

const countsEl = document.getElementById('counts')!;
function stateRows(type: number, states: number[], counts: Map<number, number>) {
  return states.map((s) => `<div class="state ${hiddenStates[type].has(s) ? 'hidden' : ''}" data-type="${type}" data-s="${s}">
    <span class="dot" style="background:rgb(${stateColor(s).join(',')})"></span>${STATES[s].label}<span class="n">${(counts.get(s) ?? 0).toLocaleString()}</span></div>`).join('');
}
countsEl.addEventListener('click', (ev) => {
  const el = (ev.target as HTMLElement).closest('.state') as HTMLElement | null;
  if (!el) return;
  const set = hiddenStates[Number(el.dataset.type)], s = Number(el.dataset.s);
  if (set.has(s)) set.delete(s); else set.add(s);
  updatePanel();
});
const sourcesEl = document.getElementById('sources')!;
function updatePanel() {
  const c = { [EV]: new Map<number, number>(), [RIDER]: new Map<number, number>() } as Record<number, Map<number, number>>;
  const tot = { [EV]: 0, [RIDER]: 0 } as Record<number, number>;
  for (const e of ents) {
    if (!e || !e.online || !c[e.type]) continue;
    c[e.type].set(e.state, (c[e.type].get(e.state) ?? 0) + 1); tot[e.type]++;
  }
  const busy = stations.filter((s) => s.live && (s.live.available === 0 || s.live.queue > 0)).length;
  countsEl.innerHTML = `
    <div class="group-title"><span>电动车</span><span>${tot[EV].toLocaleString()}</span></div>${stateRows(EV, EV_STATES, c[EV])}
    <div class="group-title"><span>骑手</span><span>${tot[RIDER].toLocaleString()}</span></div>${stateRows(RIDER, RIDER_STATES, c[RIDER])}
    <div class="group-title"><span>充电站</span><span>${stations.length}</span></div>
    <div class="small">满载或排队：${busy} 个 · 门店 ${stores.length.toLocaleString()} 个</div>
    <div class="small" style="margin-top:4px">点击状态可隐藏或显示该类实体</div>`;
  if (lastStats) {
    const rows = Object.entries(lastStats.sources as Record<string, any>).map(([k, s]) =>
      `<tr><td>${k}</td><td>${s.pps}</td><td>${s.lossPct}%</td><td>${s.latencyMs}</td></tr>`).join('');
    sourcesEl.innerHTML = `<table><tr><td></td><td>包/秒</td><td>丢包</td><td>延迟ms</td></tr>${rows}</table>
      <div style="margin-top:4px">乱序或过期记录：${lastStats.staleRecords.toLocaleString()} · 坏包：${lastStats.badPackets}</div>`;
  }
}
setInterval(updatePanel, 1000);
