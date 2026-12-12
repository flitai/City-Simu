// 缺口驱动的空车调度：每个规划周期，按"预测需求 − 可用供给"算出各规划分区的缺口，
// 把富余分区的空闲车调到附近的缺口分区，使总行驶时间最短。
// 做法来自 Pavone 等 2012 的按需求比例再平衡，以及 Dean 等 2022 用作对照的 BaseRepo。
import { CAR } from '../../sim-core/routing.ts';
import { VS, type RideSim, type Vehicle } from '../../sim-core/ridehail.ts';
import { maxWeightMatching, type Edge } from '../solvers/assignment.ts';
import { forecastWindow, type RideEnv } from './env.ts';

export interface RebalanceOpts {
  /** 规划周期，秒 */
  plan_interval: number;
  /** 往前看多久的需求，秒 */
  horizon: number;
  /** 需求预测乘的安全系数：大于 1 表示多备一些车 */
  cover: number;
  /** 调度行程的自由流时间上限，秒 */
  max_ff_s: number;
  /** 调度后至少剩下的电量份额（到位后还要能接单）。这是安全约束，不是电量感知的调度规则 */
  min_soc_after: number;
}
export const REBALANCE_DEFAULT: RebalanceOpts = { plan_interval: 300, horizon: 900, cover: 1, max_ff_s: 600, min_soc_after: 0.2 };

/** 调度时可以附加的筛选：返回 false 表示这辆车不许调到这个分区。电量感知规则（R4）从这里接入 */
export type RebalanceFilter = (sim: RideSim, v: Vehicle, destZone: number) => boolean;

export class Rebalancer {
  private zoneTime!: Float64Array;
  private zoneDist!: Float64Array;
  private nz = 0;
  private need!: Float64Array;
  private have!: Float64Array;
  private near: number[][] = [];
  /** 最近一次规划的统计，供测试和调试 */
  last = { deficit: 0, excess: 0, moved: 0 };
  /** 最近一次规划后各分区的"需求 − 供给"（已扣除本次调走的车、加上本次调来的车）。负值表示富余 */
  gap!: Float64Array;
  /** 每调出一辆车后被调用（价值函数的学习用） */
  onMove?: (sim: RideSim, v: Vehicle) => void;

  constructor(private env: RideEnv, readonly o: RebalanceOpts, private filter?: RebalanceFilter) {}

  init(sim: RideSim): void {
    const zp = sim.w.zones.plan;
    this.nz = zp.count;
    const m = sim.w.router.matrix(zp.rep, CAR);
    this.zoneTime = m.time; this.zoneDist = m.dist;
    this.need = new Float64Array(this.nz); this.have = new Float64Array(this.nz); this.gap = new Float64Array(this.nz);
    // 每个分区预先列出自由流时间在上限以内的其他分区
    for (let i = 0; i < this.nz; i++) {
      const a: number[] = [];
      for (let j = 0; j < this.nz; j++) if (j !== i && m.time[j * this.nz + i] <= this.o.max_ff_s) a.push(j);
      this.near.push(a);
    }
  }

  /** 分区之间的自由流行驶时间（秒）和路程（米），按代表节点计 */
  time(from: number, to: number): number { return this.zoneTime[from * this.nz + to]; }
  dist(from: number, to: number): number { return this.zoneDist[from * this.nz + to]; }

  plan(sim: RideSim): number {
    const { o, nz } = this;
    const zp = sim.w.zones.plan, now = sim.eng.now;
    const need = forecastWindow(this.env, now, o.horizon, this.need);
    for (let z = 0; z < nz; z++) need[z] *= o.cover;
    for (const q of sim.waiting) need[zp.ofNode[q.o]] += 1;
    // 供给：空闲车算在所在分区；载客车如果在时间窗内送达，算在终点分区；调度中的车算在目的分区
    const have = this.have.fill(0);
    const idle: Vehicle[][] = Array.from({ length: nz }, () => []);
    for (const v of sim.vehicles) {
      if (v.state === VS.IDLE) { const z = zp.ofNode[v.node]; have[z]++; idle[z].push(v); }
      else if (v.trip && (v.state === VS.OCCUPIED || v.state === VS.REBALANCING)) {
        const end = v.trip.at[v.trip.at.length - 1];
        if (end <= now + o.horizon) have[zp.ofNode[v.trip.nodes[v.trip.nodes.length - 1]]]++;
      }
    }
    // 缺口分区拆成一个个"空位"，富余分区给出可调走的车
    const slots: number[] = [];
    const movable: Vehicle[] = [], fromZone: number[] = [];
    let deficit = 0, excess = 0;
    for (let z = 0; z < nz; z++) {
      const gap = need[z] - have[z];
      if (gap >= 0.5) { const k = Math.round(gap); deficit += k; for (let i = 0; i < k; i++) slots.push(z); }
      else if (gap <= -1) {
        const k = Math.min(idle[z].length, Math.floor(-gap));
        excess += k;
        for (let i = 0; i < k; i++) { movable.push(idle[z][i]); fromZone.push(z); }
      }
    }
    this.last = { deficit, excess, moved: 0 };
    for (let z = 0; z < nz; z++) this.gap[z] = need[z] - have[z];
    if (slots.length === 0 || movable.length === 0) return 0;
    // 富余分区 → 该分区的车在 movable 里的下标
    const byZone = new Map<number, number[]>();
    fromZone.forEach((z, i) => { let a = byZone.get(z); if (!a) byZone.set(z, (a = [])); a.push(i); });
    const edges: Edge[] = [];
    const BIG = 10 * o.max_ff_s;
    const reserve = o.min_soc_after * sim.p.battery_kwh;
    for (let l = 0; l < slots.length; l++) {
      const dz = slots[l];
      for (const sz of this.near[dz]) {
        const cars = byZone.get(sz);
        if (!cars) continue;
        const t = this.time(sz, dz), d = this.dist(sz, dz);
        for (const r of cars) {
          const v = movable[r];
          if (sim.energy(v) - sim.energyFor(d, t) < reserve) continue;
          if (this.filter && !this.filter(sim, v, dz)) continue;
          edges.push({ l, r, w: BIG - t });
        }
      }
    }
    const match = maxWeightMatching(slots.length, movable.length, edges);
    let moved = 0;
    for (let l = 0; l < slots.length; l++) {
      if (match[l] < 0) continue;
      if (sim.rebalance(movable[match[l]], zp.rep[slots[l]])) { moved++; this.gap[slots[l]]--; this.gap[fromZone[match[l]]]++; this.onMove?.(sim, movable[match[l]]); }
    }
    this.last.moved = moved;
    return moved;
  }
}
