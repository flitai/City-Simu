// 从本地 Protomaps 矢量瓦片（tiles/*.pmtiles）提取城市主干路网，生成 config/cities/<city>/roads.json，
// 供模拟器使用。不需要联网，是 npm run fetch:roads（从 Overpass 下载）的离线替代。
// 用法：npm run extract:roads -- beijing
//
// 矢量瓦片是给画图用的，不是路网拓扑：道路按瓦片切开，路口处的共用顶点可能在简化时被删掉。
// 所以这里要自己把路接起来：
//   1. 每个瓦片的道路裁到瓦片边界内，相邻瓦片在边界上的断点按容差接上；
//   2. 坐标完全相同的顶点视为同一个节点；
//   3. 顶点落在另一条路的路段上（丁字路口）时，把那条路段在该处断开并接上；
//   4. 两条地面道路的路段相交（十字路口）时，在交点处加节点。
// 桥和隧道（瓦片里的 is_bridge / is_tunnel）只在端点处连接，不和它跨过的路相交。
// 瓦片里没有单行、限速信息，路段一律双向，限速按道路等级取默认值。
import fs from 'node:fs';
import path from 'node:path';
import { PMTiles, type RangeResponse, type Source } from 'pmtiles';
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { CITIES_DIR, CONFIG_DIR, loadCity } from '../shared/config.ts';
import type { RoadNetworkFile } from '../shared/roads.ts';

const cityId = process.argv[2] ?? 'beijing';
const city = loadCity(cityId);
const [west, south, east, north] = city.bounds;
const TILES_DIR = path.resolve(process.env.TILES_DIR ?? path.join(CONFIG_DIR, '../tiles'));
// 与 fetch-osm-roads.ts 相同的道路等级和默认限速（km/h）
const SPEED: Record<string, number> = {
  motorway: 80, trunk: 70, primary: 50, secondary: 40, tertiary: 30,
  motorway_link: 40, trunk_link: 40, primary_link: 30, secondary_link: 30, tertiary_link: 25,
};
const MAX_Z = 14;   // z14 的主干道路已经齐全，再高只是瓦片更多
const MIN_Z = 12;
const TOL = 3;      // 吸附容差，单位是瓦片坐标。z14 时 1 个单位约 0.5 米

// ---------------- 打开档案 ----------------
class FileSource implements Source {
  constructor(readonly fd: number, private key: string) {}
  getKey() { return this.key; }
  async getBytes(offset: number, length: number): Promise<RangeResponse> {
    const buf = Buffer.alloc(length);
    const bytesRead = fs.readSync(this.fd, buf, 0, length, offset);
    return { data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + bytesRead) as ArrayBuffer };
  }
}
let names: string[] = [];
try { names = fs.readdirSync(TILES_DIR).filter((f) => f.endsWith('.pmtiles')); } catch { /* 目录不存在 */ }
const [cLon, cLat] = city.center;
let pm: PMTiles | null = null, pmName = '', pmMaxZoom = -1, pmFd = -1;
for (const name of names) {
  let fd = -1;
  try {
    fd = fs.openSync(path.join(TILES_DIR, name), 'r');
    const p = new PMTiles(new FileSource(fd, name));
    const h = await p.getHeader();
    const covers = cLon >= h.minLon && cLon <= h.maxLon && cLat >= h.minLat && cLat <= h.maxLat;
    if (covers && h.maxZoom > pmMaxZoom) {
      if (pmFd >= 0) fs.closeSync(pmFd);
      pm = p; pmName = name; pmMaxZoom = h.maxZoom; pmFd = fd; fd = -1;
    }
  } catch { /* 断开的符号链接或不是 PMTiles 文件：跳过 */ }
  if (fd >= 0) fs.closeSync(fd);
}
if (!pm) throw new Error(`${TILES_DIR} 下没有覆盖 ${city.name} 的 .pmtiles 文件`);
if (pmMaxZoom < MIN_Z) throw new Error(`${pmName} 只到 z${pmMaxZoom}，路网不够细，至少需要 z${MIN_Z}`);
const z = Math.min(pmMaxZoom, MAX_Z);

// ---------------- 读瓦片 ----------------
const tileX = (lon: number) => Math.floor(((lon + 180) / 360) * 2 ** z);
const tileY = (lat: number) => Math.floor(((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * 2 ** z);
const x0 = tileX(west), x1 = tileX(east), y0 = tileY(north), y1 = tileY(south);
console.log(`从 ${pmName} 读取 ${city.name} 的 z${z} 瓦片：${(x1 - x0 + 1) * (y1 - y0 + 1)} 个 ...`);

// 节点坐标用全图整数坐标（瓦片号 × 瓦片边长 + 瓦片内坐标），相邻瓦片的坐标可以直接比较
let E = 4096;
const nx: number[] = [], ny: number[] = [];
const nodeAt = new Map<string, number>();
const isCut = new Set<number>();   // 裁剪在瓦片边界上产生的断点
function node(gx: number, gy: number): number {
  const k = `${gx},${gy}`;
  let i = nodeAt.get(k);
  if (i === undefined) { i = nx.length; nx.push(gx); ny.push(gy); nodeAt.set(k, i); }
  return i;
}
// 同一条路在相邻两个瓦片里算出的断点可能差一两个单位，沿边界方向在容差内找已有的断点
function cutNode(gx: number, gy: number, vertical: boolean): number {
  for (let d = 0; d <= TOL; d++) for (const sgn of d ? [1, -1] : [1]) {
    const i = nodeAt.get(vertical ? `${gx},${gy + sgn * d}` : `${gx + sgn * d},${gy}`);
    if (i !== undefined && isCut.has(i)) return i;
  }
  const i = node(gx, gy);
  isCut.add(i);
  return i;
}

const segA: number[] = [], segB: number[] = [], segSpeed: number[] = [], segGrade: number[] = [], segLine: number[] = [];
const segSeen = new Set<string>();
const lineEnds = new Set<number>();   // 道路折线本身的端点（不含裁剪断点）
function addSeg(a: number, b: number, speed: number, grade: number, line: number) {
  if (a === b) return;
  const k = a < b ? `${a},${b}` : `${b},${a}`;
  if (segSeen.has(k)) return;
  segSeen.add(k);
  segA.push(a); segB.push(b); segSpeed.push(speed); segGrade.push(grade); segLine.push(line);
}

let tilesRead = 0, lines = 0;
for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) {
  const res = await pm.getZxy(z, tx, ty);
  if (!res?.data) continue;
  tilesRead++;
  const layer = new VectorTile(new PbfReader(new Uint8Array(res.data))).layers.roads;
  if (!layer) continue;
  E = layer.extent;
  for (let f = 0; f < layer.length; f++) {
    const feat = layer.feature(f);
    const speed = SPEED[String(feat.properties.kind_detail)];
    if (!speed || feat.type !== 2) continue;
    const grade = feat.properties.is_bridge === true ? 1 : feat.properties.is_tunnel === true ? 2 : 0;
    for (const pts of feat.loadGeometry()) {
      const line = lines++;
      const inside = (p: { x: number; y: number }) => p.x >= 0 && p.x <= E && p.y >= 0 && p.y <= E;
      for (const end of [pts[0], pts[pts.length - 1]]) if (end && inside(end)) lineEnds.add(node(tx * E + end.x, ty * E + end.y));
      for (let i = 0; i + 1 < pts.length; i++) {
        // 把线段裁到瓦片边界 [0, E] 内（Liang–Barsky），瓦片外的缓冲区部分由相邻瓦片负责
        const p = pts[i], q = pts[i + 1], dx = q.x - p.x, dy = q.y - p.y;
        let t0 = 0, t1 = 1, ok = true;
        for (const [pp, qq] of [[-dx, p.x], [dx, E - p.x], [-dy, p.y], [dy, E - p.y]]) {
          if (pp === 0) { if (qq < 0) ok = false; } else {
            const r = qq / pp;
            if (pp < 0) { if (r > t1) ok = false; else if (r > t0) t0 = r; } else if (r < t0) ok = false; else if (r < t1) t1 = r;
          }
        }
        if (!ok || t0 >= t1) continue;
        const at = (t: number): number => {
          if (t === 0) return node(tx * E + p.x, ty * E + p.y);
          if (t === 1) return node(tx * E + q.x, ty * E + q.y);
          const x = p.x + dx * t, y = p.y + dy * t;
          const vertical = Math.abs(x) < 1e-6 || Math.abs(x - E) < 1e-6;
          return cutNode(tx * E + Math.round(x), ty * E + Math.round(y), vertical);
        };
        addSeg(at(t0), at(t1), speed, grade, line);
      }
    }
  }
}
const rawSegs = segA.length;

// ---------------- 接路口 ----------------
const deg = new Int32Array(nx.length), nodeGround = new Uint8Array(nx.length).fill(1);
const nodeLines: Set<number>[] = nx.map(() => new Set());
for (let i = 0; i < rawSegs; i++) for (const v of [segA[i], segB[i]]) {
  deg[v]++; nodeLines[v].add(segLine[i]);
  if (segGrade[i] !== 0) nodeGround[v] = 0;
}
// 路段的格网索引
const CELL = 256;
const cells = new Map<number, number[]>();
const cellKey = (cx: number, cy: number) => cx * 2 ** 21 + cy;
for (let i = 0; i < rawSegs; i++) {
  const ax = nx[segA[i]], ay = ny[segA[i]], bx = nx[segB[i]], by = ny[segB[i]];
  const cx0 = Math.floor((Math.min(ax, bx) - TOL) / CELL), cx1 = Math.floor((Math.max(ax, bx) + TOL) / CELL);
  const cy0 = Math.floor((Math.min(ay, by) - TOL) / CELL), cy1 = Math.floor((Math.max(ay, by) + TOL) / CELL);
  for (let cx = cx0; cx <= cx1; cx++) for (let cy = cy0; cy <= cy1; cy++) {
    const k = cellKey(cx, cy);
    const list = cells.get(k);
    if (list) list.push(i); else cells.set(k, [i]);
  }
}
const splits = new Map<number, [number, number][]>();   // 路段 -> [(位置 t, 节点)]
const addSplit = (seg: number, t: number, v: number) => { const l = splits.get(seg); if (l) l.push([t, v]); else splits.set(seg, [[t, v]]); };
const extra: [number, number, number][] = [];           // 额外的连接：[节点, 节点, 限速]

// 丁字路口：顶点落在别的路段上。断头的端点不论高度都接（匝道接上高架）；
// 其他顶点只在双方都是地面道路时才接，否则桥上的顶点会被接到桥下的路上
let tJoins = 0;
for (let v = 0; v < nx.length; v++) {
  const dangling = deg[v] === 1 && lineEnds.has(v);
  if (!dangling && !nodeGround[v]) continue;
  const px = nx[v], py = ny[v];
  let best = -1, bestD = TOL + 1e-9, bestT = 0, bestLen = 0;
  for (const i of cells.get(cellKey(Math.floor(px / CELL), Math.floor(py / CELL))) ?? []) {
    const a = segA[i], b = segB[i];
    if (a === v || b === v || nodeLines[v].has(segLine[i])) continue;
    if (!dangling && segGrade[i] !== 0) continue;
    const ax = nx[a], ay = ny[a], dx = nx[b] - ax, dy = ny[b] - ay, len2 = dx * dx + dy * dy;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
    const d = Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
    if (d < bestD) { bestD = d; best = i; bestT = t; bestLen = Math.sqrt(len2); }
  }
  if (best < 0) continue;
  tJoins++;
  if (bestT * bestLen <= TOL) extra.push([v, segA[best], segSpeed[best]]);
  else if ((1 - bestT) * bestLen <= TOL) extra.push([v, segB[best], segSpeed[best]]);
  else addSplit(best, bestT, v);
}

// 十字路口：两条地面道路的路段相交。交点离端点很近的情况已经由上一步处理
let xJoins = 0;
const pairSeen = new Set<number>();
for (const list of cells.values()) {
  for (let m = 0; m < list.length; m++) for (let k = m + 1; k < list.length; k++) {
    const i = list[m], j = list[k];
    if (segGrade[i] !== 0 || segGrade[j] !== 0 || segLine[i] === segLine[j]) continue;
    const a = segA[i], b = segB[i], c = segA[j], d = segB[j];
    if (a === c || a === d || b === c || b === d) continue;
    const rx = nx[b] - nx[a], ry = ny[b] - ny[a], sx = nx[d] - nx[c], sy = ny[d] - ny[c];
    const den = rx * sy - ry * sx;
    if (den === 0) continue;
    const t = ((nx[c] - nx[a]) * sy - (ny[c] - ny[a]) * sx) / den, u = ((nx[c] - nx[a]) * ry - (ny[c] - ny[a]) * rx) / den;
    const li = Math.hypot(rx, ry), lj = Math.hypot(sx, sy);
    if (t * li <= TOL || (1 - t) * li <= TOL || u * lj <= TOL || (1 - u) * lj <= TOL) continue;
    const pk = i * rawSegs + j;
    if (pairSeen.has(pk)) continue;
    pairSeen.add(pk);
    const v = node(Math.round(nx[a] + rx * t), Math.round(ny[a] + ry * t));
    addSplit(i, t, v); addSplit(j, u, v);
    xJoins++;
  }
}

// ---------------- 生成路段，只保留最大连通分量 ----------------
const edges: [number, number, number][] = [];
const edgeSeen = new Set<string>();
const addEdge = (a: number, b: number, speed: number) => {
  if (a === b) return;
  const k = a < b ? `${a},${b}` : `${b},${a}`;
  if (edgeSeen.has(k)) return;
  edgeSeen.add(k); edges.push([a, b, speed]);
};
for (let i = 0; i < rawSegs; i++) {
  const chain = [segA[i], ...(splits.get(i) ?? []).sort((p, q) => p[0] - q[0]).map((sp) => sp[1]), segB[i]];
  for (let k = 0; k + 1 < chain.length; k++) addEdge(chain[k], chain[k + 1], segSpeed[i]);
}
for (const [a, b, sp] of extra) addEdge(a, b, sp);

const world = 2 ** z * E;
const lonLat = (i: number): [number, number] => [
  +((nx[i] / world) * 360 - 180).toFixed(7),
  +((Math.atan(Math.sinh(Math.PI * (1 - (2 * ny[i]) / world))) * 180) / Math.PI).toFixed(7),
];
const mPerUnit = (40075016.686 * Math.cos((cLat * Math.PI) / 180)) / world;
const lengthKm = (list: [number, number, number][]) => list.reduce((sum, [a, b]) => sum + Math.hypot(nx[a] - nx[b], ny[a] - ny[b]), 0) * mPerUnit / 1000;

const adj: number[][] = nx.map(() => []);
for (const [a, b] of edges) { adj[a].push(b); adj[b].push(a); }
const comp = new Int32Array(nx.length).fill(-1);
let best = -1, bestSize = 0, comps = 0;
for (let i = 0; i < nx.length; i++) {
  if (comp[i] >= 0 || adj[i].length === 0) continue;
  let size = 0;
  const stack = [i]; comp[i] = comps;
  while (stack.length) { const u = stack.pop()!; size++; for (const v of adj[u]) if (comp[v] < 0) { comp[v] = comps; stack.push(v); } }
  if (size > bestSize) { bestSize = size; best = comps; }
  comps++;
}
const remap = new Int32Array(nx.length).fill(-1);
const outNodes: [number, number][] = [];
for (let i = 0; i < nx.length; i++) if (comp[i] === best) { remap[i] = outNodes.length; outNodes.push(lonLat(i)); }
const kept = edges.filter(([a]) => comp[a] === best);
const outEdges = kept.map(([a, b, sp]) => [remap[a], remap[b], sp] as [number, number, number]);

const out: RoadNetworkFile = { version: 1, nodes: outNodes, edges: outEdges };
const file = path.join(CITIES_DIR, cityId, 'roads.json');
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(out));
const totalKm = lengthKm(edges), keptKm = lengthKm(kept);
console.log(`读到 ${tilesRead} 个瓦片，${lines} 条道路折线，${rawSegs} 条路段`);
console.log(`接上丁字路口 ${tJoins} 处、十字路口 ${xJoins} 处；连通分量 ${comps} 个`);
console.log(`保留最大连通分量：${keptKm.toFixed(0)} / ${totalKm.toFixed(0)} 公里（${((keptKm / totalKm) * 100).toFixed(1)}%）`);
console.log(`完成：${outNodes.length} 个节点，${outEdges.length} 条路段 -> ${file}`);
console.log('重新启动 npm run dev 后，模拟器会自动改用真实路网。');
process.exit(0);
