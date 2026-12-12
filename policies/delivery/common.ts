// 外卖策略的公共部分：骑手索引、计划的推演与代价、最优插入、小规模顺序枚举。
//
// 代价的定义（越小越好）。对一个骑手的一份计划，按期望骑行速度和出餐估计推演出每一站的时刻，然后
//   J = Σ 各订单（送达时刻 − 下单时刻） + late_weight × Σ 各订单超时 + dur_weight ×（走完计划的时刻 − 现在）
// 第一项是顾客等的时间，第二项是超时的额外惩罚，第三项是占用骑手的时间。把一个新订单交给某个骑手的代价，
// 是这个骑手的 J 在接单前后的差。
import { BIKE, type Search } from '../../sim-core/routing.ts';
import { PICK, DROP, stopNode, type DeliverySim, type Order, type Rider, type Stop } from '../../sim-core/delivery.ts';

export interface DOpts {
  /** 手上有单的候选骑手：当前位置或计划终点到门店的自由流骑行时间不超过它，秒 */
  radius_s: number;
  /** 空闲的候选骑手：到门店的自由流骑行时间不超过它，秒。空闲骑手没有别的事，范围放得比有单的骑手大 */
  idle_radius_s: number;
  /** 从门店和顾客出发的有界搜索的范围（自由流秒）。插入位置两侧的站点超出这个范围时，该位置不考虑 */
  reach_s: number;
  /** 每单最多评估几个手上有单的候选骑手、几个空闲的候选骑手（各取离门店最近的）。两类分开计数，
   *  否则热门门店周围最近的全是已经排满的骑手，稍远一点的空闲骑手永远轮不到 */
  candidates: number;
  idle_candidates: number;
  /** 一个骑手的计划里最多有几个订单（含已取未送的） */
  plan_max: number;
  /** 代价里超时和骑手时间的权重。骑手时间的权重默认为 0：在训练种子 1001 上试过 0、0.3、1，
   *  6000 和 8000 骑手两种规模下都是 0 最好（见工作日志 2026-12-12 05:10 一条）。固定的权重等于让骑手时间
   *  在平峰和高峰一样贵，平峰时会为了省骑手时间而让顾客多等 */
  late_weight: number;
  dur_weight: number;
  /** 一个订单没找到骑手后，隔多久再试，秒 */
  retry_s: number;
  /** 骑手索引最多用多久就重建，秒 */
  index_refresh_s: number;
  /** 批量派单时一轮最多处理几个订单（取最早的） */
  batch_max: number;
}
export const D_DEFAULT: DOpts = { radius_s: 600, idle_radius_s: 900, reach_s: 900, candidates: 8, idle_candidates: 4, plan_max: 5, late_weight: 10, dur_weight: 0, retry_s: 60, index_refresh_s: 15, batch_max: 600 };

/** 推演计划所需的常数 */
export interface CostCtx {
  now: number; scale: number; pickup_s: number; dropoff_s: number; lateW: number;
  /** 骑手时间的价格 λ。调用方可以在评估不同骑手之前改它 */
  durW: number;
  /** 时间缓冲（D4）：推演时把出餐估计时长放大 (1 + readyBuf) 倍，把承诺时刻提前 dueBuf 秒。都为 0 时不起作用 */
  readyBuf: number;
  dueBuf: number;
}
export function costCtx(sim: DeliverySim, o: DOpts): CostCtx {
  return { now: sim.eng.now, scale: sim.travel.expected(sim.eng.now, BIKE), pickup_s: sim.p.pickup_s, dropoff_s: sim.p.dropoff_s, lateW: o.late_weight, durW: o.dur_weight, readyBuf: 0, dueBuf: 0 };
}
/** 推演用的出餐估计时刻（含缓冲） */
export const estReady = (o: Order, c: CostCtx) => (c.readyBuf > 0 ? o.t + (1 + c.readyBuf) * (o.readyEst - o.t) : o.readyEst);

/**
 * 一份计划的代价 J。t0 是到达第一站的时刻；ff[i] 是第 i−1 站到第 i 站的自由流骑行时间（ff[0] 不用）。
 * 空计划的代价为 0。
 */
export function planCost(stops: Stop[], ff: ArrayLike<number>, t0: number, c: CostCtx): number {
  if (stops.length === 0) return 0;
  let t = t0, J = 0;
  for (let i = 0; i < stops.length; i++) {
    if (i > 0) t += ff[i] * c.scale;
    const o = stops[i].o;
    if (stops[i].kind === PICK) t = Math.max(t, estReady(o, c)) + c.pickup_s;
    else { t += c.dropoff_s; J += t - o.t + c.lateW * Math.max(0, t - (o.due - c.dueBuf)); }
    // 已经在站上的骑手，按估计算出的离站时刻可能早于现在（实际出餐比估计晚），拉回到现在
    if (t < c.now) t = c.now;
  }
  return J + c.durW * (t - c.now);
}

/**
 * 与 planCost 同样的推演，但给出各站的时刻：arrive[i] 是到达第 i 站的时刻，leave[i] 是离开的时刻
 * （取餐站是交接完成，送达站是交付完成即送达时刻）。返回走完计划的时刻。
 */
export function planTimes(stops: Stop[], ff: ArrayLike<number>, t0: number, c: CostCtx, arrive: number[], leave: number[]): number {
  arrive.length = 0; leave.length = 0;
  let t = t0;
  for (let i = 0; i < stops.length; i++) {
    if (i > 0) t += ff[i] * c.scale;
    arrive.push(t);
    const o = stops[i].o;
    if (stops[i].kind === PICK) t = Math.max(t, estReady(o, c)) + c.pickup_s;
    else t += c.dropoff_s;
    if (t < c.now) t = c.now;
    leave.push(t);
  }
  return stops.length ? t : t0;
}

/** 骑手现有计划的代价 */
export function currentCost(sim: DeliverySim, r: Rider, c: CostCtx, ffBuf: number[]): number {
  ffBuf.length = 0;
  for (const s of r.plan) ffBuf.push(s.ff ?? 0);
  return planCost(r.plan, ffBuf, sim.headArrival(r), c);
}

export interface Insertion { rider: Rider; cost: number; stops: Stop[] }

/**
 * 把订单 o 的取和送插进骑手 r 的现有计划，找代价增量最小的位置。骑手正在执行的第一站不动。
 * A、B 分别是从门店、从顾客出发做过有界搜索的搜索器（路网双向，时间与方向无关）。
 * 找不到合法位置（超出搜索范围或超过订单数上限）返回 null。
 */
export function bestInsertion(sim: DeliverySim, r: Rider, o: Order, A: Search, B: Search, c: CostCtx, planMax: number, buf: { ff: number[]; seq: Stop[] }): Insertion | null {
  const plan = r.plan, L = plan.length;
  const cap = sim.p.capacity;
  let drops = 0;
  for (const s of plan) if (s.kind === DROP) drops++;
  if (drops + 1 > planMax) return null;
  if (L === 0) {
    const ta = A.timeTo(sim.posNode(r));
    if (ta === Infinity) return null;
    const stops: Stop[] = [{ o, kind: PICK, ff: ta }, { o, kind: DROP, ff: o.directT }];
    const t0 = c.now + sim.posDelay(r) + ta * c.scale;
    return { rider: r, cost: planCost(stops, [0, o.directT], t0, c), stops };
  }
  const base = currentCost(sim, r, c, buf.ff);
  const x = insertFixedHead(plan, sim.headArrival(r), r.load, o, A, B, c, cap, buf);
  return x && { rider: r, cost: x.cost - base, stops: x.stops };
}

/**
 * 最优插入的核心：plan 非空，第一站不动，到达第一站的时刻是 t0，骑手身上现有 load 单。
 * plan 可以是骑手的真实计划，也可以是假想的计划（整束订单逐单插入时，后一单插进前一单插入后的结果）。
 * 返回插入后整份计划的代价（不是增量）和新计划；没有合法位置返回 null。
 */
export function insertFixedHead(plan: Stop[], t0: number, load0: number, o: Order, A: Search, B: Search, c: CostCtx, cap: number, buf: { ff: number[]; seq: Stop[] }): { cost: number; stops: Stop[] } | null {
  const L = plan.length;
  const seq = buf.seq, ff = buf.ff;
  let best = Infinity, bi = -1, bj = -1;
  for (let i = 1; i <= L; i++) {
    const aPrev = A.timeTo(stopNode(plan[i - 1]));
    if (aPrev === Infinity) continue;
    for (let j = i; j <= L; j++) {
      // 新序列：plan[0..i) P plan[i..j) D plan[j..L)
      seq.length = 0; ff.length = 0;
      let load = load0, ok = true;
      const push = (s: Stop, f: number) => {
        if (f === Infinity) { ok = false; return; }
        seq.push(s); ff.push(f);
        load += s.kind === PICK ? 1 : -1;
        if (load > cap) ok = false;
      };
      for (let k = 0; k < i && ok; k++) push(plan[k], plan[k].ff ?? 0);
      if (ok) push(P_TMP(o), aPrev);
      for (let k = i; k < j && ok; k++) push(plan[k], k === i ? A.timeTo(stopNode(plan[k])) : plan[k].ff ?? 0);
      if (ok) push(D_TMP(o), j === i ? o.directT : B.timeTo(stopNode(plan[j - 1])));
      for (let k = j; k < L && ok; k++) push(plan[k], k === j ? B.timeTo(stopNode(plan[k])) : plan[k].ff ?? 0);
      if (!ok) continue;
      const cost = planCost(seq, ff, t0, c);
      if (cost < best) { best = cost; bi = i; bj = j; }
    }
  }
  if (bi < 0) return null;
  // 按最优位置建新计划。两侧相邻站点的 ff 变了，复制一份再改，不动原计划里的对象
  const stops: Stop[] = [];
  for (let k = 0; k < bi; k++) stops.push(plan[k]);
  stops.push({ o, kind: PICK, ff: A.timeTo(stopNode(plan[bi - 1])) });
  for (let k = bi; k < bj; k++) stops.push(k === bi ? { ...plan[k], ff: A.timeTo(stopNode(plan[k])) } : plan[k]);
  stops.push({ o, kind: DROP, ff: bj === bi ? o.directT : B.timeTo(stopNode(plan[bj - 1])) });
  for (let k = bj; k < L; k++) stops.push(k === bj ? { ...plan[k], ff: B.timeTo(stopNode(plan[k])) } : plan[k]);
  return { cost: best, stops };
}
// 推演时用的临时站点对象（只读 o 和 kind），避免在内层循环里反复分配
const tmpP: Stop = { o: null as unknown as Order, kind: PICK }, tmpD: Stop = { o: null as unknown as Order, kind: DROP };
function P_TMP(o: Order): Stop { tmpP.o = o; return tmpP; }
function D_TMP(o: Order): Stop { tmpD.o = o; return tmpD; }

/**
 * 枚举 stops 的全部合法顺序（每个订单先取后送、载量不超过 cap），返回代价最小的顺序。
 * time(a, b) 给出两个节点之间的自由流骑行时间。keepHead 为真时第一站固定不动，t0 是到达它的时刻；
 * 否则 t0 是从 startNode 出发的时刻。只用于站点很少的情形（三单以内）。
 */
export function bestSequence(
  stops: Stop[], time: (a: number, b: number) => number, c: CostCtx,
  start: { keepHead: true; t0: number } | { keepHead: false; t0: number; node: number }, load0: number, cap: number,
): { cost: number; stops: Stop[] } | null {
  const n = stops.length;
  if (n === 0) return { cost: 0, stops: [] };
  const used = new Uint8Array(n);
  const order: number[] = [], ff: number[] = [], seq: Stop[] = [];
  let best = Infinity, bestOrder: number[] | null = null, bestFf: number[] = [];
  let t0 = start.t0;
  const pickedIn = new Set<Order>();
  const tryAll = (load: number) => {
    if (order.length === n) {
      seq.length = 0;
      for (const k of order) seq.push(stops[k]);
      const cost = planCost(seq, ff, t0, c);
      if (cost < best) { best = cost; bestOrder = [...order]; bestFf = [...ff]; }
      return;
    }
    for (let k = 0; k < n; k++) {
      if (used[k]) continue;
      const s = stops[k];
      // 送达必须在取餐之后：取餐在本次枚举里的订单，要等它的取餐先排上
      if (s.kind === DROP && needsPick.has(s.o) && !pickedIn.has(s.o)) continue;
      if (s.kind === PICK && load + 1 > cap) continue;
      const prev = order.length ? stopNode(stops[order[order.length - 1]]) : -1;
      const f = prev < 0 ? 0 : time(prev, stopNode(s));
      if (f === Infinity) continue;
      used[k] = 1; order.push(k); ff.push(f);
      if (s.kind === PICK) pickedIn.add(s.o);
      tryAll(load + (s.kind === PICK ? 1 : -1));
      if (s.kind === PICK) pickedIn.delete(s.o);
      used[k] = 0; order.pop(); ff.pop();
    }
  };
  const needsPick = new Set<Order>();
  for (const s of stops) if (s.kind === PICK) needsPick.add(s.o);
  if (start.keepHead) {
    const s = stops[0];
    used[0] = 1; order.push(0); ff.push(0);
    if (s.kind === PICK) pickedIn.add(s.o);
    tryAll(load0 + (s.kind === PICK ? 1 : -1));
  } else {
    // 第一站从 startNode 出发：把这一段折进 t0，对每个候选第一站分别算
    const depart = start.t0, node = start.node;
    for (let k = 0; k < n; k++) {
      const s = stops[k];
      if (s.kind === DROP && needsPick.has(s.o)) continue;
      if (s.kind === PICK && load0 + 1 > cap) continue;
      const f = time(node, stopNode(s));
      if (f === Infinity) continue;
      t0 = depart + f * c.scale;
      used[k] = 1; order.push(k); ff.push(0);
      if (s.kind === PICK) pickedIn.add(s.o);
      tryAll(load0 + (s.kind === PICK ? 1 : -1));
      if (s.kind === PICK) pickedIn.delete(s.o);
      used[k] = 0; order.pop(); ff.pop();
    }
  }
  if (!bestOrder) return null;
  const bo = bestOrder as number[];
  return { cost: best, stops: bo.map((k, i) => ({ ...stops[k], ff: bestFf[i] })) };
}

/**
 * 骑手按节点建的索引。每个能接单的骑手登记两个位置：当前出发节点和计划的终点。
 * 索引是某一时刻的快照，用它找到候选之后，位置和计划一律按骑手的当前状态重新取。
 */
export class RiderIndex {
  private head: Int32Array;
  private next = new Int32Array(0);
  private touched: number[] = [];
  private stamp = new Int32Array(0);
  private round = 0;
  builtAt = -Infinity;
  // 待取餐站的索引：节点 → 计划里有一站要在这个节点取餐的骑手。只在 build 的 pickups 为真时建
  private pkHead: Int32Array | null = null;
  private pkNext: number[] = [];
  private pkRider: number[] = [];
  private pkTouched: number[] = [];
  constructor(private sim: DeliverySim) { this.head = new Int32Array(sim.w.router.n).fill(-1); }

  /** idleOnly：只登记空闲（没有计划）的骑手。pickups：另外登记各骑手计划里尚未完成的取餐站 */
  build(idleOnly = false, pickups = false): void {
    const sim = this.sim;
    for (const n of this.touched) this.head[n] = -1;
    this.touched.length = 0;
    const nr = sim.riders.length;
    if (this.next.length < 2 * nr) { this.next = new Int32Array(2 * nr); this.stamp = new Int32Array(nr); }
    const add = (node: number, e: number) => {
      if (this.head[node] < 0) this.touched.push(node);
      this.next[e] = this.head[node]; this.head[node] = e;
    };
    for (const r of sim.riders) {
      if (!sim.canTake(r)) continue;
      if (idleOnly && r.plan.length > 0) continue;
      const pos = sim.posNode(r);
      add(pos, 2 * r.id);
      if (r.plan.length > 0) {
        const end = stopNode(r.plan[r.plan.length - 1]);
        if (end !== pos) add(end, 2 * r.id + 1);
      }
    }
    // 上一次登记的取餐站先清掉；这一次不登记的话索引就是空的
    if (this.pkHead) for (const n of this.pkTouched) this.pkHead[n] = -1;
    this.pkTouched.length = 0; this.pkNext.length = 0; this.pkRider.length = 0;
    if (pickups) {
      const h = (this.pkHead ??= new Int32Array(sim.w.router.n).fill(-1));
      for (const r of sim.riders) {
        if (!sim.canTake(r)) continue;
        for (const s of r.plan) {
          if (s.kind !== PICK) continue;
          const node = s.o.o;
          if (h[node] < 0) this.pkTouched.push(node);
          this.pkNext.push(h[node]); this.pkRider.push(r.id); h[node] = this.pkRider.length - 1;
        }
      }
    }
    this.builtAt = sim.eng.now;
  }

  /**
   * 紧接着 near() 调用：把"计划里有一站要在 maxT 以内的门店取餐"的骑手追加到 out 里，最多追加 k 个，
   * 已经在 out 里的不重复。骑手此刻的计划里是否仍有这一站，由 accept 判断。
   */
  nearPickups(s: Search, maxT: number, k: number, accept: (r: Rider) => boolean, out: Rider[]): Rider[] {
    const h = this.pkHead;
    if (!h || k <= 0) return out;
    const round = this.round, sim = this.sim;
    let n = 0;
    for (let i = 0; i < s.reachedCount && n < k; i++) {
      const node = s.reached[i];
      if (s.timeTo(node) > maxT) break;
      for (let e: number = h[node]; e >= 0 && n < k; e = this.pkNext[e]) {
        const id = this.pkRider[e];
        if (this.stamp[id] === round) continue;
        this.stamp[id] = round;
        const r = sim.riders[id];
        if (!accept(r)) continue;
        out.push(r); n++;
      }
    }
    return out;
  }
  refresh(maxAge: number, idleOnly = false): void { if (this.sim.eng.now - this.builtAt >= maxAge) this.build(idleOnly); }

  /**
   * s 刚从某个节点做过有界搜索。按时间升序列出登记位置在范围以内的骑手，每个骑手只出现一次。
   * 手上有单的和空闲的分开计数：有单的范围 busyT、最多 kBusy 个，空闲的范围 idleT、最多 kIdle 个。
   * 是否空闲按骑手的当前状态判断；accept 用来再筛一次。
   */
  near(s: Search, busyT: number, kBusy: number, idleT: number, kIdle: number, accept: (r: Rider) => boolean, out: Rider[]): Rider[] {
    out.length = 0;
    const round = ++this.round, sim = this.sim;
    let nb = 0, ni = 0;
    const maxT = Math.max(kBusy > 0 ? busyT : 0, kIdle > 0 ? idleT : 0);
    for (let i = 0; i < s.reachedCount && (nb < kBusy || ni < kIdle); i++) {
      const node = s.reached[i], t = s.timeTo(node);
      if (t > maxT) break;
      for (let e = this.head[node]; e >= 0; e = this.next[e]) {
        const id = e >> 1;
        if (this.stamp[id] === round) continue;
        const r = sim.riders[id];
        const idle = r.plan.length === 0;
        if (idle ? ni >= kIdle || t > idleT : nb >= kBusy || t > busyT) continue;
        this.stamp[id] = round;
        if (!accept(r)) continue;
        out.push(r);
        if (idle) ni++; else nb++;
      }
    }
    return out;
  }
}
