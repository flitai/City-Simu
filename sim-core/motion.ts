// 运动：把一条路径变成"到每个节点的绝对时刻"，位置按时间插值。
// 离线实验只在行程结束时处理一个事件，不逐秒推进；实时演示每秒按时间取一次位置。
import type { RoadGraph } from '../shared/roads.ts';
import { CAR, type Route, type VehicleClass } from './routing.ts';
import type { Rng } from './rng.ts';

/** 一次行程：节点序列、到每个节点的绝对时刻（秒）、到每个节点的累计距离（米） */
export interface Trip {
  nodes: Int32Array;
  at: Float64Array;
  cumD: Float64Array;
}
export const tripEnd = (t: Trip) => t.at[t.at.length - 1];
export const tripStart = (t: Trip) => t.at[0];
export const tripDist = (t: Trip) => t.cumD[t.cumD.length - 1];
export const tripDest = (t: Trip) => t.nodes[t.nodes.length - 1];

/** 从 t0 出发沿 route 行驶。scale 是实际时间与自由流时间之比（拥堵系数 × 噪声） */
export function makeTrip(route: Route, t0: number, scale: number): Trip {
  const n = route.nodes.length;
  const at = new Float64Array(n);
  for (let i = 0; i < n; i++) at[i] = t0 + route.cumT[i] * scale;
  return { nodes: route.nodes, at, cumD: route.cumD };
}

/** 时刻 t 时最后一个已到达的节点下标（t 早于出发返回 0，晚于到达返回末尾） */
export function tripIndexAt(trip: Trip, t: number): number {
  const at = trip.at;
  let lo = 0, hi = at.length - 1;
  if (t >= at[hi]) return hi;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (at[m] <= t) lo = m; else hi = m - 1; }
  return lo;
}

/** 时刻 t 已行驶的距离（米），路段内按时间线性插值 */
export function tripDistAt(trip: Trip, t: number): number {
  const k = tripIndexAt(trip, t);
  if (k >= trip.nodes.length - 1) return trip.cumD[k];
  if (t <= trip.at[0]) return 0;
  const f = (t - trip.at[k]) / (trip.at[k + 1] - trip.at[k]);
  return trip.cumD[k] + (trip.cumD[k + 1] - trip.cumD[k]) * f;
}

export interface Pose { lon: number; lat: number; heading: number; speed: number }

/** 时刻 t 的位置、航向（正北为 0，顺时针，度）和速度（米/秒），写入 out */
export function tripPose(trip: Trip, t: number, g: RoadGraph, out: Pose): Pose {
  const k = tripIndexAt(trip, t);
  const n = trip.nodes.length;
  if (k >= n - 1 || t <= trip.at[0]) {
    const u = trip.nodes[k >= n - 1 ? n - 1 : 0];
    out.lon = g.lon[u]; out.lat = g.lat[u]; out.speed = 0;
    if (n >= 2) {
      const a = trip.nodes[k >= n - 1 ? n - 2 : 0], b = trip.nodes[k >= n - 1 ? n - 1 : 1];
      out.heading = (Math.atan2(g.x[b] - g.x[a], g.y[b] - g.y[a]) * 180 / Math.PI + 360) % 360;
    }
    return out;
  }
  const u = trip.nodes[k], v = trip.nodes[k + 1];
  const dt = trip.at[k + 1] - trip.at[k];
  const f = (t - trip.at[k]) / dt;
  out.lon = g.lon[u] + (g.lon[v] - g.lon[u]) * f;
  out.lat = g.lat[u] + (g.lat[v] - g.lat[u]) * f;
  out.heading = (Math.atan2(g.x[v] - g.x[u], g.y[v] - g.y[u]) * 180 / Math.PI + 360) % 360;
  out.speed = (trip.cumD[k + 1] - trip.cumD[k]) / dt;
  return out;
}

/**
 * 中途改道：车辆在时刻 now 位于 old 的第 k 段上，开到下一个节点后改走 route。
 * 返回拼接后的行程（第一段是 old 的剩余路段），以及在拼接点之前已走完的距离。
 * route 必须从 old 的下一个节点出发；调用方用 nextNode() 取这个节点来算 route。
 */
export function rerouteTrip(old: Trip, now: number, route: Route, scale: number): { trip: Trip; doneDist: number; tSplit: number } {
  const n = old.nodes.length;
  const k = Math.min(tripIndexAt(old, now), n - 2);
  // 拼接点是 old.nodes[k+1]。新行程保留 old 的第 k 个节点，使 now 时刻仍能在第 k 段上插值
  const m = route.nodes.length;
  const nodes = new Int32Array(m + 1), at = new Float64Array(m + 1), cumD = new Float64Array(m + 1);
  const seg = old.cumD[k + 1] - old.cumD[k];
  nodes[0] = old.nodes[k]; at[0] = old.at[k]; cumD[0] = 0;
  const tSplit = old.at[k + 1];
  for (let i = 0; i < m; i++) { nodes[i + 1] = route.nodes[i]; at[i + 1] = tSplit + route.cumT[i] * scale; cumD[i + 1] = seg + route.cumD[i]; }
  return { trip: { nodes, at, cumD }, doneDist: old.cumD[k], tSplit };
}
/** 车辆在时刻 now 之后到达的下一个节点（已在终点时返回终点） */
export function nextNode(trip: Trip, now: number): number {
  const n = trip.nodes.length;
  return trip.nodes[Math.min(tripIndexAt(trip, now) + 1, n - 1)];
}
/** 到达下一个节点的时刻 */
export function nextNodeTime(trip: Trip, now: number): number {
  const n = trip.nodes.length;
  return trip.at[Math.min(tripIndexAt(trip, now) + 1, n - 1)];
}

/**
 * 行驶时间模型：实际时间 = 自由流时间 × scale。
 * 汽车的 scale = 1 ÷ 该小时的速度比（实际速度 ÷ 限速），再乘对数正态噪声。
 * 电动自行车不受拥堵影响，scale = 1 ÷ bikeRatio，同样乘噪声。
 * 策略估计到达时间时用 expected()，它知道速度比曲线，但不知道噪声。
 */
export class TravelModel {
  constructor(
    /** 24 个小时各自的汽车速度比，取值 (0, 1] */
    readonly carRatioByHour: number[],
    readonly bikeRatio: number,
    /** 单次行程时间噪声的变异系数 */
    readonly noiseCv: number,
    private rng: Rng,
  ) {
    if (carRatioByHour.length !== 24) throw new Error('carRatioByHour 必须有 24 项');
  }
  expected(t: number, cls: VehicleClass): number {
    if (cls !== CAR) return 1 / this.bikeRatio;
    const h = Math.floor((((t % 86400) + 86400) % 86400) / 3600);
    return 1 / this.carRatioByHour[h];
  }
  sample(t: number, cls: VehicleClass): number {
    const e = this.expected(t, cls);
    return this.noiseCv > 0 ? e * this.rng.lognormalMeanCv(1, this.noiseCv) : e;
  }
}
