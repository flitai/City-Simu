// D5 的两样东西：按规划分区的稀缺度（作为骑手时间的分区价格）和空闲骑手的引导。
// 模型见 docs/dispatch/30-delivery-design.md 第 3.7 节。
import { CS, stopNode, type DeliverySim, type Rider } from '../../sim-core/delivery.ts';
import { tripDest } from '../../sim-core/motion.ts';
import { planTimes, type CostCtx } from './common.ts';
import type { DeliveryEnv } from './env.ts';

export interface ZoneOpts {
  lambda_max: number;
  /** 往前看多久，秒 */
  look_s: number;
  /** 邻区的需求和供给按多大的权重计入 */
  nbr_weight: number;
  /** 一单的典型周期，秒。一个骑手在 look_s 内能送 look_s ÷ cycle_s 单 */
  cycle_s: number;
  /** 引导时每个分区至少留下的空闲骑手数 */
  guide_keep: number;
}

export class ZonePrice {
  nz = 0;
  /** 各分区的骑手时间价格 λ_z */
  lam!: Float64Array;
  /** 稀缺度 σ_z */
  sigma!: Float64Array;
  /** 本区口径的需求、供给（人数）和缺口（单数） */
  demand!: Float64Array;
  supply!: Float64Array;
  gap!: Float64Array;
  private nbr: number[][] = [];
  private arr: number[] = [];
  private lv: number[] = [];
  private ff: number[] = [];
  /** 最近一次引导调出的骑手数 */
  lastMoved = 0;

  constructor(private env: DeliveryEnv, readonly o: ZoneOpts) {}

  init(sim: DeliverySim): void {
    const zp = sim.w.zones.plan;
    this.nz = zp.count;
    this.lam = new Float64Array(this.nz); this.sigma = new Float64Array(this.nz);
    this.demand = new Float64Array(this.nz); this.supply = new Float64Array(this.nz); this.gap = new Float64Array(this.nz);
    for (let z = 0; z < this.nz; z++) this.nbr.push(zp.ring(z, 1).filter((x) => x !== z).sort((a, b) => a - b));
  }

  /** 未来 look_s 秒内各分区的期望单量 */
  private forecast(now: number, out: Float64Array): void {
    out.fill(0);
    const f = this.env.storeForecast;
    if (!f) return;
    const t1 = now + this.o.look_s;
    for (let b = Math.floor(now / 900); b * 900 < t1; b++) {
      const share = (Math.min(t1, (b + 1) * 900) - Math.max(now, b * 900)) / 900;
      const v = f(b);
      for (let z = 0; z < this.nz; z++) out[z] += v[z] * share;
    }
  }

  /** 重新计算各分区的需求、供给、稀缺度和价格 */
  update(sim: DeliverySim, c: CostCtx): void {
    const { o, nz } = this;
    const of = sim.w.zones.plan.ofNode, now = sim.eng.now;
    this.forecast(now, this.demand);
    this.supply.fill(0);
    for (const r of sim.riders) {
      if (!sim.canTake(r)) continue;
      if (r.plan.length === 0) {
        // 空闲的算在所在分区；空驶转移中的算在目的地
        const node = r.state === CS.REPOSITION && r.trip ? tripDest(r.trip) : r.node;
        this.supply[of[node]]++;
        continue;
      }
      this.ff.length = 0;
      for (const s of r.plan) this.ff.push(s.ff ?? 0);
      const end = planTimes(r.plan, this.ff, sim.headArrival(r), c, this.arr, this.lv);
      if (end <= now + o.look_s) this.supply[of[stopNode(r.plan[r.plan.length - 1])]]++;
    }
    const c0 = o.look_s / o.cycle_s;
    for (let z = 0; z < nz; z++) {
      let d = this.demand[z], s = this.supply[z];
      for (const y of this.nbr[z]) { d += o.nbr_weight * this.demand[y]; s += o.nbr_weight * this.supply[y]; }
      const sig = Math.min(1, Math.max(0, (d - s * c0) / Math.max(d, 1)));
      this.sigma[z] = sig; this.lam[z] = o.lambda_max * sig;
      this.gap[z] = this.demand[z] - this.supply[z] * c0;
    }
  }

  lambdaAt(sim: DeliverySim, node: number): number { return this.lam[sim.w.zones.plan.ofNode[node]]; }

  /** 把富余分区的空闲骑手调往一圈以内缺口最大的分区。返回调出的人数 */
  guide(sim: DeliverySim): number {
    const hot = this.env.hotNode;
    this.lastMoved = 0;
    if (!hot) return 0;
    const { o, nz } = this;
    const of = sim.w.zones.plan.ofNode, c0 = o.look_s / o.cycle_s;
    const idle: Rider[][] = Array.from({ length: nz }, () => []);
    for (const r of sim.riders) if (r.online && r.state === CS.IDLE && r.plan.length === 0) idle[of[r.node]].push(r);
    for (let z = 0; z < nz; z++) {
      // 富余的人数：供给超出需求的部分折成人数，再留下 guide_keep 个
      let spare = Math.min(idle[z].length, Math.floor(-this.gap[z] / c0) - o.guide_keep);
      let k = 0;
      while (spare > 0) {
        let best = -1, bg = 0;
        for (const y of this.nbr[z]) if (hot[y] >= 0 && this.gap[y] > bg) { bg = this.gap[y]; best = y; }
        if (best < 0) break;
        const r = idle[z][k++];
        if (hot[best] !== r.node && sim.reposition(r, hot[best])) {
          this.gap[z] += c0; this.gap[best] -= c0;
          this.lastMoved++;
        }
        spare--;
      }
    }
    return this.lastMoved;
  }
}
