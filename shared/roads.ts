// 路网：优先读取城市配置里的 roads.json（由 npm run fetch:roads 从 OpenStreetMap 生成），
// 没有时按配置生成一个带环路的方格路网，用于模拟器演示。
import fs from 'node:fs';
import path from 'node:path';
import { CITIES_DIR, type CityConfig } from './config.ts';
import { LocalProjection } from './geo.ts';

/** roads.json 格式 */
export interface RoadNetworkFile {
  version: 1;
  nodes: [number, number][];          // [lon, lat]，WGS84
  edges: [number, number, number][];  // [起点下标, 终点下标, 限速 km/h]，双向
}

export class RoadGraph {
  readonly n: number;
  readonly x: Float64Array;
  readonly y: Float64Array;
  readonly lon: Float64Array;
  readonly lat: Float64Array;
  readonly adj: number[][] = [];
  readonly adjSpeed: number[][] = []; // 米/秒
  private cell = 500;
  private buckets = new Map<string, number[]>();

  constructor(readonly proj: LocalProjection, net: RoadNetworkFile, readonly source: string) {
    this.n = net.nodes.length;
    this.x = new Float64Array(this.n); this.y = new Float64Array(this.n);
    this.lon = new Float64Array(this.n); this.lat = new Float64Array(this.n);
    net.nodes.forEach(([lo, la], i) => {
      const [x, y] = proj.toXY(lo, la);
      this.x[i] = x; this.y[i] = y; this.lon[i] = lo; this.lat[i] = la;
      this.adj.push([]); this.adjSpeed.push([]);
      const k = this.key(x, y);
      const b = this.buckets.get(k);
      if (b) b.push(i); else this.buckets.set(k, [i]);
    });
    for (const [a, b, kmh] of net.edges) {
      const ms = kmh / 3.6;
      this.adj[a].push(b); this.adjSpeed[a].push(ms);
      this.adj[b].push(a); this.adjSpeed[b].push(ms);
    }
  }
  private key(x: number, y: number) { return `${Math.floor(x / this.cell)},${Math.floor(y / this.cell)}`; }

  dist(a: number, b: number) { return Math.hypot(this.x[a] - this.x[b], this.y[a] - this.y[b]); }

  /** 离 (x,y) 最近的路网节点 */
  nearest(x: number, y: number): number {
    const cx = Math.floor(x / this.cell), cy = Math.floor(y / this.cell);
    for (let r = 0; r < 60; r++) {
      let best = -1, bestD = Infinity;
      for (let i = cx - r; i <= cx + r; i++) for (let j = cy - r; j <= cy + r; j++) {
        if (r > 0 && Math.abs(i - cx) < r && Math.abs(j - cy) < r) continue;
        for (const id of this.buckets.get(`${i},${j}`) ?? []) {
          const d = Math.hypot(this.x[id] - x, this.y[id] - y);
          if (d < bestD) { bestD = d; best = id; }
        }
      }
      if (best >= 0) return best;
    }
    return 0;
  }

  /** 在 from 附近 [minR, maxR] 米范围内随机选一个节点 */
  randomNear(from: number, minR: number, maxR: number): number {
    for (let t = 0; t < 30; t++) {
      const ang = Math.random() * Math.PI * 2;
      const r = minR + Math.random() * (maxR - minR);
      const id = this.nearest(this.x[from] + r * Math.cos(ang), this.y[from] + r * Math.sin(ang));
      if (id !== from && this.adj[id].length > 0) return id;
    }
    return Math.floor(Math.random() * this.n);
  }

  /** A* 最短时间路径，返回节点序列；不可达返回 null */
  route(start: number, goal: number, maxSpeed = 22): number[] | null {
    if (start === goal) return [start];
    const g = new Map<number, number>([[start, 0]]);
    const came = new Map<number, number>();
    const heap = new MinHeap();
    heap.push(start, this.dist(start, goal) / maxSpeed);
    const closed = new Set<number>();
    let expanded = 0;
    while (heap.size > 0) {
      const cur = heap.pop();
      if (cur === goal) {
        const path = [cur];
        let c = cur;
        while (came.has(c)) { c = came.get(c)!; path.push(c); }
        return path.reverse();
      }
      if (closed.has(cur)) continue;
      closed.add(cur);
      if (++expanded > 200000) return null;
      const gc = g.get(cur)!;
      const nb = this.adj[cur], sp = this.adjSpeed[cur];
      for (let i = 0; i < nb.length; i++) {
        const nx = nb[i];
        if (closed.has(nx)) continue;
        const cost = gc + this.dist(cur, nx) / Math.min(sp[i], maxSpeed);
        if (cost < (g.get(nx) ?? Infinity)) {
          g.set(nx, cost); came.set(nx, cur);
          heap.push(nx, cost + this.dist(nx, goal) / maxSpeed);
        }
      }
    }
    return null;
  }
}

class MinHeap {
  private ids: number[] = [];
  private pr: number[] = [];
  get size() { return this.ids.length; }
  push(id: number, p: number) {
    const ids = this.ids, pr = this.pr;
    let i = ids.length; ids.push(id); pr.push(p);
    while (i > 0) {
      const par = (i - 1) >> 1;
      if (pr[par] <= p) break;
      ids[i] = ids[par]; pr[i] = pr[par]; i = par;
    }
    ids[i] = id; pr[i] = p;
  }
  pop(): number {
    const ids = this.ids, pr = this.pr;
    const top = ids[0];
    const lastId = ids.pop()!, lastP = pr.pop()!;
    if (ids.length > 0) {
      let i = 0;
      const n = ids.length;
      while (true) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && pr[c + 1] < pr[c]) c++;
        if (pr[c] >= lastP) break;
        ids[i] = ids[c]; pr[i] = pr[c]; i = c;
      }
      ids[i] = lastId; pr[i] = lastP;
    }
    return top;
  }
}

/** 按配置生成方格路网，靠近环路位置的道路限速更高 */
export function buildGridNetwork(city: CityConfig, proj: LocalProjection): RoadNetworkFile {
  const g = city.simulator?.grid ?? { half_width_km: 10, half_height_km: 10, spacing_m: 800, rings_km: [] };
  const s = g.spacing_m;
  const nx = Math.round((g.half_width_km * 2000) / s) + 1;
  const ny = Math.round((g.half_height_km * 2000) / s) + 1;
  const x0 = -g.half_width_km * 1000, y0 = -g.half_height_km * 1000;
  const nodes: [number, number][] = [];
  const id = (i: number, j: number) => j * nx + i;
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    // 轻微扰动，避免看起来过于规整
    const jx = (Math.random() - 0.5) * s * 0.15, jy = (Math.random() - 0.5) * s * 0.15;
    nodes.push(proj.toLonLat(x0 + i * s + jx, y0 + j * s + jy));
  }
  const ringCols = new Set<number>(), ringRows = new Set<number>();
  for (const [hw, hh] of g.rings_km) {
    ringCols.add(Math.round((-hw * 1000 - x0) / s)); ringCols.add(Math.round((hw * 1000 - x0) / s));
    ringRows.add(Math.round((-hh * 1000 - y0) / s)); ringRows.add(Math.round((hh * 1000 - y0) / s));
  }
  const edges: [number, number, number][] = [];
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    if (i + 1 < nx) edges.push([id(i, j), id(i + 1, j), ringRows.has(j) ? 70 : (j % 3 === 0 ? 50 : 35)]);
    if (j + 1 < ny) edges.push([id(i, j), id(i, j + 1), ringCols.has(i) ? 70 : (i % 3 === 0 ? 50 : 35)]);
  }
  return { version: 1, nodes, edges };
}

export function loadRoadGraph(city: CityConfig): RoadGraph {
  const proj = new LocalProjection(city.center[0], city.center[1]);
  const rel = city.simulator?.road_network;
  if (rel) {
    const file = path.join(CITIES_DIR, rel);
    if (fs.existsSync(file)) {
      const net = JSON.parse(fs.readFileSync(file, 'utf8')) as RoadNetworkFile;
      return new RoadGraph(proj, net, `OpenStreetMap 路网 (${rel})`);
    }
  }
  return new RoadGraph(proj, buildGridNetwork(city, proj), '方格示意路网（运行 npm run fetch:roads 可换成真实路网）');
}
