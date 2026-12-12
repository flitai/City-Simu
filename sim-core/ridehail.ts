// 网约车仿真内核：订单生命周期、车辆状态机、电量与充电、有限容量充电站、指标。
// 策略通过 RidePolicy 的回调被调用，通过 RideSim 的动作方法（assign、rebalance、charge、release）下指令。
// 约定见 docs/dispatch/00-conventions.md：时间为秒，能量为千瓦时，电量状态 soc 为 0 到 1。
import type { World } from './world.ts';
import type { Engine } from './engine.ts';
import { CAR, routeDist, routeTime, type Route, type Search } from './routing.ts';
import { makeTrip, rerouteTrip, nextNode, nextNodeTime, tripEnd, tripDist, tripDistAt, tripStart, tripPose, type Trip, type TravelModel, type Pose } from './motion.ts';
import type { RideRequest } from '../demand/ridehail.ts';

export interface RideParams {
  battery_kwh: number;
  /** 每公里耗电，千瓦时 */
  kwh_per_km: number;
  /** 与里程无关的附加功耗（自动驾驶计算与感知、空调），千瓦；充电时不计 */
  aux_kw: number;
  /** 车端最大充电功率，千瓦。实际功率取它与桩功率的较小值 */
  vehicle_max_kw: number;
  /** 充电曲线：电量低于 taper_start 时满功率，之后线性降到 taper_end_ratio 倍 */
  taper_start: number;
  taper_end_ratio: number;
  /** 上车、下车耗时，秒 */
  board_s: number;
  alight_s: number;
  /** 车费（元）= max(min, base + per_km × 公里 + per_min × 分钟) */
  fare: { base: number; per_km: number; per_min: number; min: number };
  /** 电费以外的每公里运营成本，元 */
  cost_per_km: number;
  /** 24 个小时各自的充电电价，元/千瓦时 */
  price_by_hour: number[];
  /** 初始电量的范围 */
  init_soc: [number, number];
}

export interface StationCfg { id: string; node: number; ports: number; kw: number }

/** 车辆状态 */
export const VS = { IDLE: 0, TO_PICKUP: 1, OCCUPIED: 2, REBALANCING: 3, TO_CHARGER: 4, QUEUING: 5, CHARGING: 6 } as const;
export const VS_COUNT = 7;
export const VS_NAMES = ['空闲', '接驾', '载客', '调度空驶', '去充电', '排队', '充电'];
/** 订单状态 */
export const RS = { WAITING: 1, ASSIGNED: 2, ONBOARD: 3, DONE: 4, ABANDONED: 5 } as const;

export interface Req extends RideRequest {
  state: number;
  veh: number;
  tAssign: number;
  tPickup: number;
  tDropoff: number;
  /** 起点到终点的路径；订单结束后释放 */
  route: Route | null;
  /** 自由流行程时间（秒）和路程（米） */
  tripTime: number;
  tripDist: number;
}

export interface Vehicle {
  id: number;
  state: number;
  /** 空闲、排队、充电时所在的节点；行驶中是本次行程的起点 */
  node: number;
  /** tE 时刻的电量，千瓦时。行驶中和充电中的当前电量用 RideSim.energy() 取 */
  energy: number;
  tE: number;
  trip: Trip | null;
  /** 本次行程起点处的电量 */
  tripE0: number;
  req: Req | null;
  station: number;
  targetSoc: number;
  /** 充电开始时的电量状态 */
  chargeSoc0: number;
  tQueue: number;
  /** 每次状态变化加一，用来作废已排入队列的旧事件 */
  token: number;
  served: number;
}

interface Station extends StationCfg { busy: number; queue: number[]; inbound: number }

export interface RidePolicy {
  name: string;
  /** 批量匹配的周期（秒），0 表示不做批量匹配 */
  matchInterval: number;
  /** 车队规划的周期（秒），0 表示不做 */
  planInterval: number;
  init?(sim: RideSim): void;
  /** 新订单到达 */
  onRequest?(sim: RideSim, req: Req): void;
  /** 批量匹配时刻 */
  onBatch?(sim: RideSim): void;
  /** 车队规划时刻 */
  onPlan?(sim: RideSim): void;
  /** 车辆变为空闲（送完客、充完电、调度到位） */
  onIdle?(sim: RideSim, v: Vehicle): void;
}

const DIST_PICKUP = 0, DIST_OCCUPIED = 1, DIST_REBAL = 2, DIST_CHARGE = 3;
const BIN = 900;

export class RideMetrics {
  requests = 0; served = 0; abandoned = 0;
  waits: number[] = [];
  /** 里程（米）：接驾、载客、调度、去充电 */
  dist = [0, 0, 0, 0];
  revenue = 0; energyCost = 0; kmCost = 0; chargedKwh = 0;
  chargeSessions = 0; queueWaits: number[] = [];
  strandings = 0;
  rejectedActions = 0;
  /** 分时序列，每 15 分钟一行 */
  bins: { requests: number; served: number; abandoned: number; waitSum: number; picked: number; states: number[]; socMean: number; queued: number; waitingReqs: number }[] = [];
  bin(t: number) {
    const b = Math.floor(t / BIN);
    while (this.bins.length <= b) this.bins.push({ requests: 0, served: 0, abandoned: 0, waitSum: 0, picked: 0, states: new Array(VS_COUNT).fill(0), socMean: 0, queued: 0, waitingReqs: 0 });
    return this.bins[b];
  }
}

export class RideSim {
  readonly vehicles: Vehicle[] = [];
  readonly stations: Station[];
  /** 等待派单的订单，按下单顺序 */
  waiting: Req[] = [];
  readonly reqs: Req[] = [];
  readonly m = new RideMetrics();
  readonly search: Search;
  /** 各节点到最近充电站的路程（米）；没有充电站时为 Infinity */
  readonly distToStation: Float64Array;
  private nextReq = 0;
  private tStart = 0;
  private tStop = Infinity;
  /** 开始时全车队的电量之和，千瓦时 */
  private e0 = 0;

  constructor(
    readonly w: World, readonly eng: Engine, readonly travel: TravelModel, readonly p: RideParams,
    stations: StationCfg[], private requests: RideRequest[], readonly policy: RidePolicy,
  ) {
    this.search = w.router.newSearch();
    this.stations = stations.map((s) => ({ ...s, busy: 0, queue: [], inbound: 0 }));
    this.distToStation = this.nearestStationDist();
  }

  /** 每个节点记几个最近的充电站 */
  static readonly NEAR_K = 8;
  private nearK = 0;
  private nearSi!: Int32Array;
  private nearFF!: Float64Array;
  private nearD!: Float64Array;

  /**
   * 对每个有桩的站做一次全图搜索（只在初始化时做一次），得到两样东西：
   * 各节点到最近充电站的路程；各节点按自由流行驶时间排序的最近 NEAR_K 个站。
   */
  private nearestStationDist(): Float64Array {
    const n = this.w.router.n;
    const out = new Float64Array(n).fill(Infinity);
    const usable = this.stations.map((st, si) => si).filter((si) => this.stations[si].ports > 0);
    const K = this.nearK = Math.min(RideSim.NEAR_K, usable.length);
    const nsi = this.nearSi = new Int32Array(n * K).fill(-1);
    const nff = this.nearFF = new Float64Array(n * K).fill(Infinity);
    const nd = this.nearD = new Float64Array(n * K).fill(Infinity);
    const s = this.w.router.newSearch();
    for (const si of usable) {
      s.reach(this.stations[si].node, CAR, Infinity);
      for (let i = 0; i < n; i++) {
        const d = s.distTo(i), t = s.timeTo(i);
        if (d < out[i]) out[i] = d;
        // 插入排序进这个节点的前 K 名。站按下标升序处理，时间相同时下标小的排前面
        const base = i * K;
        if (K === 0 || !(t < nff[base + K - 1])) continue;
        let j = K - 1;
        while (j > 0 && nff[base + j - 1] > t) { nsi[base + j] = nsi[base + j - 1]; nff[base + j] = nff[base + j - 1]; nd[base + j] = nd[base + j - 1]; j--; }
        nsi[base + j] = si; nff[base + j] = t; nd[base + j] = d;
      }
    }
    return out;
  }

  /** 离 node 最近的若干个充电站（按自由流行驶时间升序），最多 NEAR_K 个。结果写入 out 并返回 */
  nearStations(node: number, k: number, out: { si: number; ff: number; dist: number }[] = []): { si: number; ff: number; dist: number }[] {
    out.length = 0;
    const K = this.nearK, base = node * K;
    for (let j = 0; j < K && j < k; j++) {
      if (this.nearSi[base + j] < 0) break;
      out.push({ si: this.nearSi[base + j], ff: this.nearFF[base + j], dist: this.nearD[base + j] });
    }
    return out;
  }

  addVehicle(node: number, soc: number): Vehicle {
    const v: Vehicle = {
      id: this.vehicles.length, state: VS.IDLE, node, energy: soc * this.p.battery_kwh, tE: this.eng.now,
      trip: null, tripE0: 0, req: null, station: -1, targetSoc: 1, chargeSoc0: 0, tQueue: 0, token: 0, served: 0,
    };
    this.vehicles.push(v);
    return v;
  }

  /** 开始仿真：订单在 [tStart, tStop) 内到达；之后的订单不再进入 */
  start(tStart: number, tStop: number) {
    this.tStart = tStart; this.tStop = tStop;
    for (const v of this.vehicles) { v.tE = tStart; this.e0 += v.energy; }
    while (this.nextReq < this.requests.length && this.requests[this.nextReq].t < tStart) this.nextReq++;
    this.scheduleNextRequest();
    this.policy.init?.(this);
    if (this.policy.matchInterval > 0) this.eng.every(this.policy.matchInterval, tStart + this.policy.matchInterval, () => this.policy.onBatch?.(this));
    if (this.policy.planInterval > 0) this.eng.every(this.policy.planInterval, tStart, () => this.policy.onPlan?.(this));
    this.eng.every(BIN, tStart, () => this.sample());
  }

  private scheduleNextRequest() {
    if (this.nextReq >= this.requests.length) return;
    const r = this.requests[this.nextReq];
    if (r.t >= this.tStop) return;
    this.eng.at(r.t, () => { this.nextReq++; this.arrive(r); this.scheduleNextRequest(); });
  }

  private arrive(r: RideRequest) {
    const route = this.search.route(r.o, r.d, CAR);
    const q: Req = { ...r, state: RS.WAITING, veh: -1, tAssign: -1, tPickup: -1, tDropoff: -1, route, tripTime: route ? routeTime(route) : 0, tripDist: route ? routeDist(route) : 0 };
    this.reqs.push(q);
    this.m.requests++; this.m.bin(q.t).requests++;
    if (!route) { q.state = RS.ABANDONED; this.m.abandoned++; this.m.bin(q.t).abandoned++; return; }
    this.waiting.push(q);
    this.eng.at(q.t + q.patience, () => { if (q.state === RS.WAITING) this.abandon(q); });
    this.policy.onRequest?.(this, q);
  }

  private abandon(q: Req) {
    q.state = RS.ABANDONED; q.route = null;
    this.m.abandoned++; this.m.bin(q.t).abandoned++;
    const i = this.waiting.indexOf(q);
    if (i >= 0) this.waiting.splice(i, 1);
  }

  // ---------------- 观测 ----------------

  /** 车辆此刻的电量，千瓦时 */
  energy(v: Vehicle): number {
    const now = this.eng.now, p = this.p;
    if (v.state === VS.CHARGING) return this.socAfter(v.chargeSoc0, now - v.tE, this.chargeKw(v)) * p.battery_kwh;
    if (v.trip && now >= tripStart(v.trip)) {
      const t = Math.min(now, tripEnd(v.trip));
      return v.tripE0 - (p.kwh_per_km * tripDistAt(v.trip, t)) / 1000 - (p.aux_kw * (t - tripStart(v.trip))) / 3600;
    }
    return v.energy - (p.aux_kw * (now - v.tE)) / 3600;
  }
  soc(v: Vehicle): number { return this.energy(v) / this.p.battery_kwh; }

  /** 可接受新指令（派单、调度、充电）的车：空闲的和调度空驶中的 */
  available(v: Vehicle): boolean { return v.state === VS.IDLE || v.state === VS.REBALANCING; }
  /** 可用车辆从哪个节点出发：空闲车是所在节点，调度中的车是前方下一个节点 */
  availNode(v: Vehicle): number { return v.state === VS.REBALANCING && v.trip ? nextNode(v.trip, this.eng.now) : v.node; }
  /** 可用车辆还要多久才到 availNode，秒 */
  availDelay(v: Vehicle): number { return v.state === VS.REBALANCING && v.trip ? Math.max(0, nextNodeTime(v.trip, this.eng.now) - this.eng.now) : 0; }

  /** 行驶一段路程耗电，千瓦时（按期望行驶时间计附加功耗） */
  energyFor(distM: number, freeflowS: number): number {
    return (this.p.kwh_per_km * distM) / 1000 + (this.p.aux_kw * freeflowS * this.travel.expected(this.eng.now, CAR)) / 3600;
  }
  /** 车费估计（按期望行驶时间） */
  fareOf(q: Req): number { return this.fare(q.tripDist, q.tripTime * this.travel.expected(this.eng.now, CAR)); }
  private fare(distM: number, durS: number): number {
    const f = this.p.fare;
    return Math.max(f.min, f.base + (f.per_km * distM) / 1000 + (f.per_min * durS) / 60);
  }
  /** 位置和航向，供实时演示取用 */
  pose(v: Vehicle, out: Pose): Pose {
    if (v.trip) return tripPose(v.trip, this.eng.now, this.w.graph, out);
    out.lon = this.w.graph.lon[v.node]; out.lat = this.w.graph.lat[v.node]; out.speed = 0;
    return out;
  }

  // ---------------- 充电曲线 ----------------

  private chargeKw(v: Vehicle): number { return Math.min(this.stations[v.station].kw, this.p.vehicle_max_kw); }
  /** 从 s0 起以最大功率 kw 充 dt 秒后的电量状态 */
  socAfter(s0: number, dt: number, kw: number): number {
    const { battery_kwh: C, taper_start: s1, taper_end_ratio: r } = this.p;
    let h = dt / 3600, s = s0;
    if (h <= 0) return s0;
    if (s < s1) {
      const need = ((s1 - s) * C) / kw;
      if (h <= need) return s + (kw * h) / C;
      h -= need; s = s1;
    }
    const a = (1 - r) / (1 - s1);
    const u0 = 1 - a * (s - s1);
    const u = u0 * Math.exp((-a * kw * h) / C);
    return Math.min(1, s1 + (1 - u) / a);
  }
  /** 从 s0 充到 target 需要的时间，秒 */
  chargeTime(s0: number, target: number, kw: number): number {
    const { battery_kwh: C, taper_start: s1, taper_end_ratio: r } = this.p;
    if (target <= s0) return 0;
    let h = 0, s = s0;
    if (s < s1) { const e = Math.min(target, s1); h += ((e - s) * C) / kw; s = e; }
    if (target > s1) {
      const a = (1 - r) / (1 - s1);
      const u0 = 1 - a * (s - s1), u1 = 1 - a * (Math.min(target, 0.9999) - s1);
      h += (-C / (a * kw)) * Math.log(u1 / u0);
    }
    return h * 3600;
  }

  // ---------------- 动作 ----------------

  /** 让可用车辆沿最短路去 dest。成功返回行程，失败（不可达）返回 null */
  private depart(v: Vehicle, dest: number, state: number): Trip | null {
    const now = this.eng.now;
    if (v.state === VS.REBALANCING && v.trip) {
      const old = v.trip;
      const from = nextNode(old, now);
      const route = this.search.route(from, dest, CAR);
      if (!route) return null;
      const tSplitScale = this.travel.sample(nextNodeTime(old, now), CAR);
      const { trip, doneDist } = rerouteTrip(old, now, route, tSplitScale);
      // 把拼接点之前的里程和耗电记到调度空驶名下
      this.m.dist[DIST_REBAL] += doneDist;
      v.tripE0 = v.tripE0 - (this.p.kwh_per_km * doneDist) / 1000 - (this.p.aux_kw * (trip.at[0] - tripStart(old))) / 3600;
      v.trip = trip;
    } else {
      const route = this.search.route(v.node, dest, CAR);
      if (!route) return null;
      v.energy = this.energy(v); v.tE = now;
      v.tripE0 = v.energy;
      v.trip = makeTrip(route, now, this.travel.sample(now, CAR));
    }
    v.state = state; v.token++;
    return v.trip;
  }

  /** 行程结束：记里程、扣电量、车辆落到终点 */
  private finishTrip(v: Vehicle, kind: number) {
    const trip = v.trip!;
    const d = tripDist(trip), dur = tripEnd(trip) - tripStart(trip);
    this.m.dist[kind] += d;
    let e = v.tripE0 - (this.p.kwh_per_km * d) / 1000 - (this.p.aux_kw * dur) / 3600;
    if (e < 0) { this.m.strandings++; e = 0; }
    v.energy = e; v.tE = this.eng.now;
    v.node = trip.nodes[trip.nodes.length - 1];
    v.trip = null;
  }

  private becomeIdle(v: Vehicle) {
    v.state = VS.IDLE; v.req = null; v.station = -1; v.token++;
    this.policy.onIdle?.(this, v);
  }

  /** 把订单派给车辆 */
  assign(v: Vehicle, q: Req): boolean {
    if (!this.available(v) || q.state !== RS.WAITING) { this.m.rejectedActions++; return false; }
    const trip = this.depart(v, q.o, VS.TO_PICKUP);
    if (!trip) { this.m.rejectedActions++; return false; }
    q.state = RS.ASSIGNED; q.veh = v.id; q.tAssign = this.eng.now;
    v.req = q;
    const i = this.waiting.indexOf(q);
    if (i >= 0) this.waiting.splice(i, 1);
    const tok = v.token;
    this.eng.at(tripEnd(trip), () => { if (v.token === tok) this.arrivePickup(v, q); });
    return true;
  }

  private arrivePickup(v: Vehicle, q: Req) {
    this.finishTrip(v, DIST_PICKUP);
    const now = this.eng.now;
    q.state = RS.ONBOARD; q.tPickup = now;
    const wait = now - q.t;
    this.m.waits.push(wait);
    const b = this.m.bin(q.t); b.waitSum += wait; b.picked++;
    v.state = VS.OCCUPIED; v.token++;
    v.tripE0 = v.energy;
    v.trip = makeTrip(q.route!, now + this.p.board_s, this.travel.sample(now, CAR));
    const tok = v.token;
    this.eng.at(tripEnd(v.trip) + this.p.alight_s, () => { if (v.token === tok) this.dropoff(v, q); });
  }

  private dropoff(v: Vehicle, q: Req) {
    const trip = v.trip!;
    const dur = tripEnd(trip) - tripStart(trip), d = tripDist(trip);
    this.finishTrip(v, DIST_OCCUPIED);
    q.state = RS.DONE; q.tDropoff = this.eng.now; q.route = null;
    this.m.served++; this.m.bin(q.t).served++;
    this.m.revenue += this.fare(d, dur);
    v.served++;
    this.becomeIdle(v);
  }

  /** 空车调度到 node */
  rebalance(v: Vehicle, node: number): boolean {
    if (!this.available(v) || node === this.availNode(v)) { this.m.rejectedActions++; return false; }
    const trip = this.depart(v, node, VS.REBALANCING);
    if (!trip) { this.m.rejectedActions++; return false; }
    const tok = v.token;
    this.eng.at(tripEnd(trip), () => { if (v.token === tok) { this.finishTrip(v, DIST_REBAL); this.becomeIdle(v); } });
    return true;
  }

  /** 去第 si 个充电站，充到 targetSoc */
  charge(v: Vehicle, si: number, targetSoc: number): boolean {
    const st = this.stations[si];
    if (!this.available(v) || !st || st.ports <= 0) { this.m.rejectedActions++; return false; }
    const here = v.state === VS.IDLE && v.node === st.node;
    if (!here) {
      const trip = this.depart(v, st.node, VS.TO_CHARGER);
      if (!trip) { this.m.rejectedActions++; return false; }
      v.station = si; v.targetSoc = targetSoc; st.inbound++;
      const tok = v.token;
      this.eng.at(tripEnd(trip), () => { if (v.token === tok) { st.inbound--; this.finishTrip(v, DIST_CHARGE); this.arriveStation(v); } });
    } else {
      v.energy = this.energy(v); v.tE = this.eng.now;
      v.station = si; v.targetSoc = targetSoc; v.token++;
      this.arriveStation(v);
    }
    return true;
  }

  private arriveStation(v: Vehicle) {
    const st = this.stations[v.station];
    v.tQueue = this.eng.now;
    if (st.busy < st.ports) this.startCharging(v);
    else { v.state = VS.QUEUING; v.token++; st.queue.push(v.id); }
  }

  private startCharging(v: Vehicle) {
    const st = this.stations[v.station], now = this.eng.now;
    v.energy = this.energy(v); v.tE = now;
    st.busy++;
    v.state = VS.CHARGING; v.token++;
    v.chargeSoc0 = v.energy / this.p.battery_kwh;
    this.m.chargeSessions++; this.m.queueWaits.push(now - v.tQueue);
    const dur = this.chargeTime(v.chargeSoc0, v.targetSoc, this.chargeKw(v));
    const tok = v.token;
    this.eng.at(now + dur, () => { if (v.token === tok) this.stopCharging(v); });
  }

  private stopCharging(v: Vehicle) {
    const st = this.stations[v.station], now = this.eng.now, kw = this.chargeKw(v), C = this.p.battery_kwh;
    // 电费按小时分段累计
    let t = v.tE, s = v.chargeSoc0;
    while (t < now - 1e-9) {
      const tn = Math.min(now, (Math.floor(t / 3600) + 1) * 3600);
      const s2 = this.socAfter(v.chargeSoc0, tn - v.tE, kw);
      const hour = Math.floor((((t % 86400) + 86400) % 86400) / 3600);
      this.m.energyCost += (s2 - s) * C * this.p.price_by_hour[hour];
      this.m.chargedKwh += (s2 - s) * C;
      s = s2; t = tn;
    }
    v.energy = s * C; v.tE = now;
    st.busy--;
    this.becomeIdle(v);
    // 先进先出：放出一个桩后，队首的车开始充电
    while (st.busy < st.ports && st.queue.length > 0) {
      const nv = this.vehicles[st.queue.shift()!];
      if (nv.state === VS.QUEUING) this.startCharging(nv);
    }
  }

  /** 让充电中或排队中的车提前离开，变为空闲 */
  release(v: Vehicle): boolean {
    if (v.state === VS.CHARGING) { this.stopCharging(v); return true; }
    if (v.state === VS.QUEUING) {
      const st = this.stations[v.station];
      const i = st.queue.indexOf(v.id);
      if (i >= 0) st.queue.splice(i, 1);
      v.energy = this.energy(v); v.tE = this.eng.now;
      this.becomeIdle(v);
      return true;
    }
    this.m.rejectedActions++;
    return false;
  }

  /** 充电站此刻的空闲桩数和排队车数 */
  stationFree(si: number): number { return this.stations[si].ports - this.stations[si].busy; }
  stationQueue(si: number): number { return this.stations[si].queue.length; }
  /** 正在开往这个站的车辆数 */
  stationInbound(si: number): number { return this.stations[si].inbound; }

  // ---------------- 指标 ----------------

  private sample() {
    const b = this.m.bin(this.eng.now);
    let soc = 0;
    b.states.fill(0);
    for (const v of this.vehicles) { b.states[v.state]++; soc += this.soc(v); }
    b.socMean = this.vehicles.length ? soc / this.vehicles.length : 0;
    b.queued = this.stations.reduce((a, s) => a + s.queue.length, 0);
    b.waitingReqs = this.waiting.length;
  }

  /** 全程汇总指标。结束时仍未完成的订单计入 unfinished */
  summary() {
    const m = this.m, p = this.p;
    const q = (a: number[], f: number) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(f * s.length))]; };
    const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
    const total = m.dist.reduce((a, b) => a + b, 0);
    const kmCost = (total / 1000) * p.cost_per_km;
    const days = (Math.min(this.eng.now, this.tStop) - this.tStart) / 86400;
    const r = (v: number, d = 3) => Math.round(v * 10 ** d) / 10 ** d;
    const eEnd = this.vehicles.reduce((a, v) => a + this.energy(v), 0);
    return {
      requests: m.requests, served: m.served, abandoned: m.abandoned,
      unfinished: m.requests - m.served - m.abandoned,
      service_rate: r(m.requests ? m.served / m.requests : 0, 4),
      abandon_rate: r(m.requests ? m.abandoned / m.requests : 0, 4),
      wait_mean_s: r(avg(m.waits), 1), wait_p50_s: r(q(m.waits, 0.5), 1), wait_p95_s: r(q(m.waits, 0.95), 1),
      km_total: r(total / 1000, 1),
      km_pickup: r(m.dist[DIST_PICKUP] / 1000, 1), km_occupied: r(m.dist[DIST_OCCUPIED] / 1000, 1),
      km_rebalance: r(m.dist[DIST_REBAL] / 1000, 1), km_to_charger: r(m.dist[DIST_CHARGE] / 1000, 1),
      empty_km_share: r(total > 0 ? 1 - m.dist[DIST_OCCUPIED] / total : 0, 4),
      trips_per_vehicle_day: r(this.vehicles.length && days > 0 ? m.served / this.vehicles.length / days : 0, 2),
      revenue: r(m.revenue, 1), energy_cost: r(m.energyCost, 1), km_cost: r(kmCost, 1),
      profit: r(m.revenue - m.energyCost - kmCost, 1),
      charged_kwh: r(m.chargedKwh, 1), charge_sessions: m.chargeSessions,
      queue_wait_mean_s: r(avg(m.queueWaits), 1), queue_wait_p95_s: r(q(m.queueWaits, 0.95), 1),
      strandings: m.strandings, rejected_actions: m.rejectedActions,
      soc_mean_start: r(this.vehicles.length ? this.e0 / this.vehicles.length / p.battery_kwh : 0, 4),
      soc_mean_end: r(avg(this.vehicles.map((v) => this.soc(v))), 4),
      // 结束时电量比开始时少，等于把电费推迟到了第二天。按全天平均电价把这部分差额折进利润，
      // 否则"少充电"的策略会显得更赚钱
      energy_delta_kwh: r(eEnd - this.e0, 1),
      profit_adj: r(m.revenue - m.energyCost - kmCost + (eEnd - this.e0) * avg(p.price_by_hour), 1),
    };
  }
}
