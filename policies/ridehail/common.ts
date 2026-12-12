// 网约车策略的公共部分：候选车辆搜索、电量可行性、阈值充电、批量匹配的骨架。
import { CAR, type Search } from '../../sim-core/routing.ts';
import { VS, type RideSim, type Vehicle, type Req } from '../../sim-core/ridehail.ts';
import { maxWeightMatching, type Edge } from '../solvers/assignment.ts';

export interface DispatchOpts {
  /** 接驾时间上限（期望实际时间，秒）。超过的车不作为候选 */
  max_pickup_s: number;
  /**
   * 一辆停着不动的车在旧订单里一个能接的都没找到时，隔多久再替它找一次，秒。
   * 这是近似：这段时间里它只能被新订单从订单一侧找到。用来避免一大批接不了单的车
   * （比如电量见底又没有桩可充）每 10 秒各搜一遍。
   */
  recheck_s: number;
  /** 每单最多保留几辆候选车 */
  candidates: number;
  /** 送达并开到最近充电站之后至少还要剩下的电量份额 */
  soc_reserve: number;
}
export interface ChargeOpts {
  /** 电量低于它就去充电 */
  threshold: number;
  /** 充到多少 */
  target: number;
}
export const DEFAULT_DISPATCH: DispatchOpts = { max_pickup_s: 900, recheck_s: 60, candidates: 8, soc_reserve: 0.05 };
export const DEFAULT_CHARGE: ChargeOpts = { threshold: 0.2, target: 0.8 };

export interface Cand { v: Vehicle; eta: number; dist: number; ff: number }

/** 可用车辆按出发节点建的索引。车辆状态变了就要重建 */
export class VehicleIndex {
  private head: Int32Array;
  private next: Int32Array;
  constructor(private sim: RideSim) {
    this.head = new Int32Array(sim.w.router.n).fill(-1);
    this.next = new Int32Array(sim.vehicles.length).fill(-1);
  }
  private touched: number[] = [];
  /** 索引里的车辆数 */
  size = 0;
  /** 索引里的车辆，按编号升序。build() 之后被派走的车仍在表里，用 sim.available() 再判一次 */
  list: Vehicle[] = [];
  // 订单按上车点建的索引，车少单多时从车这一侧搜索用
  private qHead: Int32Array | null = null;
  private qNext = new Int32Array(0);
  private qTouched: number[] = [];
  /** 已经参加过批量匹配的最大订单编号（订单编号按下单时刻递增） */
  seenId = -1;
  /** 车辆上次在旧订单里一无所获时所在的节点，以及在此之前不必再找的时刻 */
  emptyNode = new Int32Array(0);
  emptyUntil = new Float64Array(0);
  private multi: Search | null = null;
  /** 多源搜索专用的搜索器，与 sim.search 分开，结果不会被逐车搜索覆盖 */
  multiSearch(): Search { return (this.multi ??= this.sim.w.router.newSearch()); }
  build(): void {
    for (const n of this.touched) this.head[n] = -1;
    this.touched.length = 0; this.size = 0; this.list.length = 0;
    const sim = this.sim;
    if (this.next.length < sim.vehicles.length) this.next = new Int32Array(sim.vehicles.length);
    for (const v of sim.vehicles) {
      if (!sim.available(v)) continue;
      const n = sim.availNode(v);
      if (this.head[n] < 0) this.touched.push(n);
      this.next[v.id] = this.head[n]; this.head[n] = v.id; this.size++;
      this.list.push(v);
    }
  }
  /** 把一辆车从索引里摘掉（刚被派出去） */
  remove(v: Vehicle, node: number): void {
    let cur = this.head[node], prev = -1;
    while (cur >= 0) {
      if (cur === v.id) { if (prev < 0) this.head[node] = this.next[cur]; else this.next[prev] = this.next[cur]; this.size--; return; }
      prev = cur; cur = this.next[cur];
    }
  }
  /**
   * 订单 q 的候选车辆：从上车点做有界搜索，取接驾时间最短的若干辆电量可行的车。
   * 路网双向，从上车点出发搜到的时间就是车到上车点的时间。
   */
  candidates(q: Req, o: DispatchOpts, out: Cand[]): Cand[] {
    const sim = this.sim, s = sim.search;
    out.length = 0;
    if (this.size === 0) return out;
    const scale = sim.travel.expected(sim.eng.now, CAR);
    // 定标了足够多有车的节点就停，车多的时候搜索范围很小。
    // 个别候选因电量不可行被筛掉时，候选数会略少于上限，不再扩大搜索去补
    const cnt = s.reach(q.o, CAR, o.max_pickup_s / scale, this.head, Math.max(3, o.candidates));
    for (let i = 0; i < cnt; i++) {
      const node = s.reached[i];
      for (let id = this.head[node]; id >= 0; id = this.next[id]) {
        const v = sim.vehicles[id];
        const ff = s.timeTo(node), dist = s.distTo(node);
        const eta = ff * scale + sim.availDelay(v);
        if (eta > o.max_pickup_s) continue;
        if (!feasible(sim, v, dist, ff, q, o.soc_reserve)) continue;
        out.push({ v, eta, dist, ff });
      }
    }
    out.sort((a, b) => a.eta - b.eta || a.v.id - b.v.id);
    if (out.length > o.candidates) out.length = o.candidates;
    return out;
  }

  /** 给一批订单按上车点建索引，供 requestsNear 使用 */
  buildRequests(reqs: Req[]): void {
    if (!this.qHead) this.qHead = new Int32Array(this.sim.w.router.n).fill(-1);
    for (const n of this.qTouched) this.qHead[n] = -1;
    this.qTouched.length = 0;
    if (this.qNext.length < reqs.length) this.qNext = new Int32Array(Math.max(reqs.length, 2 * this.qNext.length));
    // 倒序插入，使同一节点上的订单在链表里按下单先后排列
    for (let i = reqs.length - 1; i >= 0; i--) {
      const n = reqs[i].o;
      if (this.qHead[n] < 0) this.qTouched.push(n);
      this.qNext[i] = this.qHead[n]; this.qHead[n] = i;
    }
  }
  /**
   * 车辆 v 附近的订单：从车的位置做有界搜索，取接驾时间最短的若干个电量可行的订单。
   * 与 candidates() 是同一件事的另一侧：车比单少的时候，从车这一侧搜索的次数更少。
   */
  requestsNear(v: Vehicle, reqs: Req[], o: DispatchOpts, out: ReqCand[]): ReqCand[] {
    const sim = this.sim, s = sim.search, head = this.qHead!;
    out.length = 0;
    const scale = sim.travel.expected(sim.eng.now, CAR), delay = sim.availDelay(v);
    const cnt = s.reach(sim.availNode(v), CAR, (o.max_pickup_s - delay) / scale, head, Math.max(3, o.candidates));
    for (let i = 0; i < cnt; i++) {
      const node = s.reached[i];
      for (let qi = head[node]; qi >= 0; qi = this.qNext[qi]) {
        const ff = s.timeTo(node), dist = s.distTo(node);
        const eta = ff * scale + delay;
        if (eta > o.max_pickup_s) continue;
        if (!feasible(sim, v, dist, ff, reqs[qi], o.soc_reserve)) continue;
        out.push({ qi, eta, dist, ff });
      }
    }
    out.sort((a, b) => a.eta - b.eta || a.qi - b.qi);
    if (out.length > o.candidates) out.length = o.candidates;
    return out;
  }
}

export interface ReqCand { qi: number; eta: number; dist: number; ff: number }

/** 电量可行性：接驾 + 送客 + 从终点开到最近充电站之后，剩余电量不低于保留量 */
export function feasible(sim: RideSim, v: Vehicle, pickupDist: number, pickupFF: number, q: Req, reserve: number): boolean {
  const toStation = sim.distToStation[q.d];
  const need = sim.energyFor(pickupDist + q.tripDist + (Number.isFinite(toStation) ? toStation : 0), pickupFF + q.tripTime);
  return sim.energy(v) - need >= reserve * sim.p.battery_kwh;
}

/** 离节点最近的若干个充电站（按自由流行驶时间）。内核在初始化时已经算好，这里只是查表 */
export function nearestStations(sim: RideSim, node: number, k: number): { si: number; ff: number; dist: number }[] {
  return sim.nearStations(node, k);
}

/** 固定阈值充电：空闲车电量低于阈值就去最近的充电站。返回是否已派去充电 */
export function chargeIfLow(sim: RideSim, v: Vehicle, o: ChargeOpts): boolean {
  if (v.state !== VS.IDLE || sim.soc(v) >= o.threshold) return false;
  const st = nearestStations(sim, v.node, 1);
  return st.length > 0 && sim.charge(v, st[0].si, o.target);
}

/**
 * 为一批等待中的订单收集候选车辆。cands[l] 是 reqs[l] 的候选，按接驾时间升序，最多 o.candidates 个。
 *
 * 新订单（第一次参加匹配）从上车点一侧搜索，附近有车时很快结束。
 * 旧订单（上一批没配上的）不再逐个搜索：它上一批没配上，说明当时射程内的车都被别的订单占了，
 * 现在能接它的只有新空出来的车。所以改从车这一侧搜：先做一次多源搜索，得到每个节点到最近旧订单的时间，
 * 只有射程内确有旧订单的车才各做一次搜索。
 * 订单积压时（等待的订单上千，每 10 秒新空出的车只有几十辆），这样做把每批的搜索次数从"订单数"降到"新空出的车数"。
 */
export function collectCandidates(sim: RideSim, index: VehicleIndex, o: DispatchOpts): { reqs: Req[]; cands: Cand[][] } {
  const reqs = sim.waiting.slice();
  const cands: Cand[][] = reqs.map(() => []);
  if (reqs.length === 0) return { reqs, cands };
  index.build();
  const seen = index.seenId;
  index.seenId = reqs[reqs.length - 1].id;
  if (index.size === 0) return { reqs, cands };
  const buf: Cand[] = [];
  const old: number[] = [];
  for (let l = 0; l < reqs.length; l++) if (reqs[l].id <= seen) old.push(l);
  // 旧订单只有几个时，逐个从订单侧搜比做一次多源搜索便宜
  const oldBySelf = old.length <= 4;
  for (let l = 0; l < reqs.length; l++) {
    if (!oldBySelf && reqs[l].id <= seen) continue;
    for (const c of index.candidates(reqs[l], o, buf)) cands[l].push({ ...c });
  }
  if (old.length === 0 || oldBySelf) return { reqs, cands };
  const oldReqs = old.map((l) => reqs[l]);
  index.buildRequests(oldReqs);
  const scale = sim.travel.expected(sim.eng.now, CAR);
  // 可用的车只有几辆时不做预筛，直接逐车搜
  const multi = index.size > 8 ? index.multiSearch() : null;
  multi?.reachMulti(oldReqs.map((q) => q.o), CAR, o.max_pickup_s / scale);
  const rbuf: ReqCand[] = [];
  if (index.emptyNode.length < sim.vehicles.length) { index.emptyNode = new Int32Array(sim.vehicles.length).fill(-1); index.emptyUntil = new Float64Array(sim.vehicles.length); }
  const now = sim.eng.now;
  // 射程内有旧订单的车
  const pass: Vehicle[] = [];
  for (const v of index.list) {
    const node = sim.availNode(v);
    if (index.emptyNode[v.id] === node && now < index.emptyUntil[v.id]) continue;
    if (multi && multi.timeTo(node) * scale + sim.availDelay(v) > o.max_pickup_s) continue;
    pass.push(v);
  }
  if (multi && pass.length > old.length) {
    // 射程内的车比旧订单还多：旧订单没被接走不是因为没车，而是这些车接不了（典型情形是电量见底）。
    // 这时不再逐车搜索，每辆车只考虑离它最近的那个旧订单，用多源搜索的结果直接得到。
    // 这是近似：最近的订单接不了、稍远的却接得了的情形会被漏掉。
    for (const v of pass) {
      const node = sim.availNode(v);
      const qi = multi.sourceOf(node);
      if (qi < 0) continue;
      const ff = multi.timeTo(node), dist = multi.distTo(node);
      const eta = ff * scale + sim.availDelay(v);
      if (eta > o.max_pickup_s || !feasible(sim, v, dist, ff, oldReqs[qi], o.soc_reserve)) {
        index.emptyNode[v.id] = node; index.emptyUntil[v.id] = now + o.recheck_s;
        continue;
      }
      cands[old[qi]].push({ v, eta, dist, ff });
    }
  } else {
    for (const v of pass) {
      const node = sim.availNode(v);
      const near = index.requestsNear(v, oldReqs, o, rbuf);
      if (near.length === 0) { index.emptyNode[v.id] = node; index.emptyUntil[v.id] = now + o.recheck_s; } else index.emptyNode[v.id] = -1;
      for (const c of near) cands[old[c.qi]].push({ v, eta: c.eta, dist: c.dist, ff: c.ff });
    }
  }
  for (const l of old) {
    const a = cands[l];
    if (a.length > 1) a.sort((x, y) => x.eta - y.eta || x.v.id - y.v.id);
    if (a.length > o.candidates) a.length = o.candidates;
  }
  return { reqs, cands };
}

/**
 * 批量匹配的骨架：为每个等待中的订单找候选车，按 weight 给每条边定权，解最大权匹配并下达。
 * weight 返回 null 表示这一对不允许配。返回配上的对数。onAssign 在每一对派出成功后被调用（价值函数的学习用）。
 */
export function batchMatch(sim: RideSim, index: VehicleIndex, o: DispatchOpts, weight: (q: Req, c: Cand) => number | null, onAssign?: (q: Req, c: Cand) => void): number {
  if (sim.waiting.length === 0) return 0;
  const { reqs, cands } = collectCandidates(sim, index, o);
  const vehOf = new Map<number, number>(), vehs: Vehicle[] = [];
  const edges: Edge[] = [];
  for (let l = 0; l < reqs.length; l++) {
    for (const c of cands[l]) {
      const wt = weight(reqs[l], c);
      if (wt === null) continue;
      let r = vehOf.get(c.v.id);
      if (r === undefined) { r = vehs.length; vehOf.set(c.v.id, r); vehs.push(c.v); }
      edges.push({ l, r, w: wt });
    }
  }
  if (edges.length === 0) return 0;
  const m = maxWeightMatching(reqs.length, vehs.length, edges);
  let n = 0;
  for (let l = 0; l < reqs.length; l++) {
    if (m[l] < 0 || !sim.assign(vehs[m[l]], reqs[l])) continue;
    n++;
    if (onAssign) { const c = cands[l].find((x) => x.v === vehs[m[l]]); if (c) onAssign(reqs[l], c); }
  }
  return n;
}

/**
 * 估计现在出发去第 si 个站要排多久的队（秒）。
 * 排在前面的车 = 正在充的 + 已在排队的 + 正在开过去的；超出桩数的部分按"每个桩每隔一次平均充电时长放出一辆"估算。
 * 这是一个粗估计：没有用各车实际的剩余充电时间，也假设在途的车都比自己先到。
 */
export function queueWaitEstimate(sim: RideSim, si: number, sessionS: number): number {
  const st = sim.stations[si];
  const ahead = st.ports - sim.stationFree(si) + sim.stationQueue(si) + sim.stationInbound(si);
  return ahead < st.ports ? 0 : ((ahead - st.ports + 1) * sessionS) / st.ports;
}

/**
 * 排队感知选站：在最近的 k 个站里选"行驶时间 + 预计排队时间"最小的。
 * 电量不够开到的站不选；预计排队超过 maxWaitS 的站也不选（用于"有空桩才去"的提前充电）。返回是否已派去充电。
 */
export function chargeQueueAware(sim: RideSim, v: Vehicle, o: ChargeOpts, k: number, maxWaitS = Infinity): boolean {
  const scale = sim.travel.expected(sim.eng.now, CAR);
  const e = sim.energy(v);
  let best = -1, bc = Infinity;
  for (const s of nearestStations(sim, sim.availNode(v), k)) {
    if (sim.energyFor(s.dist, s.ff) > e) continue;
    const kw = Math.min(sim.stations[s.si].kw, sim.p.vehicle_max_kw);
    const wait = queueWaitEstimate(sim, s.si, sim.chargeTime(o.threshold, o.target, kw));
    if (wait > maxWaitS) continue;
    const c = s.ff * scale + wait;
    if (c < bc) { bc = c; best = s.si; }
  }
  return best >= 0 && sim.charge(v, best, o.target);
}
