import * as maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { MapboxOverlay } from '@deck.gl/mapbox';
import { ScatterplotLayer, PathLayer } from '@deck.gl/layers';
import { HexagonLayer } from '@deck.gl/aggregation-layers';
import type { PickingInfo, Layer } from '@deck.gl/core';
import { setupBasemap, blankStyle, CJK_FONT, PM, type TileListing } from './basemap.ts';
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
// 充电站按空闲桩比例分四档，地图着色和侧栏图例共用
const STATION_STATUS: { label: string; color: RGB }[] = [
  { label: '空闲充足', color: [46, 125, 50] },
  { label: '紧张', color: [249, 168, 37] },
  { label: '满载或排队', color: [211, 47, 47] },
  { label: '暂无实时状态', color: [158, 158, 158] },
];
function stationStatus(d: Station): number {
  if (!d.live) return 3;
  if (d.live.queue > 0 || d.live.available === 0) return 2;
  return d.live.available / d.ports > 0.5 ? 0 : 1;
}
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const rgb = (c: RGB) => `rgb(${c.join(',')})`;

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
const bootEl = $('boot');
async function getJson<T>(url: string): Promise<T> {
  for (;;) {
    try {
      const r = await fetch(url);
      if (r.ok) return (await r.json()) as T;
    } catch { /* 重试 */ }
    bootEl.textContent = '正在等待数据网关启动（http://localhost:8080）…';
    await new Promise((res) => setTimeout(res, 2000));
  }
}
const cityList = await getJson<{ city_id: string; name: string }[]>('/api/cities');
if (!cityId || !cityList.some((c) => c.city_id === cityId)) cityId = cityList[0]?.city_id ?? 'beijing';
const city = await getJson<any>(`/api/cities/${cityId}`);
stations = await getJson<Station[]>(`/api/cities/${cityId}/stations`);
stations.forEach((s) => stationById.set(s.id, s));
stores = await getJson<Store[]>(`/api/cities/${cityId}/stores`);
const tiles = await getJson<TileListing>('/api/tiles');
bootEl.classList.add('done');

const citySel = $<HTMLSelectElement>('city');
citySel.innerHTML = cityList.map((c) => `<option value="${esc(c.city_id)}" ${c.city_id === cityId ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
citySel.onchange = () => { location.search = `?city=${citySel.value}`; };

const map = new maplibregl.Map({
  container: 'map', style: blankStyle(PM.paper), center: city.center, zoom: city.zoom, pitch: city.pitch ?? 0, maxZoom: 18,
  maxBounds: [[city.bounds[0] - 0.5, city.bounds[1] - 0.5], [city.bounds[2] + 0.5, city.bounds[3] + 0.5]],
  attributionControl: false,   // 底图出处写在侧栏「底图」一组里，不压在地图上
  localIdeographFontFamily: CJK_FONT,
});
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
map.addControl(new maplibregl.ScaleControl({ maxWidth: 90, unit: 'metric' }), 'bottom-left');
setupBasemap(map, {
  tiles, center: city.center, onlineStyle: city.basemap?.style, fallbackBackground: city.basemap?.fallback_background ?? '#eef1f5',
  ui: {
    mode: $<HTMLSelectElement>('base'), hill: $<HTMLInputElement>('hill'), hillNote: $('hillNote'),
    bldg: $<HTMLInputElement>('bldg'), bldgNote: $('bldgNote'), hint: $('baseHint'), attrib: $('baseAttrib'),
  },
});

const overlay = new MapboxOverlay({ interleaved: false, layers: [], getTooltip });
map.addControl(overlay as unknown as maplibregl.IControl);

// ---------------- WebSocket ----------------
const connEl = $('conn');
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
    radiusUnits: 'meters', getRadius: 35, radiusMinPixels: 1.5, radiusMaxPixels: 5, pickable: true,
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
    getFillColor: (d) => STATION_STATUS[stationStatus(d)].color,
    stroked: true, getLineColor: [255, 255, 255], lineWidthMinPixels: 1.5,
    radiusUnits: 'meters', getRadius: (d) => 60 + d.ports * 5, radiusMinPixels: 4, radiusMaxPixels: 13, pickable: true,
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

// 悬停提示：深色小气泡。实体编号、来源来自外部数据，写进 HTML 前先转义
const TIP_STYLE = {
  background: 'rgba(28,33,40,.92)', color: '#fff', padding: '5px 9px', borderRadius: '5px',
  fontSize: '12px', lineHeight: '1.5', boxShadow: '0 2px 12px rgba(16,24,40,.18)',
};
function getTooltip(info: PickingInfo): { html: string; style: Record<string, string> } | null {
  const html = tooltipHtml(info);
  return html ? { html, style: TIP_STYLE } : null;
}
function tooltipHtml(info: PickingInfo): string | null {
  const o = info.object as any;
  if (!o) return null;
  const lid = info.layer?.id;
  const dim = (t: unknown) => `<span style="opacity:.7">${esc(t)}</span>`;
  if (lid === 'evs' || lid === 'riders') {
    const e = o as Ent;
    const extra = e.type === EV ? `电量：${e.soc}%` : `手上订单：${e.orders}`;
    return `<b>${TYPE_NAME[e.type]} ${esc(e.id)}</b><br/>状态：${STATES[e.state]?.label ?? e.state}<br/>速度：${(e.speed * 3.6).toFixed(1)} km/h<br/>${extra}<br/>${dim(`来源：${e.src}`)}`;
  }
  if (lid === 'stations') {
    const s = o as Station;
    const live = s.live ? `空闲桩：${s.live.available} / ${s.ports}<br/>排队：${s.live.queue}<br/>当前功率：${s.live.powerKw} kW` : `桩数：${s.ports}（暂无实时状态）`;
    return `<b>${esc(s.name)}</b><br/>${live}<br/>单桩最大功率：${s.max_power_kw} kW<br/>${dim(s.operator ?? '')}`;
  }
  if (lid === 'stores') { const s = o as Store; return `<b>${esc(s.name)}</b><br/>类别：${esc(s.category)}<br/>商圈：${esc(s.zone_id ?? '-')}`; }
  if (lid === 'hex') return `该区域约 ${o.count ?? o.points?.length ?? 0} 个实体`;
  return null;
}

// ---------------- 侧栏 ----------------
// 每一行只建一次，之后每秒只改数字，勾选框不会因为刷新而重建
const fmt = (n: number) => n.toLocaleString();
function addRow(box: HTMLElement, name: string, opts: { color?: RGB; checked?: boolean; onChange?: (on: boolean) => void } = {}): HTMLElement {
  const lab = document.createElement(opts.onChange ? 'label' : 'div');
  lab.className = opts.onChange ? 'row' : 'row static';
  if (opts.onChange) {
    const cb = document.createElement('input');
    cb.type = 'checkbox'; cb.checked = opts.checked ?? true;
    cb.addEventListener('change', () => opts.onChange!(cb.checked));
    lab.append(cb);
  }
  if (opts.color) {
    const sw = document.createElement('span');
    sw.className = 'sw'; sw.style.background = rgb(opts.color);
    lab.append(sw);
  }
  const n = document.createElement('span'); n.className = 'n'; n.textContent = name;
  const c = document.createElement('span'); c.className = 'c';
  lab.append(n, c);
  box.append(lab);
  return c;
}

const layerLabels: [keyof typeof layerOn, string][] = [
  ['ev', '电动车'], ['rider', '骑手'], ['stations', '充电站'], ['stores', '门店'], ['trails', '短轨迹'], ['hex', '2.5D 密度柱'],
];
const layerCount = {} as Record<keyof typeof layerOn, HTMLElement>;
for (const [k, label] of layerLabels) layerCount[k] = addRow($('layers'), label, { checked: layerOn[k], onChange: (on) => { layerOn[k] = on; } });
layerCount.stations.textContent = fmt(stations.length);
layerCount.stores.textContent = fmt(stores.length);

const stateCount = { [EV]: new Map<number, HTMLElement>(), [RIDER]: new Map<number, HTMLElement>() } as Record<number, Map<number, HTMLElement>>;
for (const [type, states, boxId] of [[EV, EV_STATES, 'evStates'], [RIDER, RIDER_STATES, 'riderStates']] as [number, number[], string][]) {
  for (const s of states) {
    stateCount[type].set(s, addRow($(boxId), STATES[s].label, {
      color: STATES[s].color,
      onChange: (on) => { if (on) hiddenStates[type].delete(s); else hiddenStates[type].add(s); },
    }));
  }
}
const stationCount = STATION_STATUS.map((st) => addRow($('stationStates'), st.label, { color: st.color }));

const sourcesEl = $('sources'), onlineEl = $('online');
function updatePanel() {
  const c = { [EV]: new Map<number, number>(), [RIDER]: new Map<number, number>() } as Record<number, Map<number, number>>;
  const tot = { [EV]: 0, [RIDER]: 0 } as Record<number, number>;
  for (const e of ents) {
    if (!e || !e.online || !c[e.type]) continue;
    c[e.type].set(e.state, (c[e.type].get(e.state) ?? 0) + 1); tot[e.type]++;
  }
  layerCount.ev.textContent = fmt(tot[EV]);
  layerCount.rider.textContent = fmt(tot[RIDER]);
  for (const type of [EV, RIDER]) for (const [s, el] of stateCount[type]) el.textContent = fmt(c[type].get(s) ?? 0);
  const st = [0, 0, 0, 0];
  for (const d of stations) st[stationStatus(d)]++;
  stationCount.forEach((el, i) => { el.textContent = fmt(st[i]); });
  onlineEl.innerHTML = `在线实体 <b>${fmt(tot[EV] + tot[RIDER])}</b>`;

  if (lastStats) {
    const rows = Object.entries(lastStats.sources as Record<string, any>).map(([k, s]) =>
      `<tr><td class="src">${esc(k)}</td><td class="n">${s.pps}</td><td class="n">${s.lossPct}%</td><td class="n">${s.latencyMs} ms</td></tr>`).join('');
    sourcesEl.className = '';
    sourcesEl.innerHTML = `<table><tr><th>来源</th><th class="n">包/秒</th><th class="n">丢包</th><th class="n">延迟</th></tr>${rows}</table>
      <div class="hint">乱序或过期记录 ${fmt(lastStats.staleRecords)} · 坏包 ${fmt(lastStats.badPackets)}</div>`;
  }
}
updatePanel();
setInterval(updatePanel, 1000);
