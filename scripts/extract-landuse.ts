// 从本地 Protomaps 矢量瓦片提取用地、建筑和兴趣点，按 H3 分辨率 8 的单元汇总，
// 生成 config/cities/<city>/landuse.json，供需求模型使用。不需要联网。
// 用法：npm run extract:landuse -- beijing
//
// 面积的算法：矢量瓦片里的多边形按瓦片切开，边界外还带缓冲区，直接累加多边形面积会重复计算。
// 这里改用采样：每个瓦片内布 64×64 个采样点（z15 时间距约 15 米），逐点判断落在哪些多边形里，
// 每个采样点代表一小块固定面积，记到该点所在的 H3 单元上。重叠的用地类别各记一次。
import fs from 'node:fs';
import path from 'node:path';
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { CITIES_DIR, loadCity } from '../shared/config.ts';
import { cellOf, RES_DEMAND } from '../sim-core/zones.ts';
import { openCityTiles } from './lib/pmtiles-file.ts';

const cityId = process.argv[2] ?? 'beijing';
const city = loadCity(cityId);
const [west, south, east, north] = city.bounds;
const { pm, name: pmName, maxZoom } = await openCityTiles(city);
const z = Math.min(maxZoom, 15);
if (z < 14) throw new Error(`${pmName} 只到 z${maxZoom}，用地和兴趣点不够细，至少需要 z14`);
const N = 2 ** z;
const SAMPLES = 64;

const tileX = (lon: number) => Math.floor(((lon + 180) / 360) * N);
const tileY = (lat: number) => Math.floor(((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * N);
const lonOf = (gx: number) => (gx / N) * 360 - 180;
const latOf = (gy: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * gy) / N))) * 180) / Math.PI;
const x0 = tileX(west), x1 = tileX(east), y0 = tileY(north), y1 = tileY(south);
console.log(`从 ${pmName} 读取 ${city.name} 的 z${z} 瓦片：${(x1 - x0 + 1) * (y1 - y0 + 1)} 个 ...`);

// 留在明细清单里的兴趣点类别：外卖门店、出行枢纽、充电站。其余类别只计数
const STORE_KINDS = new Set(['restaurant', 'fast_food', 'cafe', 'bakery', 'convenience', 'supermarket', 'pharmacy', 'food_court', 'marketplace']);
const HUB_KINDS = new Set(['station', 'aerodrome', 'bus_station', 'ferry_terminal']);
const KEEP_KINDS = new Set([...STORE_KINDS, ...HUB_KINDS, 'charging_station']);

interface Cell { landuse: Record<string, number>; building_m2: number; pois: Record<string, number> }
const cells = new Map<string, Cell>();
const cell = (lon: number, lat: number): Cell => {
  const h = cellOf(lon, lat, RES_DEMAND);
  let c = cells.get(h);
  if (!c) { c = { landuse: {}, building_m2: 0, pois: {} }; cells.set(h, c); }
  return c;
};
const poiList: { kind: string; lon: number; lat: number; name: string }[] = [];
const landuseTotal: Record<string, number> = {}, poiTotal: Record<string, number> = {};
let buildingTotal = 0, buildingFeatures = 0, buildingWithHeight = 0, tilesRead = 0;

interface Poly { kind: string; minX: number; maxX: number; minY: number; maxY: number; rings: { x: number; y: number }[][] }
/** 奇偶规则：点落在奇数个环内即在多边形内，带洞和多部分多边形都适用 */
function inside(p: Poly, x: number, y: number): boolean {
  let odd = false;
  for (const ring of p.rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i], b = ring[j];
      if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) odd = !odd;
    }
  }
  return odd;
}
function polys(layer: VectorTile['layers'][string] | undefined, kindOf: (props: Record<string, unknown>) => string | null): Poly[] {
  const out: Poly[] = [];
  if (!layer) return out;
  for (let f = 0; f < layer.length; f++) {
    const feat = layer.feature(f);
    if (feat.type !== 3) continue;
    const kind = kindOf(feat.properties as Record<string, unknown>);
    if (kind === null) continue;
    const rings = feat.loadGeometry();
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const r of rings) for (const p of r) { if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x; if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y; }
    out.push({ kind, minX, maxX, minY, maxY, rings });
  }
  return out;
}

for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) {
  const res = await pm.getZxy(z, tx, ty);
  if (!res?.data) continue;
  tilesRead++;
  const vt = new VectorTile(new PbfReader(new Uint8Array(res.data)));
  const E = vt.layers.landuse?.extent ?? vt.layers.buildings?.extent ?? vt.layers.pois?.extent ?? 4096;
  const lu = polys(vt.layers.landuse, (p) => (typeof p.kind === 'string' ? p.kind : null));
  const bd = polys(vt.layers.buildings, (p) => (p.kind === 'building' ? 'building' : null));
  if (vt.layers.buildings) {
    for (let f = 0; f < vt.layers.buildings.length; f++) {
      const p = vt.layers.buildings.feature(f).properties;
      if (p.kind === 'building') { buildingFeatures++; if (typeof p.height === 'number') buildingWithHeight++; }
    }
  }
  // 采样点代表的面积：瓦片在该纬度的边长 ÷ SAMPLES，再平方
  const latMid = latOf(ty + 0.5);
  const tileM = (40075016.686 * Math.cos((latMid * Math.PI) / 180)) / N;
  const a = (tileM / SAMPLES) ** 2;
  const step = E / SAMPLES;
  for (let j = 0; j < SAMPLES; j++) {
    const py = (j + 0.5) * step;
    const luRow = lu.filter((p) => py >= p.minY && py <= p.maxY);
    const bdRow = bd.filter((p) => py >= p.minY && py <= p.maxY);
    if (luRow.length === 0 && bdRow.length === 0) continue;
    for (let i = 0; i < SAMPLES; i++) {
      const px = (i + 0.5) * step;
      let c: Cell | null = null;
      const get = () => (c ??= cell(lonOf(tx + px / E), latOf(ty + py / E)));
      const seen = new Set<string>();
      for (const p of luRow) {
        if (px < p.minX || px > p.maxX || seen.has(p.kind) || !inside(p, px, py)) continue;
        seen.add(p.kind);
        const cc = get(); cc.landuse[p.kind] = (cc.landuse[p.kind] ?? 0) + a;
        landuseTotal[p.kind] = (landuseTotal[p.kind] ?? 0) + a;
      }
      for (const p of bdRow) {
        if (px < p.minX || px > p.maxX || !inside(p, px, py)) continue;
        get().building_m2 += a; buildingTotal += a;
        break;
      }
    }
  }
  // 兴趣点：只取瓦片本体内的点，缓冲区里的点由相邻瓦片负责
  const pl = vt.layers.pois;
  if (pl) for (let f = 0; f < pl.length; f++) {
    const feat = pl.feature(f);
    if (feat.type !== 1) continue;
    const kind = String(feat.properties.kind ?? '');
    if (!kind) continue;
    for (const pts of feat.loadGeometry()) for (const p of pts) {
      if (p.x < 0 || p.x >= pl.extent || p.y < 0 || p.y >= pl.extent) continue;
      const lon = lonOf(tx + p.x / pl.extent), lat = latOf(ty + p.y / pl.extent);
      if (lon < west || lon > east || lat < south || lat > north) continue;
      const c = cell(lon, lat);
      c.pois[kind] = (c.pois[kind] ?? 0) + 1;
      poiTotal[kind] = (poiTotal[kind] ?? 0) + 1;
      if (KEEP_KINDS.has(kind)) poiList.push({ kind, lon: Number(lon.toFixed(6)), lat: Number(lat.toFixed(6)), name: String(feat.properties.name ?? '') });
    }
  }
}

const round = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, Math.round(v)]));
const out = {
  version: 1,
  city_id: cityId,
  meta: {
    generated_by: 'scripts/extract-landuse.ts',
    tiles: pmName, zoom: z, tiles_read: tilesRead, samples_per_tile: SAMPLES * SAMPLES,
    bounds: city.bounds, h3_res: RES_DEMAND,
    note: '面积单位为平方米，由采样估计；兴趣点来自 OpenStreetMap，在北京漏登较多，只宜作相对权重',
  },
  totals: { landuse_m2: round(landuseTotal), building_m2: Math.round(buildingTotal), pois: Object.fromEntries(Object.entries(poiTotal).sort((a, b) => b[1] - a[1])) },
  cells: [...cells.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([h3, c]) => ({ h3, landuse: round(c.landuse), building_m2: Math.round(c.building_m2), pois: c.pois })),
  pois: poiList,
};
const dir = path.join(CITIES_DIR, cityId);
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, 'landuse.json');
fs.writeFileSync(file, JSON.stringify(out));
const km2 = (v: number) => (v / 1e6).toFixed(1);
console.log(`读取 ${tilesRead} 个瓦片；H3 单元 ${cells.size} 个；建筑要素 ${buildingFeatures} 个（带高度 ${buildingWithHeight} 个），基底面积 ${km2(buildingTotal)} 平方公里`);
console.log('用地面积（平方公里）：' + Object.entries(landuseTotal).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, v]) => `${k} ${km2(v)}`).join('，'));
console.log('兴趣点前 60 类：' + Object.entries(poiTotal).sort((a, b) => b[1] - a[1]).slice(0, 60).map(([k, v]) => `${k} ${v}`).join('，'));
console.log(`明细清单 ${poiList.length} 个：` + [...KEEP_KINDS].map((k) => `${k} ${poiTotal[k] ?? 0}`).join('，'));
console.log(`已写入 ${file}（${(fs.statSync(file).size / 1048576).toFixed(1)} MB）`);
