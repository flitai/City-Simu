// 分区：标准 H3 单元。本项目里只有这个文件调用 h3-js。
// 注意 h3-js 的参数是纬度在前、经度在后，与项目其他地方相反；这里统一封装成经度在前。
//
// 三个层级（见 docs/dispatch/00-conventions.md 第 5 节）：
//   需求分区 分辨率 8；规划分区 分辨率 7；粗聚合 分辨率 6。
// 只有包含至少一个"最大连通分量内路网节点"的单元才编入下标，因为订单起讫点都落在节点上。
import { latLngToCell, cellToParent, cellToLatLng, cellToBoundary, gridDisk } from 'h3-js';
import type { Router } from './routing.ts';

export const RES_DEMAND = 8, RES_PLAN = 7, RES_COARSE = 6;

/** 经度在前的 H3 单元查询 */
export function cellOf(lon: number, lat: number, res: number): string { return latLngToCell(lat, lon, res); }
/** 单元中心，返回 [经度, 纬度] */
export function cellCenter(h3: string): [number, number] { const [lat, lon] = cellToLatLng(h3); return [lon, lat]; }
/** 单元边界，返回 [经度, 纬度] 的环（首尾不重复） */
export function cellRing(h3: string): [number, number][] { return cellToBoundary(h3).map(([lat, lon]) => [lon, lat]); }

export class ZoneLevel {
  /** 下标 → H3 编号 */
  readonly h3: string[] = [];
  readonly index = new Map<string, number>();
  /** 节点 → 分区下标；不在最大连通分量内的节点为 -1 */
  readonly ofNode: Int32Array;
  /** 分区内的节点列表 */
  readonly nodes: number[][] = [];
  /** 分区中心 [经度, 纬度] */
  readonly center: [number, number][] = [];
  /** 代表节点：分区内离中心最近的节点，用于区域间行程时间矩阵 */
  readonly rep: Int32Array;

  /** cellOfNode 给出节点所属的 H3 编号；返回 null 的节点不编入（不在最大连通分量内） */
  constructor(readonly res: number, n: number, cellOfNode: (i: number) => string | null, lon: ArrayLike<number>, lat: ArrayLike<number>) {
    this.ofNode = new Int32Array(n).fill(-1);
    for (let i = 0; i < n; i++) {
      const c = cellOfNode(i);
      if (c === null) continue;
      let z = this.index.get(c);
      if (z === undefined) { z = this.h3.length; this.index.set(c, z); this.h3.push(c); this.nodes.push([]); this.center.push(cellCenter(c)); }
      this.ofNode[i] = z;
      this.nodes[z].push(i);
    }
    this.rep = new Int32Array(this.h3.length);
    for (let z = 0; z < this.h3.length; z++) {
      const [clon, clat] = this.center[z];
      let best = -1, bd = Infinity;
      for (const i of this.nodes[z]) {
        // 单元只有几百米到几公里，用经纬度差的平方比较远近足够
        const dx = (lon[i] - clon) * Math.cos(clat * Math.PI / 180), dy = lat[i] - clat;
        const d = dx * dx + dy * dy;
        if (d < bd) { bd = d; best = i; }
      }
      this.rep[z] = best;
    }
  }
  get count(): number { return this.h3.length; }

  /** 与分区 z 相距不超过 k 圈的分区下标（含自身），只返回已编入下标的 */
  ring(z: number, k: number): number[] {
    const out: number[] = [];
    for (const c of gridDisk(this.h3[z], k)) { const i = this.index.get(c); if (i !== undefined) out.push(i); }
    return out;
  }
}

export class Zones {
  readonly demand: ZoneLevel;
  readonly plan: ZoneLevel;
  readonly coarse: ZoneLevel;
  /** 需求分区下标 → 规划分区下标 */
  readonly demandToPlan: Int32Array;
  /** 规划分区下标 → 粗聚合分区下标 */
  readonly planToCoarse: Int32Array;

  constructor(router: Router, lon: ArrayLike<number>, lat: ArrayLike<number>) {
    const n = router.n;
    this.demand = new ZoneLevel(RES_DEMAND, n, (i) => (router.inMain(i) ? cellOf(lon[i], lat[i], RES_DEMAND) : null), lon, lat);
    // 上层分区按 H3 的层级编号从需求分区的父单元取，不按节点坐标重新落格。
    // H3 的父单元在几何上并不严格包含子单元，两种取法在边界附近会不一致；统一按层级取，三层才是严格嵌套的。
    const d = this.demand;
    const parentCache = new Map<string, string>();
    const parent = (c: string, res: number) => {
      const k = c + res; let p = parentCache.get(k);
      if (p === undefined) { p = cellToParent(c, res); parentCache.set(k, p); }
      return p;
    };
    this.plan = new ZoneLevel(RES_PLAN, n, (i) => (d.ofNode[i] < 0 ? null : parent(d.h3[d.ofNode[i]], RES_PLAN)), lon, lat);
    this.coarse = new ZoneLevel(RES_COARSE, n, (i) => (d.ofNode[i] < 0 ? null : parent(d.h3[d.ofNode[i]], RES_COARSE)), lon, lat);
    this.demandToPlan = Int32Array.from(d.h3, (c) => this.plan.index.get(parent(c, RES_PLAN))!);
    this.planToCoarse = Int32Array.from(this.plan.h3, (c) => this.coarse.index.get(cellToParent(c, RES_COARSE))!);
  }
}
