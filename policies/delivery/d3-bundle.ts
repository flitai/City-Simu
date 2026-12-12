// D3、D4、D5 的公共骨架。模型见 docs/dispatch/30-delivery-design.md 第 3 节。
//   D3 = D2 + 并单（邻店候选、订单成束）+ 随运力变化的骑手时间价格 + 多轮匹配 + 中选计划重排
//   D4 = D3 + 延迟承诺 + 时间缓冲
//   D5 = D4 + 按分区的骑手时间价格 + 空闲引导
// 各机制都有开关，消融实验用。
import { BIKE, type Search } from '../../sim-core/routing.ts';
import { stopNode, type DeliveryPolicy, type DeliverySim, type Order, type Rider, type Stop } from '../../sim-core/delivery.ts';
import { maxWeightMatching, type Edge } from '../solvers/assignment.ts';
import { D_DEFAULT, RiderIndex, bestInsertion, bestSequence, costCtx, currentCost, insertFixedHead, planCost, type CostCtx, type DOpts, type Insertion } from './common.ts';
import { BUNDLE_DEFAULT, PairTimes, formBundles, soloUnit, type BundleOpts, type Unit } from './bundle.ts';
import { holdUntil, type CommitOpts } from './d4-commit.ts';
import { ZonePrice, type ZoneOpts } from './d5-value.ts';
import type { DeliveryEnv } from './env.ts';

export interface AdvOpts extends DOpts, BundleOpts, CommitOpts, ZoneOpts {
  batch_s: number;
  /** 骑手时间价格的上限，以及空闲比例低于多少开始计价 */
  lambda_max: number;
  idle_f0: number;
  /** 邻店候选：计划里要去 bundle_store_s（自由流秒）以内的门店取餐的骑手也作候选，最多 bundle_candidates 个 */
  store_candidates: boolean;
  bundle_store_s: number;
  bundle_candidates: number;
  /** 等着的订单先成束 */
  bundles: boolean;
  /** 每批最多做几轮匹配 */
  match_rounds: number;
  /** 中选骑手的计划在第一站之后不超过 resequence_max 站时，枚举顺序重排 */
  resequence: boolean;
  resequence_max: number;
  /** D4：延迟承诺；两个时间缓冲 */
  commit: boolean;
  ready_buffer: number;
  due_buffer_s: number;
  /** D5：按分区定价；空闲引导；两者的刷新周期 */
  zone_price: boolean;
  guide: boolean;
  guide_interval_s: number;
}
export const D3_DEFAULT: AdvOpts = {
  ...D_DEFAULT, ...BUNDLE_DEFAULT, batch_s: 30,
  // 2026-12-12 在训练种子 1001 到 1003 上选定（工作日志）：设计报告的初值是 2 和 0.2
  lambda_max: 1, idle_f0: 0.1,
  store_candidates: true, bundle_store_s: 120, bundle_candidates: 6,
  bundles: true, match_rounds: 3, resequence: true, resequence_max: 6,
  commit: false, commit_slack_s: 60, commit_max_wait_s: 300, ready_buffer: 0, due_buffer_s: 0,
  zone_price: false, guide: false, guide_interval_s: 300, look_s: 1800, nbr_weight: 0.5, cycle_s: 1500, guide_keep: 1,
};
// 2026-12-12 在训练种子上选定（工作日志）：设计报告的初值是余量 60、出餐缓冲 0.15、承诺缓冲 120
export const D4_DEFAULT: AdvOpts = { ...D3_DEFAULT, commit: true, commit_slack_s: 180, ready_buffer: 0, due_buffer_s: 300 };
export const D5_DEFAULT: AdvOpts = { ...D4_DEFAULT, zone_price: true, guide: true };

/** 全局的骑手时间价格：λ = λ_max × max(0, 1 − 空闲比例 ÷ f_0) */
export function globalPrice(sim: DeliverySim, lambdaMax: number, f0: number): number {
  let online = 0, idle = 0;
  for (const r of sim.riders) if (sim.canTake(r)) { online++; if (r.plan.length === 0) idle++; }
  if (online === 0 || f0 <= 0) return 0;
  return lambdaMax * Math.max(0, 1 - idle / online / f0);
}

export interface AdvDiag {
  batches: number;
  /** 成束后整束派出去的次数：两单束、三单束 */
  pairs: number; triples: number;
  /** 靠"邻店候选"进入候选并最终中选的次数 */
  storeWins: number;
  /** 整束找不到骑手、当场拆成单个订单的次数 */
  splits: number;
  /** 重排后代价下降的次数 */
  resequenced: number;
  /** 推迟的次数（订单 × 批） */
  held: number;
  /** 引导调出的骑手人次 */
  guided: number;
  /** 各批价格的累计（全局价格；分区定价时是各分区的平均），用来算平均价格 */
  lambdaSum: number;
}
export type AdvPolicy = DeliveryPolicy & { diag: AdvDiag; zones: ZonePrice | null };

const BIG = 1e6;

export function dAdvanced(name: string, base: AdvOpts, opts: Partial<AdvOpts>, env: DeliveryEnv): AdvPolicy {
  const o: AdvOpts = { ...base, ...opts };
  if ((o.zone_price || o.guide) && !env.storeForecast) throw new Error(`${name} 需要需求预测（DeliveryEnv.storeForecast）`);
  let index!: RiderIndex, pt!: PairTimes;
  const As: Search[] = [], Bs: Search[] = [];
  const cands: Rider[] = [], buf = { ff: [] as number[], seq: [] as Stop[] }, ffBuf: number[] = [];
  const zones = o.zone_price || o.guide ? new ZonePrice(env, o) : null;
  const diag: AdvDiag = { batches: 0, pairs: 0, triples: 0, splits: 0, storeWins: 0, resequenced: 0, held: 0, guided: 0, lambdaSum: 0 };
  /** 各订单被推迟到什么时刻（按订单编号）。到时刻之前，单个成束的订单不参加匹配 */
  let holdT = new Float64Array(1024);
  const guideEvery = Math.max(1, Math.round(o.guide_interval_s / o.batch_s));

  /** 一束订单交给骑手 r 的代价增量和新计划。As[k]、Bs[k] 已对束里第 k 个订单做过有界搜索 */
  const unitInsertion = (sim: DeliverySim, r: Rider, u: Unit, c: CostCtx): Insertion | null => {
    if (u.orders.length === 1) return bestInsertion(sim, r, u.orders[0], As[0], Bs[0], c, o.plan_max, buf);
    let drops = 0;
    for (const s of r.plan) if (s.kind === 1) drops++;
    if (drops + u.orders.length > o.plan_max) return null;
    const cap = sim.p.capacity;
    if (r.plan.length === 0) {
      // 空闲骑手：从他的位置出发，枚举束里各站的全部合法顺序
      const node = sim.posNode(r);
      const got = bestSequence(u.seq, pt.get, c, { keepHead: false, t0: c.now + sim.posDelay(r), node }, 0, cap);
      if (!got) return null;
      got.stops[0].ff = pt.get(node, stopNode(got.stops[0]));
      return { rider: r, cost: got.cost, stops: got.stops };
    }
    // 有单的骑手：按束内取餐的先后逐单做最优插入，后一单插进前一单插入后的计划
    const before = currentCost(sim, r, c, ffBuf), t0 = sim.headArrival(r);
    let plan = r.plan, cost = before;
    for (let k = 0; k < u.orders.length; k++) {
      const x = insertFixedHead(plan, t0, r.load, u.orders[k], As[k], Bs[k], c, cap, buf);
      if (!x) return null;
      plan = x.stops; cost = x.cost;
    }
    return { rider: r, cost: cost - before, stops: plan };
  };

  /** 到达计划第一站的时刻。骑手原本没有计划时，从他的位置出发去第一站 */
  const headTime = (sim: DeliverySim, r: Rider, stops: Stop[], c: CostCtx) =>
    (r.plan.length > 0 ? sim.headArrival(r) : c.now + sim.posDelay(r) + (stops[0].ff ?? 0) * c.scale);

  /** 中选之后重排：第一站（骑手正在执行的）不动，其余枚举 */
  const resequence = (sim: DeliverySim, r: Rider, stops: Stop[], c: CostCtx): Stop[] => {
    if (stops.length < 4 || stops.length - 1 > o.resequence_max) return stops;
    ffBuf.length = 0;
    for (const s of stops) ffBuf.push(s.ff ?? 0);
    const cur = planCost(stops, ffBuf, headTime(sim, r, stops, c), c);
    const fixed = r.plan.length > 0;
    const node = sim.posNode(r);
    const got = bestSequence(stops, pt.get, c, fixed ? { keepHead: true, t0: sim.headArrival(r) } : { keepHead: false, t0: c.now + sim.posDelay(r), node }, r.load, sim.p.capacity);
    if (!got || !(got.cost < cur - 1e-6)) return stops;
    if (!fixed) got.stops[0].ff = pt.get(node, stopNode(got.stops[0]));
    diag.resequenced++;
    return got.stops;
  };

  return {
    name, batchInterval: o.batch_s, diag, zones,
    init(sim) {
      index = new RiderIndex(sim);
      for (let k = 0; k < Math.max(1, o.bundle_max); k++) { As.push(sim.w.router.newSearch()); Bs.push(sim.w.router.newSearch()); }
      pt = new PairTimes(sim.w.router.newSearch(), sim.w.router.n);
      zones?.init(sim);
    },
    onBatch(sim) {
      const c = costCtx(sim, o);
      c.readyBuf = o.ready_buffer; c.dueBuf = o.due_buffer_s;
      const lamG = globalPrice(sim, o.lambda_max, o.idle_f0);
      if (zones && diag.batches % guideEvery === 0) {
        zones.update(sim, c);
        if (o.guide) diag.guided += zones.guide(sim);
      }
      diag.batches++;
      const zp = o.zone_price ? zones : null;
      if (zp) { let s = 0; for (let z = 0; z < zp.nz; z++) s += zp.lam[z]; diag.lambdaSum += s / Math.max(1, zp.nz); } else diag.lambdaSum += lamG;
      if (sim.open.length === 0) return;
      const now = sim.eng.now;
      /** 评估骑手 r 时用的价格：分区定价时取他走完计划时所在的分区 */
      const priceOf = (r: Rider) => (zp ? zp.lambdaAt(sim, r.plan.length ? stopNode(r.plan[r.plan.length - 1]) : sim.posNode(r)) : lamG);
      index.build(false, o.store_candidates);
      pt.clear();
      const held = (id: number) => o.commit && id < holdT.length && holdT[id] > now;
      // 本批处理的订单：按下单先后取，推迟期内的不占 batch_max 的名额（它们只进成束的池子），总数另设上限
      const orders: Order[] = [];
      let active = 0;
      for (const q of sim.open) {
        if (!held(q.id)) { if (active >= o.batch_max) continue; active++; }
        orders.push(q);
        if (orders.length >= 4 * o.batch_max) break;
      }
      // 成束。价格按订单取：全局定价时处处相同，分区定价时取门店所在分区的
      const of = sim.w.zones.plan.ofNode;
      const lamOf = zp ? (q: Order) => zp.lam[of[q.o]] : () => lamG;
      const units: Unit[] = o.bundles
        ? formBundles(orders, lamOf, c, pt.get, o, sim.w.router.x, sim.w.router.y, sim.p.capacity)
        : orders.map((q) => soloUnit(q, c, o.deadhead_s));
      // 还在推迟期内的单个订单不参加匹配（成了束的照常参加）
      let remaining = o.commit ? units.filter((u) => u.orders.length > 1 || !held(u.orders[0].id)) : units;
      const heldRiders = new Set<number>();
      const accept = (r: Rider) => sim.canTake(r) && !heldRiders.has(r.id);
      for (let round = 0; round < o.match_rounds && remaining.length > 0; round++) {
        const edges: Edge[] = [], ins: Insertion[] = [], viaStore: boolean[] = [];
        const col = new Map<number, number>();
        // 整束找不到能接的骑手时（高负载下骑手的空位一次只腾出一个，整束永远插不进去），当场拆开，
        // 各单接在列表末尾按单个订单再找一遍
        const split = new Set<number>();
        const giveUp = (u: Unit, l: number) => {
          if (u.orders.length < 2) return;
          split.add(l); diag.splits++;
          for (const q of u.orders) if (!held(q.id)) remaining.push(soloUnit(q, c, o.deadhead_s));
        };
        for (let l = 0; l < remaining.length; l++) {
          const u = remaining[l];
          const first = u.orders[0];
          As[0].reach(first.o, BIKE, o.reach_s);
          index.near(As[0], o.radius_s, o.candidates, o.idle_radius_s, o.idle_candidates, accept, cands);
          const nNear = cands.length;
          if (o.store_candidates) index.nearPickups(As[0], o.bundle_store_s, o.bundle_candidates, accept, cands);
          if (cands.length === 0) { giveUp(u, l); continue; }
          const before = edges.length;
          Bs[0].reach(first.d, BIKE, o.reach_s);
          for (let k = 1; k < u.orders.length; k++) { As[k].reach(u.orders[k].o, BIKE, o.reach_s); Bs[k].reach(u.orders[k].d, BIKE, o.reach_s); }
          for (let i = 0; i < cands.length; i++) {
            const r = cands[i];
            c.durW = priceOf(r);
            const x = unitInsertion(sim, r, u, c);
            if (!x) continue;
            let rc = col.get(r.id);
            if (rc === undefined) { rc = col.size; col.set(r.id, rc); }
            edges.push({ l, r: rc, w: BIG * u.orders.length - Math.min(x.cost, 0.9 * BIG) });
            ins.push(x); viaStore.push(i >= nNear);
          }
          if (edges.length === before) giveUp(u, l);
        }
        if (edges.length === 0) break;
        const match = maxWeightMatching(remaining.length, col.size, edges);
        const done = new Uint8Array(remaining.length);
        let acted = 0;
        for (let k = 0; k < edges.length; k++) {
          const e = edges[k];
          if (match[e.l] !== e.r) continue;
          match[e.l] = -1;
          const u = remaining[e.l], r = ins[k].rider;
          c.durW = priceOf(r);
          const stops = o.resequence ? resequence(sim, r, ins[k].stops, c) : ins[k].stops;
          if (o.commit && u.orders.length === 1) {
            const q = u.orders[0];
            const until = holdUntil(q, stops, headTime(sim, r, stops, c), c, o.batch_s, o);
            if (until > 0) {
              // 不急：这一单本批不派，占着它的最佳骑手
              if (q.id >= holdT.length) { const n = new Float64Array(Math.max(2 * holdT.length, q.id + 1)); n.set(holdT); holdT = n; }
              holdT[q.id] = until;
              heldRiders.add(r.id); diag.held++; done[e.l] = 1; acted++;
              continue;
            }
          }
          if (sim.setPlan(r, stops)) {
            done[e.l] = 1; acted++;
            if (viaStore[k]) diag.storeWins++;
            if (u.orders.length === 2) diag.pairs++; else if (u.orders.length === 3) diag.triples++;
          }
        }
        if (acted === 0) break;
        remaining = remaining.filter((_, l) => !done[l] && !split.has(l));
        // 下一轮之前重建索引：刚接了单的骑手不再算空闲，他们新加的取餐站也要进邻店候选
        if (remaining.length > 0 && round + 1 < o.match_rounds) index.build(false, o.store_candidates);
      }
    },
  };
}
