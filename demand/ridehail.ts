// 网约车需求生成：出行目的 × 日内曲线 × 引力模型 × 考克斯到达过程。
// 模型说明和参数取值依据见 docs/dispatch/10-demand-design.md。
import type { World } from '../sim-core/world.ts';
import { Rng, cumulative } from '../sim-core/rng.ts';
import type { ZoneFeatures } from './features.ts';

/** 起讫点类型：H 居住，W 就业，L 休闲，U 枢纽，A 任意（三者平均） */
export type Place = 'H' | 'W' | 'L' | 'U' | 'A';

export interface Purpose {
  name: string;
  /** 占全日订单的份额，各目的之和为 1 */
  share: number;
  from: Place;
  to: Place;
  /** 日内时变曲线：若干个按 24 小时回绕的正态分量 [中心（小时）, 标准差（小时）, 权重] */
  profile: [number, number, number][];
}
export interface Hub { name: string; lon: number; lat: number; weight: number; note?: string }

export interface RideDemandParams {
  /** 一个标准工作日的期望订单数 */
  orders_per_day: number;
  purposes: Purpose[];
  hubs: Hub[];
  /**
   * 距离衰减，d 为起讫点直线距离（米）：
   *   planar 为真：f(d) = exp(-d/d0) ÷ d × (1 - exp(-(d/d_min)^2))
   *   planar 为假：f(d) = exp(-d/d0) × (1 - exp(-(d/d_min)^2))
   * 平面上距离 d 处的候选终点数量大致与 d 成正比，所以要让"出行距离的分布"呈指数形式，核函数里要除以 d。
   * 最后一项压低过短的行程。
   */
  deterrence: { d0_m: number; d_min_m: number; planar: boolean };
  /** 潮汐强度 0 到 1：1 表示通勤的起点完全按居住强度、终点完全按就业强度；0 表示两端都用二者的平均，没有方向性 */
  tidal: number;
  /** 逐日水平因子的变异系数 */
  day_level_cv: number;
  /** 规划分区随机因子的变异系数，以及相邻 15 分钟之间的自相关系数 */
  zone_noise_cv: number;
  zone_noise_rho: number;
  /** 乘客等待派单的耐心（秒）：对数正态的均值和变异系数 */
  patience_mean_s: number;
  patience_cv: number;
}

export interface RideRequest {
  id: number;
  /** 下单时刻，秒 */
  t: number;
  /** 起点、终点节点 */
  o: number;
  d: number;
  /** 等待派单的耐心，秒 */
  patience: number;
  /** 出行目的在 params.purposes 里的下标 */
  purpose: number;
}

export const BIN_S = 900;
export const BINS_PER_DAY = 96;

/** 把日内曲线离散到 96 个 15 分钟时段，总和为 1 */
export function profileBins(profile: [number, number, number][]): Float64Array {
  const out = new Float64Array(BINS_PER_DAY);
  let sum = 0;
  for (let b = 0; b < BINS_PER_DAY; b++) {
    const h = (b + 0.5) / 4;
    let v = 0;
    for (const [mu, sd, wt] of profile) {
      for (const shift of [-24, 0, 24]) { const z = (h - mu + shift) / sd; v += (wt / sd) * Math.exp(-0.5 * z * z); }
    }
    out[b] = v; sum += v;
  }
  for (let b = 0; b < BINS_PER_DAY; b++) out[b] /= sum;
  return out;
}

export class RideDemandModel {
  readonly profiles: Float64Array[];
  /** 各类地点在需求分区上的权重（总和为 1） */
  private placeW: Record<Exclude<Place, 'U'>, Float64Array>;
  readonly hubNodes: number[];
  private hubCum: Float64Array;

  constructor(readonly w: World, readonly f: ZoneFeatures, readonly p: RideDemandParams) {
    const s = p.purposes.reduce((a, x) => a + x.share, 0);
    if (Math.abs(s - 1) > 1e-6) throw new Error(`出行目的份额之和应为 1，现在是 ${s}`);
    this.profiles = p.purposes.map((x) => profileBins(x.profile));
    const n = w.zones.demand.count;
    const any = new Float64Array(n), mid = new Float64Array(n);
    for (let i = 0; i < n; i++) { any[i] = (f.resid[i] + f.work[i] + f.leisure[i]) / 3; mid[i] = (f.resid[i] + f.work[i]) / 2; }
    // 潮汐强度：通勤两端在"纯居住/纯就业"和"二者平均"之间插值
    const tau = p.tidal;
    const H = Float64Array.from(f.resid, (v, i) => tau * v + (1 - tau) * mid[i]);
    const W = Float64Array.from(f.work, (v, i) => tau * v + (1 - tau) * mid[i]);
    this.placeW = { H, W, L: f.leisure, A: any };
    this.hubNodes = p.hubs.map((h) => { const [x, y] = w.graph.proj.toXY(h.lon, h.lat); return w.router.nearestMain(x, y); });
    this.hubCum = cumulative(p.hubs.map((h) => h.weight));
  }

  /** 地点类型在各需求分区上的权重 */
  weights(place: Exclude<Place, 'U'>): Float64Array { return this.placeW[place]; }

  /** 全日期望订单数在 (时段, 目的) 上的分解，不含随机因子 */
  expectedCount(bin: number, purpose: number): number {
    return this.p.orders_per_day * this.p.purposes[purpose].share * this.profiles[purpose][bin % BINS_PER_DAY];
  }

  private originCache = new Map<number, Float64Array>();
  /**
   * 各规划分区在第 bin 个 15 分钟时段的期望下单数（按起点计），不含随机因子。
   * 相当于"历史平均"水平的需求预测：知道时变曲线和空间分布，不知道当天的逐日因子和分区随机因子。
   */
  expectedOrigins(bin: number): Float64Array {
    const b = ((bin % BINS_PER_DAY) + BINS_PER_DAY) % BINS_PER_DAY;
    let out = this.originCache.get(b);
    if (out) return out;
    const { w, p } = this;
    const d2p = w.zones.demandToPlan, nz = w.zones.demand.count;
    out = new Float64Array(w.zones.plan.count);
    const hubW = p.hubs.reduce((a, h) => a + h.weight, 0);
    for (let k = 0; k < p.purposes.length; k++) {
      const pu = p.purposes[k], base = p.orders_per_day * pu.share * this.profiles[k][b];
      if (pu.from === 'U') {
        if (hubW > 0) for (let h = 0; h < this.hubNodes.length; h++) out[w.zones.plan.ofNode[this.hubNodes[h]]] += (base * p.hubs[h].weight) / hubW;
      } else {
        const pw = this.placeW[pu.from];
        for (let i = 0; i < nz; i++) out[d2p[i]] += base * pw[i];
      }
    }
    this.originCache.set(b, out);
    return out;
  }

  private pickNode(cell: number, rng: Rng): number {
    const nodes = this.w.zones.demand.nodes[cell];
    return nodes[rng.int(nodes.length)];
  }
  private deter(d: number): number {
    const { d0_m, d_min_m, planar } = this.p.deterrence;
    const r = d / d_min_m;
    const f = Math.exp(-d / d0_m) * (1 - Math.exp(-r * r));
    return planar ? f / Math.max(d, 50) : f;
  }

  /**
   * 生成 [tStart, tEnd) 内的全部订单，按下单时刻排序。
   * rng 应是按"需求"标签派生的子流，这样订单不受策略影响。
   */
  generate(tStart: number, tEnd: number, rng: Rng): RideRequest[] {
    const { w, p } = this;
    const zd = w.zones.demand, nz = zd.count, d2p = w.zones.demandToPlan, np = w.zones.plan.count;
    const x = w.router.x, y = w.router.y;
    const out: RideRequest[] = [];
    // 分区随机因子：对数尺度上的一阶自回归，平稳分布是均值为 1、变异系数为 zone_noise_cv 的对数正态
    const s2 = Math.log(1 + p.zone_noise_cv ** 2), sd = Math.sqrt(s2), rho = p.zone_noise_rho;
    const zx = new Float64Array(np), zm = new Float64Array(np).fill(1);
    if (sd > 0) for (let i = 0; i < np; i++) zx[i] = sd * rng.normal();
    // 距离衰减的上界，用于拒绝采样
    let fmax = 0;
    for (let d = 100; d < 60000; d += 100) fmax = Math.max(fmax, this.deter(d));
    const destCum: Partial<Record<Place, Float64Array>> = {};
    for (const k of ['H', 'W', 'L', 'A'] as const) destCum[k] = cumulative(this.placeW[k]);
    const ow = new Float64Array(nz);

    let dayFactor = 1, day = -1;
    const b0 = Math.floor(tStart / BIN_S), b1 = Math.ceil(tEnd / BIN_S);
    for (let b = b0; b < b1; b++) {
      const d = Math.floor((b * BIN_S) / 86400);
      if (d !== day) { day = d; dayFactor = p.day_level_cv > 0 ? rng.lognormalMeanCv(1, p.day_level_cv) : 1; }
      if (sd > 0) for (let i = 0; i < np; i++) {
        if (b > b0) zx[i] = rho * zx[i] + Math.sqrt(1 - rho * rho) * sd * rng.normal();
        zm[i] = Math.exp(zx[i] - s2 / 2);
      }
      const bin = ((b % BINS_PER_DAY) + BINS_PER_DAY) % BINS_PER_DAY;
      for (let k = 0; k < p.purposes.length; k++) {
        const pu = p.purposes[k];
        const base = p.orders_per_day * pu.share * this.profiles[k][bin] * dayFactor;
        if (base <= 0) continue;
        let oc: Float64Array | null = null, lambda = base;
        if (pu.from === 'U') {
          // 枢纽发出的订单：强度随枢纽所在规划分区的随机因子变化
          let s = 0, s0 = 0;
          for (let h = 0; h < this.hubNodes.length; h++) { const wt = p.hubs[h].weight; s0 += wt; s += wt * zm[w.zones.plan.ofNode[this.hubNodes[h]]]; }
          lambda = base * (s0 > 0 ? s / s0 : 0);
        } else {
          const base_w = this.placeW[pu.from];
          let s = 0;
          for (let i = 0; i < nz; i++) { const v = base_w[i] * zm[d2p[i]]; ow[i] = v; s += v; }
          lambda = base * s; // base_w 的总和为 1，所以 s 就是随机因子的加权平均
          oc = cumulative(ow);
        }
        const n = rng.poisson(lambda);
        for (let c = 0; c < n; c++) {
          let o: number;
          if (oc) o = this.pickNode(rng.pickCum(oc), rng);
          else {
            // 按"权重 × 随机因子"抽枢纽
            let acc = 0, tot = 0;
            for (let h = 0; h < this.hubNodes.length; h++) tot += p.hubs[h].weight * zm[w.zones.plan.ofNode[this.hubNodes[h]]];
            const r = rng.next() * tot; o = this.hubNodes[this.hubNodes.length - 1];
            for (let h = 0; h < this.hubNodes.length; h++) { acc += p.hubs[h].weight * zm[w.zones.plan.ofNode[this.hubNodes[h]]]; if (acc > r) { o = this.hubNodes[h]; break; } }
          }
          // 终点：先按吸引权重抽候选，再按距离衰减接受或拒绝
          let dn = -1;
          for (let tries = 0; tries < 400; tries++) {
            const cand = pu.to === 'U' ? this.hubNodes[rng.pickCum(this.hubCum)] : this.pickNode(rng.pickCum(destCum[pu.to]!), rng);
            if (cand === o) continue;
            const dist = Math.hypot(x[cand] - x[o], y[cand] - y[o]);
            if (rng.next() * fmax < this.deter(dist)) { dn = cand; break; }
            if (tries === 399) dn = cand;
          }
          if (dn < 0) continue;
          out.push({
            id: 0, t: (b + rng.next()) * BIN_S, o, d: dn, purpose: k,
            patience: p.patience_cv > 0 ? rng.lognormalMeanCv(p.patience_mean_s, p.patience_cv) : p.patience_mean_s,
          });
        }
      }
    }
    const res = out.filter((r) => r.t >= tStart && r.t < tEnd).sort((a, b) => a.t - b.t);
    res.forEach((r, i) => { r.id = i; });
    return res;
  }
}
