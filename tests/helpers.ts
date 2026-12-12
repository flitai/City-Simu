// 单测用的方格小城市。只用于自动化测试，不用于演示和报告（见 docs/dispatch/00-conventions.md 第 10 节）。
import { RoadGraph, type RoadNetworkFile } from '../shared/roads.ts';
import { LocalProjection } from '../shared/geo.ts';
import { Router } from '../sim-core/routing.ts';

export const TEST_CENTER: [number, number] = [116.4, 39.9];

/** nx × ny 的方格路网，间距 spacing 米。每隔 3 行/列是 50 km/h 的干道，其余 30 km/h。确定性，无随机扰动 */
export function gridGraph(nx = 12, ny = 12, spacing = 500): RoadGraph {
  const proj = new LocalProjection(TEST_CENTER[0], TEST_CENTER[1]);
  const nodes: [number, number][] = [];
  const x0 = -((nx - 1) * spacing) / 2, y0 = -((ny - 1) * spacing) / 2;
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) nodes.push(proj.toLonLat(x0 + i * spacing, y0 + j * spacing));
  const id = (i: number, j: number) => j * nx + i;
  const edges: [number, number, number][] = [];
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    if (i + 1 < nx) edges.push([id(i, j), id(i + 1, j), j % 3 === 0 ? 50 : 30]);
    if (j + 1 < ny) edges.push([id(i, j), id(i, j + 1), i % 3 === 0 ? 50 : 30]);
  }
  const net: RoadNetworkFile = { version: 1, nodes, edges };
  return new RoadGraph(proj, net, '单测方格路网');
}
export function gridRouter(nx = 12, ny = 12, spacing = 500): Router { return new Router(gridGraph(nx, ny, spacing)); }

/** 朴素 Dijkstra（数组扫描取最小），作为独立真值与 Router 交叉验证 */
export function naiveDijkstra(r: Router, src: number, cls: number): Float64Array {
  const d = new Float64Array(r.n).fill(Infinity);
  const done = new Uint8Array(r.n);
  d[src] = 0;
  for (;;) {
    let u = -1, best = Infinity;
    for (let i = 0; i < r.n; i++) if (!done[i] && d[i] < best) { best = d[i]; u = i; }
    if (u < 0) break;
    done[u] = 1;
    for (let e = r.off[u]; e < r.off[u + 1]; e++) {
      const nv = d[u] + r.time[cls][e];
      if (nv < d[r.to[e]]) d[r.to[e]] = nv;
    }
  }
  return d;
}
