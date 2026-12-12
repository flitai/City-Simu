// 外卖仿真内核：订单生命周期、骑手的停靠计划与状态机、出餐等待、上下线、指标。
// 策略通过 DeliveryPolicy 的回调被调用，通过 DeliverySim 的动作方法（setPlan、reposition）下指令。
// 约定见 docs/dispatch/00-conventions.md：时间为秒，距离为米。
//
// 骑手的全部任务是一张"停靠计划"：按顺序排列的取餐和送达。内核只负责照着计划走，并检查计划合法：
// 每个订单先取后送、身上的订单数不超过上限、已取走的订单不能从计划里消失、订单不能同时在两个骑手手里。
// 策略随时可以用 setPlan 整体替换某个骑手尚未执行的计划，所以插入、并单、改派、延迟承诺都是同一个动作。
//
// 停靠的两段时间：
//   取餐：骑手到店后等到实际出餐时刻，再花 pickup_s 交接。等餐期间可以被改派走；交接开始后不可打断。
//   送达：到顾客处后花 dropoff_s 交付，不可打断。
// 派单方看不到实际出餐时刻（DeliveryOrder.ready），只能用估计值 readyEst。
import type { World } from './world.ts';
import type { Engine } from './engine.ts';
import { BIKE, routeDist, routeTime, type Search } from './routing.ts';
import { makeTrip, rerouteTrip, nextNode, nextNodeTime, tripEnd, tripDist, tripDistAt, tripPose, type Trip, type TravelModel, type Pose } from './motion.ts';
import type { DeliveryOrder } from '../demand/delivery.ts';

export interface DeliveryParams {
  /** 骑手身上同时携带的订单数上限 */
  capacity: number;
  /** 到店后交接餐品的耗时，秒（出餐之后才开始计） */
  pickup_s: number;
  /** 到顾客处交付的耗时（停车、上楼、交付），秒 */
  dropoff_s: number;
}

/** 骑手状态 */
export const CS = { OFFLINE: 0, IDLE: 1, TO_STORE: 2, AT_STORE: 3, TO_CUSTOMER: 4, AT_CUSTOMER: 5, REPOSITION: 6 } as const;
export const CS_COUNT = 7;
export const CS_NAMES = ['离线', '空闲', '去取餐', '在店等餐', '去送达', '交付中', '空驶转移'];
/** 订单状态。OPEN 未指派；ASSIGNED 已指派未取餐；PICKED 已取餐；DONE 已送达；VOID 起讫点之间没有路，不参与配送 */
export const OS = { OPEN: 1, ASSIGNED: 2, PICKED: 3, DONE: 4, VOID: 5 } as const;

export const PICK = 0, DROP = 1;
/** 计划里的一站。ff 是从上一站（第一站则是定计划时骑手所在位置）到这一站的自由流骑行时间，由策略填写并自用，内核不读 */
export interface Stop { o: Order; kind: 0 | 1; ff?: number }
export const stopNode = (s: Stop) => (s.kind === PICK ? s.o.o : s.o.d);

export interface Order extends DeliveryOrder {
  state: number;
  /** 当前负责的骑手，未指派为 -1 */
  rider: number;
  /** 第一次被指派的时刻 */
  tAssign: number;
  /** 骑手到店的时刻、取走的时刻（交接完成）、送达的时刻（交付完成） */
  tAtStore: number;
  tPick: number;
  tDeliver: number;
  /** 门店到顾客的直达自由流骑行时间（秒）和路程（米） */
  directT: number;
  directD: number;
  /** 被改派的次数（从一个骑手的计划里拿出来算一次） */
  reassigned: number;
  /** 取餐时骑手身上已有的其他订单数 */
  loadAtPick: number;
}

export interface Rider {
  id: number;
  state: number;
  /** 静止时所在的节点；行驶中是本段行程的起点 */
  node: number;
  trip: Trip | null;
  /** 尚未完成的停靠，第一项是正在执行的那一站 */
  plan: Stop[];
  /** 身上已取未送的订单数 */
  load: number;
  online: boolean;
  /** 不可打断的时段 [lockFrom, lockTo)：取餐交接或交付 */
  lockFrom: number;
  lockTo: number;
  /** 每次活动变化加一，用来作废已排入队列的旧事件 */
  token: number;
  /** 上下线时刻表，[上线, 下线) 的列表，按时间升序 */
  shifts: [number, number][];
  /** 本次上线的时刻；累计在线秒数（不含本次） */
  tOn: number;
  onlineS: number;
  /** 累计行驶里程，米 */
  dist: number;
  delivered: number;
}

export interface DeliveryPolicy {
  name: string;
  /** 批量派单的周期（秒），0 表示不做 */
  batchInterval: number;
  init?(sim: DeliverySim): void;
  /** 新订单到达 */
  onOrder?(sim: DeliverySim, o: Order): void;
  /** 批量派单时刻 */
  onBatch?(sim: DeliverySim): void;
  /** 骑手变为空闲（计划走完、上线、空驶转移到位） */
  onRiderIdle?(sim: DeliverySim, r: Rider): void;
}

const BIN = 900;

export class DeliveryMetrics {
  orders = 0; delivered = 0; voided = 0;
  /** 逐单记录（只对已送达订单）：配送时长、超时、餐品等待、到店等待、理想时长 */
  durations: number[] = [];
  lates: number[] = [];
  foodWaits: number[] = [];
  riderWaits: number[] = [];
  ideals: number[] = [];
  onTime = 0;
  /** 理想时长就已经超过承诺时长的订单数（与策略无关的超时下限） */
  idealLate = 0;
  bundled = 0;
  picked = 0;
  reassignments = 0;
  rejectedActions = 0;
  /** 骑手身上订单数的最大值，用来核对上限从未被突破 */
  maxLoad = 0;
  bins: { orders: number; delivered: number; late: number; durSum: number; states: number[]; open: number; assigned: number; online: number }[] = [];
  bin(t: number) {
    const b = Math.floor(t / BIN);
    while (this.bins.length <= b) this.bins.push({ orders: 0, delivered: 0, late: 0, durSum: 0, states: new Array(CS_COUNT).fill(0), open: 0, assigned: 0, online: 0 });
    return this.bins[b];
  }
}

export class DeliverySim {
  readonly riders: Rider[] = [];
  readonly orders: Order[] = [];
  /** 未指派的订单，按下单顺序 */
  open: Order[] = [];
  readonly m = new DeliveryMetrics();
  readonly search: Search;
  private nextOrder = 0;
  private tStart = 0;
  private tStop = Infinity;
  /** 最近一次被拒绝的动作的原因，便于单测和排查 */
  lastReject = '';

  constructor(
    readonly w: World, readonly eng: Engine, readonly travel: TravelModel, readonly p: DeliveryParams,
    private incoming: DeliveryOrder[], readonly policy: DeliveryPolicy,
  ) {
    this.search = w.router.newSearch();
  }

  addRider(node: number, shifts: [number, number][] = [[-Infinity, Infinity]]): Rider {
    const r: Rider = {
      id: this.riders.length, state: CS.OFFLINE, node, trip: null, plan: [], load: 0, online: false,
      lockFrom: Infinity, lockTo: -Infinity, token: 0, shifts, tOn: 0, onlineS: 0, dist: 0, delivered: 0,
    };
    this.riders.push(r);
    return r;
  }

  /** 开始仿真：订单在 [tStart, tStop) 内到达；之后的订单不再进入 */
  start(tStart: number, tStop: number) {
    this.tStart = tStart; this.tStop = tStop;
    while (this.nextOrder < this.incoming.length && this.incoming[this.nextOrder].t < tStart) this.nextOrder++;
    this.policy.init?.(this);
    for (const r of this.riders) {
      for (const [on, off] of r.shifts) {
        if (off <= tStart) continue;
        this.eng.at(Math.max(on, tStart), () => this.goOnline(r));
        if (off < Infinity) this.eng.at(off, () => this.goOffline(r));
      }
    }
    this.scheduleNextOrder();
    if (this.policy.batchInterval > 0) this.eng.every(this.policy.batchInterval, tStart + this.policy.batchInterval, () => this.policy.onBatch?.(this));
    this.eng.every(BIN, tStart, () => this.sample());
  }

  private scheduleNextOrder() {
    if (this.nextOrder >= this.incoming.length) return;
    const d = this.incoming[this.nextOrder];
    if (d.t >= this.tStop) return;
    this.eng.at(d.t, () => { this.nextOrder++; this.arrive(d); this.scheduleNextOrder(); });
  }

  private arrive(d: DeliveryOrder) {
    const route = this.search.route(d.o, d.d, BIKE);
    const o: Order = {
      ...d, state: OS.OPEN, rider: -1, tAssign: -1, tAtStore: -1, tPick: -1, tDeliver: -1,
      directT: route ? routeTime(route) : Infinity, directD: route ? routeDist(route) : Infinity, reassigned: 0, loadAtPick: 0,
    };
    this.orders.push(o);
    this.m.orders++; this.m.bin(o.t).orders++;
    if (!route) { o.state = OS.VOID; this.m.voided++; return; }
    this.open.push(o);
    this.policy.onOrder?.(this, o);
  }

  // ---------------- 上下线 ----------------

  private goOnline(r: Rider) {
    if (r.online) return;
    r.online = true;
    if (r.state === CS.OFFLINE) { r.tOn = this.eng.now; r.state = CS.IDLE; r.token++; this.policy.onRiderIdle?.(this, r); }
  }
  /** 下线：不再接新单，手上的计划走完后离线 */
  private goOffline(r: Rider) {
    if (!r.online) return;
    r.online = false;
    if (r.state === CS.IDLE) this.becomeFree(r);
  }
  /** 计划走完后的去向：在线则空闲，已下线则离线 */
  private becomeFree(r: Rider) {
    r.token++;
    r.lockFrom = Infinity; r.lockTo = -Infinity;
    if (r.online) { r.state = CS.IDLE; this.policy.onRiderIdle?.(this, r); }
    else if (r.state !== CS.OFFLINE) { r.state = CS.OFFLINE; r.onlineS += this.eng.now - r.tOn; }
  }

  // ---------------- 观测 ----------------

  /** 骑手能否接新单：在线，且不在离线状态 */
  canTake(r: Rider): boolean { return r.online && r.state !== CS.OFFLINE; }
  /** 骑手此刻是否处在不可打断的交接或交付中 */
  locked(r: Rider): boolean { return this.eng.now >= r.lockFrom && this.eng.now < r.lockTo; }
  /** 骑手"从哪里出发"：静止时是所在节点，行驶中是前方下一个节点 */
  posNode(r: Rider): number { return r.trip ? nextNode(r.trip, this.eng.now) : r.node; }
  /** 还要多久才到 posNode，秒 */
  posDelay(r: Rider): number { return r.trip ? Math.max(0, nextNodeTime(r.trip, this.eng.now) - this.eng.now) : 0; }
  /**
   * 到达计划第一站的时刻：行驶中是本段行程的终点时刻（相当于平台对在途骑手的实时估计）；
   * 已在店里是到店时刻，已在顾客处是到达时刻；没有计划时是现在
   */
  headArrival(r: Rider): number {
    if (r.trip) return tripEnd(r.trip);
    if (r.state === CS.AT_STORE) return r.plan[0].o.tAtStore;
    if (r.state === CS.AT_CUSTOMER) return r.lockFrom;
    return this.eng.now;
  }
  /** 位置和航向，供实时演示取用 */
  pose(r: Rider, out: Pose): Pose {
    if (r.trip) return tripPose(r.trip, this.eng.now, this.w.graph, out);
    out.lon = this.w.graph.lon[r.node]; out.lat = this.w.graph.lat[r.node]; out.speed = 0;
    return out;
  }

  // ---------------- 动作 ----------------

  private reject(why: string): false { this.m.rejectedActions++; this.lastReject = why; return false; }

  /**
   * 用 stops 整体替换骑手尚未完成的计划。不合法时拒绝并返回 false，骑手的计划不变。
   * 从计划里拿掉的未取餐订单回到未指派状态。
   */
  setPlan(r: Rider, stops: Stop[]): boolean {
    const cur = r.plan[0];
    const sameHead = !!cur && stops.length > 0 && stops[0].o === cur.o && stops[0].kind === cur.kind;
    if (this.locked(r) && !sameHead) return this.reject('骑手正在交接或交付，第一站不能变');
    if (r.state === CS.OFFLINE && stops.length > 0) return this.reject('骑手已离线');
    // 逐站核对：先取后送、每个订单各出现一次、载量不超限
    let load = r.load, carried = 0;
    const seen = new Map<Order, number>();   // 0：已取（或本来就在身上），等待送达；1：已送
    for (const s of stops) {
      const o = s.o, st = seen.get(o);
      if (o.state === OS.DONE || o.state === OS.VOID) return this.reject(`订单 ${o.id} 已结束`);
      if (o.state !== OS.OPEN && o.rider !== r.id) return this.reject(`订单 ${o.id} 在另一个骑手手里`);
      if (s.kind === PICK) {
        if (o.state === OS.PICKED) return this.reject(`订单 ${o.id} 已取餐，不能再取`);
        if (st !== undefined) return this.reject(`订单 ${o.id} 在计划里重复`);
        if (o.state === OS.OPEN && !r.online) return this.reject('骑手已下线，不能接新单');
        seen.set(o, 0);
        if (++load > this.p.capacity) return this.reject('超过载量上限');
      } else {
        if (o.state === OS.PICKED) { if (st !== undefined) return this.reject(`订单 ${o.id} 在计划里重复`); carried++; }
        else if (st !== 0) return this.reject(`订单 ${o.id} 先送后取或缺少取餐`);
        seen.set(o, 1);
        load--;
      }
    }
    for (const v of seen.values()) if (v !== 1) return this.reject('有订单只取不送');
    if (carried !== r.load) return this.reject('已取餐的订单不能从计划里去掉');
    if (r.plan.length === 0 && stops.length === 0) return true;
    // 通过。先放回被拿掉的订单，再登记新接的订单
    const now = this.eng.now;
    for (const s of r.plan) {
      const o = s.o;
      if (s.kind === PICK && o.state === OS.ASSIGNED && !seen.has(o)) {
        o.state = OS.OPEN; o.rider = -1; o.reassigned++; this.m.reassignments++;
        this.insertOpen(o);
      }
    }
    for (const s of stops) {
      const o = s.o;
      if (s.kind === PICK && o.state === OS.OPEN) {
        o.state = OS.ASSIGNED; o.rider = r.id;
        if (o.tAssign < 0) o.tAssign = now;
        const i = this.open.indexOf(o);
        if (i >= 0) this.open.splice(i, 1);
      }
    }
    r.plan = stops;
    if (sameHead && r.state !== CS.IDLE && r.state !== CS.REPOSITION) return true;   // 正在执行的那一站没变，不打断
    this.redirect(r);
    return true;
  }

  /** 未指派列表保持按订单编号（即下单顺序）升序 */
  private insertOpen(o: Order) {
    const a = this.open;
    let i = a.length;
    while (i > 0 && a[i - 1].id > o.id) i--;
    a.splice(i, 0, o);
  }

  /** 空闲骑手空驶到 node（去门店聚集区等单）。途中可以被派单打断 */
  reposition(r: Rider, node: number): boolean {
    if (!r.online || r.plan.length > 0 || (r.state !== CS.IDLE && r.state !== CS.REPOSITION)) return this.reject('只有空闲骑手可以空驶转移');
    if (node === this.posNode(r)) return this.reject('已在目的地');
    return this.moveTo(r, node, CS.REPOSITION) ? true : this.reject('目的地不可达');
  }

  /** 计划的第一站变了（或骑手原本空闲）：放下手头的事，朝新的第一站去 */
  private redirect(r: Rider) {
    if (r.plan.length === 0) {
      // 计划被清空：在途的骑手开到前方下一个节点后停下
      if (r.trip) this.moveTo(r, this.posNode(r), CS.REPOSITION);
      else this.becomeFree(r);
      return;
    }
    this.advance(r);
  }

  /** 朝计划的第一站出发；计划为空则空闲 */
  private advance(r: Rider) {
    r.lockFrom = Infinity; r.lockTo = -Infinity;
    if (r.plan.length === 0) { this.becomeFree(r); return; }
    const s = r.plan[0];
    if (!this.moveTo(r, stopNode(s), s.kind === PICK ? CS.TO_STORE : CS.TO_CUSTOMER)) throw new Error(`骑手 ${r.id} 到不了订单 ${s.o.id} 的${s.kind === PICK ? '门店' : '顾客'}`);
  }

  /** 沿最短路去 dest。行驶中改道时从前方下一个节点接上新路径 */
  private moveTo(r: Rider, dest: number, state: number): boolean {
    const now = this.eng.now;
    if (r.trip) {
      const old = r.trip;
      const route = this.search.route(nextNode(old, now), dest, BIKE);
      if (!route) return false;
      const { trip, doneDist } = rerouteTrip(old, now, route, this.travel.sample(nextNodeTime(old, now), BIKE));
      r.dist += doneDist;
      r.trip = trip;
    } else {
      const route = this.search.route(r.node, dest, BIKE);
      if (!route) return false;
      r.trip = makeTrip(route, now, this.travel.sample(now, BIKE));
    }
    r.state = state; r.token++;
    const tok = r.token;
    this.eng.at(tripEnd(r.trip), () => { if (r.token === tok) this.arriveStop(r); });
    return true;
  }

  private arriveStop(r: Rider) {
    const trip = r.trip!, now = this.eng.now;
    r.dist += tripDist(trip);
    r.node = trip.nodes[trip.nodes.length - 1];
    r.trip = null;
    if (r.state === CS.REPOSITION || r.plan.length === 0) { this.becomeFree(r); return; }
    const s = r.plan[0], o = s.o;
    r.token++;
    const tok = r.token;
    if (s.kind === PICK) {
      r.state = CS.AT_STORE;
      o.tAtStore = now;
      r.lockFrom = Math.max(now, o.ready); r.lockTo = r.lockFrom + this.p.pickup_s;
      this.eng.at(r.lockTo, () => { if (r.token === tok) this.pickup(r, o); });
    } else {
      r.state = CS.AT_CUSTOMER;
      r.lockFrom = now; r.lockTo = now + this.p.dropoff_s;
      this.eng.at(r.lockTo, () => { if (r.token === tok) this.deliver(r, o); });
    }
  }

  private pickup(r: Rider, o: Order) {
    o.state = OS.PICKED; o.tPick = this.eng.now;
    o.loadAtPick = r.load;
    this.m.picked++;
    if (r.load > 0) this.m.bundled++;
    r.load++;
    if (r.load > this.m.maxLoad) this.m.maxLoad = r.load;
    r.plan.shift();
    this.advance(r);
  }

  private deliver(r: Rider, o: Order) {
    const now = this.eng.now, m = this.m;
    o.state = OS.DONE; o.tDeliver = now;
    r.load--; r.delivered++;
    m.delivered++;
    const late = Math.max(0, now - o.due);
    m.durations.push(now - o.t); m.lates.push(late);
    if (now <= o.due) m.onTime++;
    // 餐品等待：出餐到骑手到店；到店等待：骑手到店到出餐。两者一正一零
    m.foodWaits.push(Math.max(0, o.tAtStore - o.ready));
    m.riderWaits.push(Math.max(0, o.ready - o.tAtStore));
    // 理想时长：一个骑手在出餐时刻正好等在店里，取了直接送，按期望骑行速度
    const ideal = o.ready - o.t + this.p.pickup_s + o.directT * this.travel.expected(o.ready, BIKE) + this.p.dropoff_s;
    m.ideals.push(ideal);
    if (ideal > o.due - o.t) m.idealLate++;
    const b = m.bin(o.t); b.delivered++; b.durSum += now - o.t; if (late > 0) b.late++;
    r.plan.shift();
    this.advance(r);
  }

  // ---------------- 指标 ----------------

  private sample() {
    const b = this.m.bin(this.eng.now);
    b.states.fill(0);
    let online = 0, assigned = 0;
    for (const r of this.riders) { b.states[r.state]++; if (r.state !== CS.OFFLINE) online++; }
    for (const o of this.orders) if (o.state === OS.ASSIGNED) assigned++;
    b.open = this.open.length; b.assigned = assigned; b.online = online;
  }

  /** 骑手累计在线小时数（含下线后把手上订单送完的时间） */
  onlineHours(): number {
    let s = 0;
    for (const r of this.riders) s += r.onlineS + (r.state !== CS.OFFLINE ? this.eng.now - r.tOn : 0);
    return s / 3600;
  }

  /** 全程汇总指标。结束时仍未送达的订单计入 unfinished */
  summary() {
    const m = this.m;
    const q = (a: number[], f: number) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(f * s.length))]; };
    const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
    const r = (v: number, d = 3) => Math.round(v * 10 ** d) / 10 ** d;
    let dist = 0;
    for (const rd of this.riders) dist += rd.dist + (rd.trip ? tripDistAt(rd.trip, this.eng.now) : 0);
    const hours = this.onlineHours();
    return {
      orders: m.orders, delivered: m.delivered, void_orders: m.voided,
      unfinished: m.orders - m.delivered - m.voided,
      on_time_rate: r(m.delivered ? m.onTime / m.delivered : 0, 4),
      duration_mean_s: r(avg(m.durations), 1), duration_p50_s: r(q(m.durations, 0.5), 1),
      duration_p90_s: r(q(m.durations, 0.9), 1), duration_p95_s: r(q(m.durations, 0.95), 1),
      late_mean_s: r(avg(m.lates), 1), late_p95_s: r(q(m.lates, 0.95), 1),
      food_wait_mean_s: r(avg(m.foodWaits), 1), rider_wait_mean_s: r(avg(m.riderWaits), 1),
      ideal_duration_mean_s: r(avg(m.ideals), 1),
      // 准时率的上限：1 − 理想时长就已超时的订单占比
      on_time_rate_ideal: r(m.delivered ? 1 - m.idealLate / m.delivered : 0, 4),
      km_total: r(dist / 1000, 1),
      km_per_order: r(m.delivered ? dist / 1000 / m.delivered : 0, 3),
      rider_hours: r(hours, 1),
      orders_per_rider_hour: r(hours > 0 ? m.delivered / hours : 0, 3),
      bundle_rate: r(m.picked ? m.bundled / m.picked : 0, 4),
      max_load: m.maxLoad,
      reassignments: m.reassignments,
      rejected_actions: m.rejectedActions,
    };
  }
}
