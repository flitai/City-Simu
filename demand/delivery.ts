// 外卖需求生成：门店（OSM 兴趣点 + 按用地补采样）、订单到达、顾客位置、出餐时间、承诺时间。
// 模型说明和参数取值依据见 docs/dispatch/10-demand-design.md。
import type { World } from '../sim-core/world.ts';
import { Rng, cumulative } from '../sim-core/rng.ts';
import type { LanduseFile, ZoneFeatures } from './features.ts';
import { BIN_S, BINS_PER_DAY, profileBins } from './ridehail.ts';

export interface StoreCategory {
  /** 归入这一品类的兴趣点类别 */
  kinds: string[];
  /** 单店相对单量（与品类无关的门店热度再乘上它） */
  rate: number;
  /** 日内时变曲线，写法同网约车出行目的 */
  profile: [number, number, number][];
  /** 出餐（或拣货）时间的均值（秒）和门店之间的变异系数 */
  prep_mean_s: number;
  prep_store_cv: number;
}

export interface DeliveryDemandParams {
  /** 一个标准日的期望订单数 */
  orders_per_day: number;
  categories: Record<string, StoreCategory>;
  /** 补采样的门店数。OSM 兴趣点在北京集中在少数区域，按"居住 + 就业"强度补采样以冲淡偏差 */
  synthetic_stores: number;
  /** 补采样门店的品类构成（品类名 → 份额） */
  synthetic_mix: Record<string, number>;
  /** 补采样位置的权重里就业强度所占份额，其余为居住强度 */
  synthetic_work_share: number;
  /** 门店热度的变异系数（对数正态，重尾） */
  popularity_cv: number;
  /** 顾客位置：按 exp(-d/d0) 衰减，只取直线距离在 [d_min, d_max] 内的 */
  distance: { d0_m: number; d_min_m: number; d_max_m: number };
  /** 24 个小时各自的"顾客在就业地"份额，其余在居住地 */
  work_share_by_hour: number[];
  /** 实际出餐时间 = 估计值 × 对数正态噪声，这是噪声的变异系数。派单方只看到估计值 */
  prep_noise_cv: number;
  /** 承诺时长（秒）= max(min_s, base_s + 出餐估计 + per_km_s × 直线公里数) */
  promise: { min_s: number; base_s: number; per_km_s: number };
  day_level_cv: number;
  zone_noise_cv: number;
  zone_noise_rho: number;
}

export interface Store {
  id: number;
  node: number;
  lon: number;
  lat: number;
  name: string;
  /** 兴趣点类别，如 restaurant */
  kind: string;
  /** 品类名，即 params.categories 的键 */
  category: string;
  source: 'osm' | 'synthetic';
  /** 相对单量权重（已含品类系数和门店热度） */
  weight: number;
  /** 本店的出餐时间均值，秒 */
  prepMean: number;
}

export interface DeliveryOrder {
  id: number;
  /** 下单时刻 */
  t: number;
  store: number;
  /** 取餐节点（门店）和送达节点（顾客） */
  o: number;
  d: number;
  /** 派单方看到的出餐时刻估计，以及实际出餐时刻 */
  readyEst: number;
  ready: number;
  /** 承诺送达时刻 */
  due: number;
}

/** 生成门店。门店属于场景，不随运行种子变化，所以 rng 应由场景的固定种子派生 */
export function buildStores(w: World, lu: LanduseFile, f: ZoneFeatures, p: DeliveryDemandParams, rng: Rng): Store[] {
  const kindToCat = new Map<string, string>();
  for (const [cat, c] of Object.entries(p.categories)) for (const k of c.kinds) kindToCat.set(k, cat);
  const stores: Store[] = [];
  const add = (lon: number, lat: number, node: number, name: string, kind: string, category: string, source: 'osm' | 'synthetic') => {
    const c = p.categories[category];
    stores.push({
      id: stores.length, node, lon, lat, name, kind, category, source,
      weight: c.rate * rng.lognormalMeanCv(1, p.popularity_cv),
      prepMean: c.prep_store_cv > 0 ? rng.lognormalMeanCv(c.prep_mean_s, c.prep_store_cv) : c.prep_mean_s,
    });
  };
  for (const poi of lu.pois) {
    const cat = kindToCat.get(poi.kind);
    if (!cat) continue;
    const [x, y] = w.graph.proj.toXY(poi.lon, poi.lat);
    add(poi.lon, poi.lat, w.router.nearestMain(x, y), poi.name, poi.kind, cat, 'osm');
  }
  if (p.synthetic_stores > 0) {
    const zd = w.zones.demand;
    const cum = cumulative(Float64Array.from(f.resid, (v, i) => (1 - p.synthetic_work_share) * v + p.synthetic_work_share * f.work[i]));
    const cats = Object.keys(p.synthetic_mix), catCum = cumulative(cats.map((c) => p.synthetic_mix[c]));
    for (let i = 0; i < p.synthetic_stores; i++) {
      const cell = rng.pickCum(cum);
      const nodes = zd.nodes[cell];
      const node = nodes[rng.int(nodes.length)];
      const cat = cats[rng.pickCum(catCum)];
      add(w.graph.lon[node], w.graph.lat[node], node, '', p.categories[cat].kinds[0], cat, 'synthetic');
    }
  }
  return stores;
}

export class DeliveryDemandModel {
  private profiles = new Map<string, Float64Array>();
  /** 门店所在需求分区周围的候选顾客分区及其中心到门店的距离，按门店缓存 */
  private near = new Map<number, { cells: number[]; dist: number[] }>();

  constructor(readonly w: World, readonly f: ZoneFeatures, readonly stores: Store[], readonly p: DeliveryDemandParams) {
    for (const [cat, c] of Object.entries(p.categories)) this.profiles.set(cat, profileBins(c.profile));
    if (p.work_share_by_hour.length !== 24) throw new Error('work_share_by_hour 必须有 24 项');
  }

  private nearCells(s: Store): { cells: number[]; dist: number[] } {
    let v = this.near.get(s.id);
    if (v) return v;
    const zd = this.w.zones.demand, x = this.w.router.x, y = this.w.router.y;
    // 分辨率 8 的单元中心间距约 0.92 公里，取够覆盖 d_max 的圈数
    const k = Math.ceil(this.p.distance.d_max_m / 800) + 1;
    const cells: number[] = [], dist: number[] = [];
    for (const c of zd.ring(zd.ofNode[s.node], k)) {
      const d = Math.hypot(x[zd.rep[c]] - x[s.node], y[zd.rep[c]] - y[s.node]);
      if (d <= this.p.distance.d_max_m + 600) { cells.push(c); dist.push(d); }
    }
    v = { cells, dist };
    this.near.set(s.id, v);
    return v;
  }

  private zoneCache = new Map<number, Float64Array>();
  /**
   * 各规划分区在第 bin 个 15 分钟时段的期望下单数（按门店所在分区计），不含随机因子。
   * 相当于"历史平均"水平的需求预测，与网约车的 expectedOrigins 是同一种信息。
   */
  expectedByZone(bin: number): Float64Array {
    const b = ((bin % BINS_PER_DAY) + BINS_PER_DAY) % BINS_PER_DAY;
    let out = this.zoneCache.get(b);
    if (out) return out;
    const { w, p, stores } = this;
    out = new Float64Array(w.zones.plan.count);
    const wsum = stores.reduce((a, s) => a + s.weight, 0);
    for (const s of stores) out[w.zones.plan.ofNode[s.node]] += (s.weight / wsum) * this.profiles.get(s.category)![b] * p.orders_per_day;
    this.zoneCache.set(b, out);
    return out;
  }

  generate(tStart: number, tEnd: number, rng: Rng): DeliveryOrder[] {
    const { w, p, stores, f } = this;
    const zd = w.zones.demand, np = w.zones.plan.count;
    const x = w.router.x, y = w.router.y;
    const out: DeliveryOrder[] = [];
    const s2 = Math.log(1 + p.zone_noise_cv ** 2), sd = Math.sqrt(s2), rho = p.zone_noise_rho;
    const zx = new Float64Array(np), zm = new Float64Array(np).fill(1);
    if (sd > 0) for (let i = 0; i < np; i++) zx[i] = sd * rng.normal();
    // 各门店一天的期望单量：把 orders_per_day 按权重分给门店
    const wsum = stores.reduce((a, s) => a + s.weight, 0);
    const storePlan = Int32Array.from(stores, (s) => w.zones.plan.ofNode[s.node]);
    const sw = new Float64Array(stores.length);
    const { d0_m, d_min_m, d_max_m } = p.distance;
    const cw: number[] = [];

    let dayFactor = 1, day = -1;
    const b0 = Math.floor(tStart / BIN_S), b1 = Math.ceil(tEnd / BIN_S);
    for (let b = b0; b < b1; b++) {
      const dd = Math.floor((b * BIN_S) / 86400);
      if (dd !== day) { day = dd; dayFactor = p.day_level_cv > 0 ? rng.lognormalMeanCv(1, p.day_level_cv) : 1; }
      if (sd > 0) for (let i = 0; i < np; i++) {
        if (b > b0) zx[i] = rho * zx[i] + Math.sqrt(1 - rho * rho) * sd * rng.normal();
        zm[i] = Math.exp(zx[i] - s2 / 2);
      }
      const bin = ((b % BINS_PER_DAY) + BINS_PER_DAY) % BINS_PER_DAY;
      const hour = Math.floor(bin / 4);
      const ws = p.work_share_by_hour[hour];
      let lambda = 0;
      for (let i = 0; i < stores.length; i++) {
        const s = stores[i];
        const v = (s.weight / wsum) * this.profiles.get(s.category)![bin] * zm[storePlan[i]];
        sw[i] = v; lambda += v;
      }
      lambda *= p.orders_per_day * dayFactor;
      const n = rng.poisson(lambda);
      if (n === 0) continue;
      const scum = cumulative(sw);
      for (let c = 0; c < n; c++) {
        const s = stores[rng.pickCum(scum)];
        // 顾客所在分区：候选分区按"活动强度 × 距离衰减"加权
        const nc = this.nearCells(s);
        cw.length = 0;
        let acc = 0;
        for (let i = 0; i < nc.cells.length; i++) {
          const z = nc.cells[i];
          acc += (ws * f.work[z] + (1 - ws) * f.resid[z]) * Math.exp(-nc.dist[i] / d0_m);
          cw.push(acc);
        }
        if (acc <= 0) continue;
        let dn = -1, dist = 0;
        for (let tries = 0; tries < 30; tries++) {
          const nodes = zd.nodes[nc.cells[rng.pickCum(cw)]];
          const cand = nodes[rng.int(nodes.length)];
          dist = Math.hypot(x[cand] - x[s.node], y[cand] - y[s.node]);
          if (cand !== s.node && dist >= d_min_m && dist <= d_max_m) { dn = cand; break; }
        }
        if (dn < 0) continue;
        const t = (b + rng.next()) * BIN_S;
        const prepEst = s.prepMean;
        const prep = p.prep_noise_cv > 0 ? prepEst * rng.lognormalMeanCv(1, p.prep_noise_cv) : prepEst;
        const promise = Math.max(p.promise.min_s, p.promise.base_s + prepEst + (p.promise.per_km_s * dist) / 1000);
        out.push({ id: 0, t, store: s.id, o: s.node, d: dn, readyEst: t + prepEst, ready: t + prep, due: t + promise });
      }
    }
    const res = out.filter((r) => r.t >= tStart && r.t < tEnd).sort((a, b) => a.t - b.t);
    res.forEach((r, i) => { r.id = i; });
    return res;
  }
}
