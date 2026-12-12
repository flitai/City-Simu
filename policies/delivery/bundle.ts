// 并单：等着的订单按"合送相对分送的收益"两两排序，贪心结成束（至多三单）。
// 模型见 docs/dispatch/30-delivery-design.md 第 3.4 节。
//
// 分送的基准是一个假想骑手在出餐估计时刻正好到店、取了直接送。合送是一个假想骑手从先取的那家店开始，
// 取完再送。收益 = λ × 省下的骑手时间 − 顾客多等的时间 − 超时权重 × 新增的超时。
import { BIKE, routeTime, type Search } from '../../sim-core/routing.ts';
import { PICK, DROP, type Order, type Stop } from '../../sim-core/delivery.ts';
import { bestSequence, estReady, planTimes, type CostCtx } from './common.ts';

export interface BundleOpts {
  /** 筛选：两家店、两个顾客的直线距离上限（米），估计出餐时刻之差的上限（秒） */
  bundle_store_m: number;
  bundle_cust_m: number;
  bundle_ready_s: number;
  /** 骑手去一家店的典型空驶时间 τ_0，秒 */
  deadhead_s: number;
  /** 一束最多几单 */
  bundle_max: number;
}
export const BUNDLE_DEFAULT: BundleOpts = { bundle_store_m: 600, bundle_cust_m: 2000, bundle_ready_s: 480, deadhead_s: 240, bundle_max: 3 };

/** 节点对之间的自由流骑行时间，带缓存。路网双向，时间与方向无关 */
export class PairTimes {
  private m = new Map<number, number>();
  constructor(private search: Search, private n: number) {}
  clear(): void { this.m.clear(); }
  get = (a: number, b: number): number => {
    if (a === b) return 0;
    const k = a < b ? a * this.n + b : b * this.n + a;
    let v = this.m.get(k);
    if (v === undefined) {
      const r = this.search.route(a, b, BIKE);
      v = r ? routeTime(r) : Infinity;
      this.m.set(k, v);
    }
    return v;
  };
}

/** 一束订单。单个订单也是一束 */
export interface Unit {
  /** 束里的订单，按束内取餐的先后 */
  orders: Order[];
  /** 假想骑手的站点顺序，含各站的 ff */
  seq: Stop[];
  /** 假想骑手下各订单的送达时刻（与 orders 同序）和骑手用时 */
  deliver: number[];
  riderTime: number;
  /** 相对拆开的收益；单个订单为 0 */
  gain: number;
}

const late = (t: number, o: Order, c: CostCtx) => Math.max(0, t - (o.due - c.dueBuf));

/** 单个订单由假想骑手分送：送达时刻和骑手用时 */
export function soloUnit(o: Order, c: CostCtx, tau0: number): Unit {
  const leg = c.pickup_s + o.directT * c.scale + c.dropoff_s;
  return {
    orders: [o], seq: [{ o, kind: PICK, ff: 0 }, { o, kind: DROP, ff: o.directT }],
    deliver: [Math.max(c.now, estReady(o, c)) + leg], riderTime: tau0 + leg, gain: 0,
  };
}

const arr: number[] = [], lv: number[] = [];
/** 按给定的站点顺序推演假想骑手（此刻到第一家店，等到出餐），填出 Unit 的 deliver 和 riderTime */
function evalSeq(orders: Order[], seq: Stop[], c: CostCtx, tau0: number): { deliver: number[]; riderTime: number } {
  const ff = seq.map((s) => s.ff ?? 0);
  const end = planTimes(seq, ff, c.now, c, arr, lv);
  const deliver = orders.map((o) => lv[seq.findIndex((s) => s.o === o && s.kind === DROP)]);
  return { deliver, riderTime: tau0 + end - Math.max(c.now, estReady(seq[0].o, c)) };
}

/**
 * 两单合送的最优顺序和收益。只考虑"取完两单再开始送"的 4 种顺序。
 * lam 给出骑手时间的价格，按先取的那一单取值（分区定价时就是第一家店所在分区的价格）。
 * 返回的 Unit 的 gain 可能不为正，调用方判断。任何一段不可达时返回 null。
 */
export function pairUnit(a: Order, b: Order, lam: (o: Order) => number, c: CostCtx, time: (x: number, y: number) => number, tau0: number): Unit | null {
  const sa = soloUnit(a, c, tau0), sb = soloUnit(b, c, tau0);
  let best: Unit | null = null;
  for (const [x, y] of [[a, b], [b, a]] as [Order, Order][]) {
    const lambda = lam(x);
    for (const [u, v] of [[a, b], [b, a]] as [Order, Order][]) {
      const f1 = time(x.o, y.o), f2 = time(y.o, u.d), f3 = time(u.d, v.d);
      if (f1 === Infinity || f2 === Infinity || f3 === Infinity) continue;
      const seq: Stop[] = [{ o: x, kind: PICK, ff: 0 }, { o: y, kind: PICK, ff: f1 }, { o: u, kind: DROP, ff: f2 }, { o: v, kind: DROP, ff: f3 }];
      const orders = [x, y];
      const e = evalSeq(orders, seq, c, tau0);
      const ta = e.deliver[x === a ? 0 : 1], tb = e.deliver[x === a ? 1 : 0];
      const gain = lambda * (sa.riderTime + sb.riderTime - e.riderTime)
        - (ta - sa.deliver[0]) - (tb - sb.deliver[0])
        - c.lateW * (late(ta, a, c) + late(tb, b, c) - late(sa.deliver[0], a, c) - late(sb.deliver[0], b, c));
      if (!best || gain > best.gain) best = { orders, seq, deliver: e.deliver, riderTime: e.riderTime, gain };
    }
  }
  return best;
}

/**
 * 在两单束 u 上加第三单 k：三单的最优顺序（枚举全部合法顺序）相对"两单束 + 第三单分送"的收益。
 * 不可行返回 null。
 */
export function tripleUnit(u: Unit, k: Order, lam: (o: Order) => number, c: CostCtx, time: (x: number, y: number) => number, tau0: number, cap: number): Unit | null {
  const sk = soloUnit(k, c, tau0);
  // 价格取两单束第一家店的
  const lambda = lam(u.orders[0]);
  const stops: Stop[] = [...u.orders, k].flatMap((o): Stop[] => [{ o, kind: PICK }, { o, kind: DROP }]);
  // 假想骑手此刻就在第一家店：出发节点记为 -1，到任何站的时间为 0
  const t = (x: number, y: number) => (x < 0 ? 0 : time(x, y));
  const saved = c.durW;
  c.durW = lambda;
  const got = bestSequence(stops, t, c, { keepHead: false, t0: c.now, node: -1 }, 0, cap);
  c.durW = saved;
  if (!got) return null;
  got.stops[0].ff = 0;
  const orders: Order[] = [];
  for (const s of got.stops) if (s.kind === PICK) orders.push(s.o);
  const e = evalSeq(orders, got.stops, c, tau0);
  let dT = 0, dLate = 0;
  orders.forEach((o, i) => {
    const j = u.orders.indexOf(o);
    const prev = j >= 0 ? u.deliver[j] : sk.deliver[0];
    dT += e.deliver[i] - prev;
    dLate += late(e.deliver[i], o, c) - late(prev, o, c);
  });
  const gain = lambda * (u.riderTime + sk.riderTime - e.riderTime) - dT - c.lateW * dLate;
  return { orders, seq: got.stops, deliver: e.deliver, riderTime: e.riderTime, gain: u.gain + gain };
}

/**
 * 把一批订单划分成束。lam 给出各订单门店处的骑手时间价格；两单的价格都不为正时这一对不并。
 * 返回的束按束里最小的订单编号升序。xy 给出节点的平面坐标（米），用于筛选。
 */
export function formBundles(orders: Order[], lam: (o: Order) => number, c: CostCtx, time: (x: number, y: number) => number, o: BundleOpts, x: ArrayLike<number>, y: ArrayLike<number>, cap: number): Unit[] {
  const n = orders.length;
  const units: Unit[] = [];
  const inUnit = new Int32Array(n).fill(-1);
  if (o.bundle_max >= 2 && n >= 2) {
    const d = (p: number, q: number) => Math.hypot(x[p] - x[q], y[p] - y[q]);
    const est = orders.map((q) => estReady(q, c));
    const price = orders.map(lam);
    const pairs: { i: number; j: number; u: Unit }[] = [];
    const pairGain = new Map<number, number>();
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      const a = orders[i], b = orders[j];
      if (!(price[i] > 0) && !(price[j] > 0)) continue;
      if (Math.abs(est[i] - est[j]) > o.bundle_ready_s) continue;
      if (d(a.o, b.o) > o.bundle_store_m || d(a.d, b.d) > o.bundle_cust_m) continue;
      const u = pairUnit(a, b, lam, c, time, o.deadhead_s);
      if (u && u.gain > 0) { pairs.push({ i, j, u }); pairGain.set(i * n + j, u.gain); }
    }
    pairs.sort((p, q) => q.u.gain - p.u.gain || p.i - q.i || p.j - q.j);
    const members: number[][] = [];
    for (const p of pairs) {
      if (inUnit[p.i] >= 0 || inUnit[p.j] >= 0) continue;
      inUnit[p.i] = inUnit[p.j] = units.length;
      units.push(p.u); members.push([p.i, p.j]);
    }
    if (o.bundle_max >= 3) {
      const ok = (i: number, j: number) => pairGain.has(i < j ? i * n + j : j * n + i);
      for (let ui = 0; ui < members.length; ui++) {
        const [i, j] = members[ui];
        let best: Unit | null = null, bk = -1;
        for (let k = 0; k < n; k++) {
          if (inUnit[k] >= 0 || !ok(i, k) || !ok(j, k)) continue;
          const t3 = tripleUnit(units[ui], orders[k], lam, c, time, o.deadhead_s, cap);
          if (t3 && t3.gain > units[ui].gain && (!best || t3.gain > best.gain)) { best = t3; bk = k; }
        }
        if (best) { units[ui] = best; inUnit[bk] = ui; members[ui].push(bk); }
      }
    }
  }
  for (let i = 0; i < n; i++) if (inUnit[i] < 0) units.push(soloUnit(orders[i], c, o.deadhead_s));
  const minId = (u: Unit) => u.orders.reduce((m, q) => Math.min(m, q.id), Infinity);
  return units.sort((p, q) => minId(p) - minId(q));
}
