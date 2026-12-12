// 外卖内核和基线策略的单测：订单生命周期、计划的合法性检查（应被拒绝的对照组）、改派、改道、上下线、
// 最优插入和顺序枚举与暴力解对照、守恒、可复现。
import test from 'node:test';
import assert from 'node:assert/strict';
import { gridGraph } from './helpers.ts';
import { makeWorld, type World } from '../sim-core/world.ts';
import { Engine } from '../sim-core/engine.ts';
import { Rng } from '../sim-core/rng.ts';
import { TravelModel, tripIndexAt } from '../sim-core/motion.ts';
import { BIKE, routeDist, routeTime } from '../sim-core/routing.ts';
import { DeliverySim, CS, OS, PICK, DROP, stopNode, type DeliveryParams, type DeliveryPolicy, type Order, type Rider, type Stop } from '../sim-core/delivery.ts';
import type { DeliveryOrder } from '../demand/delivery.ts';
import { checkDelivery, shiftsOf } from '../experiments/lib/delivery-run.ts';
import { D_DEFAULT, RiderIndex, bestInsertion, bestSequence, costCtx, currentCost, planCost, type CostCtx } from '../policies/delivery/common.ts';
import { makeDeliveryPolicy } from '../policies/delivery/index.ts';

const NX = 12, NY = 12;
const world: World = makeWorld(gridGraph(NX, NY, 500));
const id = (i: number, j: number) => j * NX + i;
const P: DeliveryParams = { capacity: 4, pickup_s: 60, dropoff_s: 90 };
const flat = (cv = 0, seed = 7) => new TravelModel(new Array(24).fill(1), 1, cv, new Rng(seed).derive('travel'));
const NONE: DeliveryPolicy = { name: '无', batchInterval: 0 };
const T = (a: number, b: number) => routeTime(world.router.route(a, b, BIKE)!);
const D = (a: number, b: number) => routeDist(world.router.route(a, b, BIKE)!);
/** 订单：下单时刻 t，门店 o，顾客 d，出餐估计和实际出餐在下单后 est、act 秒，承诺 due 秒 */
const ord = (i: number, t: number, o: number, d: number, est = 300, act = est, due = 1800): DeliveryOrder => ({ id: i, t, store: 0, o, d, readyEst: t + est, ready: t + act, due: t + due });
const pd = (o: Order): Stop[] => [{ o, kind: PICK }, { o, kind: DROP }];

function build(policy: DeliveryPolicy, orders: DeliveryOrder[], p: Partial<DeliveryParams> = {}, travel = flat()) {
  const eng = new Engine();
  const sim = new DeliverySim(world, eng, travel, { ...P, ...p }, orders, policy);
  return { eng, sim };
}

test('单骑手单订单：到店、等餐、取走、送达的时刻和各项指标与手算一致', () => {
  const start = id(0, 0), o = id(3, 3), d = id(8, 5);
  // 骑手先到店：出餐在下单后 900 秒，骑手早就到了
  {
    const policy: DeliveryPolicy = { ...NONE, onOrder(sim, q) { assert.ok(sim.setPlan(sim.riders[0], pd(q))); } };
    const { eng, sim } = build(policy, [ord(0, 100, o, d, 600, 900)]);
    sim.addRider(start);
    sim.start(0, 3600); eng.runUntil(7200);
    const q = sim.orders[0];
    assert.equal(q.state, OS.DONE);
    assert.ok(Math.abs(q.tAtStore - (100 + T(start, o))) < 1e-9);
    assert.ok(q.tAtStore < q.ready);
    assert.ok(Math.abs(q.tPick - (q.ready + P.pickup_s)) < 1e-9);
    assert.ok(Math.abs(q.tDeliver - (q.tPick + T(o, d) + P.dropoff_s)) < 1e-9);
    const s = sim.summary();
    assert.equal(s.delivered, 1); assert.equal(s.unfinished, 0); assert.equal(s.on_time_rate, 1);
    assert.ok(Math.abs(s.duration_mean_s - (q.tDeliver - 100)) < 0.06);
    assert.equal(s.food_wait_mean_s, 0);
    assert.ok(Math.abs(s.rider_wait_mean_s - (q.ready - q.tAtStore)) < 0.06);
    // 理想时长：出餐 900 + 交接 + 直达 + 交付。这一单骑手先到店，实际时长正好等于理想时长
    assert.ok(Math.abs(s.ideal_duration_mean_s - s.duration_mean_s) < 0.11);
    assert.ok(Math.abs(s.km_total - (D(start, o) + D(o, d)) / 1000) < 0.06);
    assert.equal(sim.riders[0].state, CS.IDLE);
    assert.equal(sim.riders[0].node, d);
    assert.deepEqual(checkDelivery(sim), []);
  }
  // 餐等人：出餐在下单后 10 秒，骑手到店时餐已经放了一会儿；承诺时间很短，超时
  {
    const policy: DeliveryPolicy = { ...NONE, onOrder(sim, q) { assert.ok(sim.setPlan(sim.riders[0], pd(q))); } };
    const { eng, sim } = build(policy, [ord(0, 100, o, d, 10, 10, 300)]);
    sim.addRider(start);
    sim.start(0, 3600); eng.runUntil(7200);
    const q = sim.orders[0];
    assert.ok(Math.abs(q.tPick - (q.tAtStore + P.pickup_s)) < 1e-9);
    const s = sim.summary();
    assert.ok(Math.abs(s.food_wait_mean_s - (q.tAtStore - q.ready)) < 0.06);
    assert.equal(s.rider_wait_mean_s, 0);
    assert.equal(s.on_time_rate, 0);
    assert.ok(Math.abs(s.late_mean_s - (q.tDeliver - q.due)) < 0.06);
  }
});

test('对照组：不合法的计划被拒绝，骑手的计划不变', () => {
  const orders = [ord(0, 0, id(2, 2), id(5, 5), 2000, 2000), ord(1, 0, id(3, 2), id(6, 6), 2000, 2000), ord(2, 0, id(4, 2), id(7, 7), 2000, 2000), ord(3, 0, id(1, 1), id(2, 1), 5, 5)];
  const { eng, sim } = build(NONE, orders, { capacity: 2 });
  const a = sim.addRider(id(0, 0)), b = sim.addRider(id(11, 11)), off = sim.addRider(id(5, 0), [[0, 50]]);
  sim.start(0, 3600); eng.runUntil(1);
  const [q0, q1, q2, q3] = sim.orders;
  const rejected = (r: Rider, stops: Stop[], why: RegExp) => {
    const before = sim.m.rejectedActions, plan = r.plan;
    assert.equal(sim.setPlan(r, stops), false);
    assert.equal(sim.m.rejectedActions, before + 1);
    assert.match(sim.lastReject, why);
    assert.equal(r.plan, plan);
  };
  rejected(a, [{ o: q0, kind: DROP }, { o: q0, kind: PICK }], /先送后取/);
  rejected(a, [{ o: q0, kind: PICK }], /只取不送/);
  rejected(a, [{ o: q0, kind: PICK }, { o: q0, kind: PICK }, { o: q0, kind: DROP }], /重复/);
  rejected(a, [{ o: q0, kind: PICK }, { o: q1, kind: PICK }, { o: q2, kind: PICK }, { o: q0, kind: DROP }, { o: q1, kind: DROP }, { o: q2, kind: DROP }], /载量/);
  // 载量为 2 时，取两单、送一单、再取一单是合法的
  assert.ok(sim.setPlan(a, [{ o: q0, kind: PICK }, { o: q1, kind: PICK }, { o: q0, kind: DROP }, { o: q2, kind: PICK }, { o: q1, kind: DROP }, { o: q2, kind: DROP }]));
  assert.equal(q0.state, OS.ASSIGNED); assert.equal(q0.rider, a.id); assert.equal(sim.open.length, 1);
  rejected(b, pd(q0), /另一个骑手/);
  // 下线之后的骑手不能接新单
  eng.runUntil(60);
  assert.equal(off.state, CS.OFFLINE);
  rejected(off, pd(q3), /离线|下线/);
  // b 取走 q3 之后：q3 不能从计划里去掉，也不能再取一次
  assert.ok(sim.setPlan(b, pd(q3)));
  eng.runUntil(T(id(11, 11), id(1, 1)) + 60 + P.pickup_s + 1);
  assert.equal(q3.state, OS.PICKED);
  rejected(b, [], /不能从计划里去掉/);
  rejected(b, pd(q3), /已取餐/);
  // 交付过程中第一站不能变
  eng.runUntil(q3.tPick + T(id(1, 1), id(2, 1)) + 1);
  assert.equal(b.state, CS.AT_CUSTOMER);
  assert.ok(sim.locked(b));
  rejected(b, [], /第一站不能变/);
  eng.runUntil(q3.tPick + T(id(1, 1), id(2, 1)) + P.dropoff_s + 1);
  assert.equal(q3.state, OS.DONE);
  rejected(b, pd(q3), /已结束/);
  assert.deepEqual(checkDelivery(sim), []);
});

test('改派：未取餐的订单可以从一个骑手拿给另一个，拿掉后回到未指派列表', () => {
  const o = id(6, 6), d = id(8, 8);
  const { eng, sim } = build(NONE, [ord(0, 0, id(1, 1), id(2, 2), 3000, 3000), ord(1, 10, o, d, 100, 100)]);
  const far = sim.addRider(id(0, 11)), near = sim.addRider(id(6, 5));
  sim.start(0, 3600); eng.runUntil(20);
  const q = sim.orders[1];
  assert.ok(sim.setPlan(far, pd(q)));
  assert.deepEqual(sim.open.map((x) => x.id), [0]);
  eng.runUntil(50);
  assert.equal(far.state, CS.TO_STORE);
  // 拿掉：订单回到未指派，列表仍按下单顺序；骑手开到前方下一个节点后空闲
  assert.ok(sim.setPlan(far, []));
  assert.equal(q.state, OS.OPEN); assert.equal(q.rider, -1); assert.equal(q.reassigned, 1);
  assert.deepEqual(sim.open.map((x) => x.id), [0, 1]);
  assert.ok(sim.setPlan(near, pd(q)));
  eng.runUntil(3000);
  assert.equal(q.state, OS.DONE);
  assert.equal(near.delivered, 1); assert.equal(far.delivered, 0);
  assert.equal(far.state, CS.IDLE); assert.equal(far.trip, null);
  assert.ok(far.dist > 0 && far.dist <= 500 + 1e-9);
  assert.equal(sim.summary().reassignments, 1);
  assert.equal(q.tAssign, 20);
  assert.deepEqual(checkDelivery(sim), []);
});

test('第一站不变时，替换计划不打断正在进行的等餐', () => {
  const o = id(3, 3);
  const { eng, sim } = build(NONE, [ord(0, 0, o, id(5, 5), 300, 1000), ord(1, 0, o, id(6, 3), 300, 1000)]);
  const r = sim.addRider(id(3, 2));
  sim.start(0, 3600); eng.runUntil(1);
  const [q0, q1] = sim.orders;
  assert.ok(sim.setPlan(r, pd(q0)));
  eng.runUntil(500);
  assert.equal(r.state, CS.AT_STORE);
  const tok = r.token;
  // 追加第二单，第一站仍是取 q0
  assert.ok(sim.setPlan(r, [{ o: q0, kind: PICK }, { o: q1, kind: PICK }, { o: q0, kind: DROP }, { o: q1, kind: DROP }]));
  assert.equal(r.token, tok);
  eng.runUntil(3600);
  assert.ok(Math.abs(q0.tPick - (1000 + P.pickup_s)) < 1e-9);
  // 第二单在同一家店，骑手已在店里，交接紧接着进行
  assert.ok(Math.abs(q1.tPick - (q0.tPick + P.pickup_s)) < 1e-9);
  assert.equal(q1.loadAtPick, 1);
  assert.equal(sim.summary().bundle_rate, 0.5);
  assert.equal(sim.summary().max_load, 2);
  assert.deepEqual(checkDelivery(sim), []);
});

test('途中改道：里程等于已走的路加新路，等餐中被改派走的骑手没有取到餐', () => {
  const start = id(0, 0), x = id(10, 0), y = id(4, 6), yd = id(6, 8);
  const { eng, sim } = build(NONE, [ord(0, 0, x, id(10, 3), 100, 100), ord(1, 0, y, yd, 100, 100)]);
  const r = sim.addRider(start);
  sim.start(0, 7200); eng.runUntil(1);
  const [q0, q1] = sim.orders;
  assert.ok(sim.setPlan(r, pd(q0)));
  const old = r.trip!;
  eng.runUntil(300);
  const k = tripIndexAt(old, 300), split = old.nodes[k + 1];
  // 改成先送 q1，q0 放回
  assert.ok(sim.setPlan(r, pd(q1)));
  assert.equal(q0.state, OS.OPEN);
  eng.runUntil(7000);
  assert.equal(q1.state, OS.DONE);
  const expect = old.cumD[k + 1] + D(split, y) + D(y, yd);
  assert.ok(Math.abs(r.dist - expect) < 1e-6, `${r.dist} 对 ${expect}`);
  assert.ok(Math.abs(sim.summary().km_total - expect / 1000) < 0.06);
  assert.equal(sim.summary().unfinished, 1);
  assert.deepEqual(checkDelivery(sim), []);
});

test('上下线：下线后把手上的单送完再离线，在线时长算到离线为止；时刻表由各钟点在线人数得到', () => {
  const o = id(2, 2), d = id(9, 9);
  const policy: DeliveryPolicy = { ...NONE, onOrder(sim, q) { sim.setPlan(sim.riders[0], pd(q)); } };
  const { eng, sim } = build(policy, [ord(0, 500, o, d, 100, 100), ord(1, 1500, o, d, 100, 100)]);
  const r = sim.addRider(id(0, 0), [[0, 1000]]);
  sim.start(0, 3600); eng.runUntil(7200);
  const q = sim.orders[0];
  assert.equal(q.state, OS.DONE);
  assert.ok(q.tDeliver > 1000);
  assert.equal(r.state, CS.OFFLINE);
  assert.ok(Math.abs(sim.onlineHours() - q.tDeliver / 3600) < 1e-9);
  // 第二单来的时候骑手已离线，派不出去
  assert.equal(sim.orders[1].state, OS.OPEN);
  assert.equal(sim.m.rejectedActions, 1);
  assert.deepEqual(checkDelivery(sim), []);
  // 时刻表
  const online = new Array(24).fill(0); online[1] = 3; online[2] = 3; online[4] = 1;
  assert.deepEqual(shiftsOf(0, online, 0, 86400), [[3600, 10800], [14400, 18000]]);
  assert.deepEqual(shiftsOf(2, online, 0, 86400), [[3600, 10800]]);
  assert.deepEqual(shiftsOf(3, online, 0, 86400), []);
});

/** 随机订单：门店集中在少数几个节点上，顾客在附近 */
function randomOrders(n: number, tEnd: number, rng: Rng, due = 1800): DeliveryOrder[] {
  const stores = Array.from({ length: 8 }, () => rng.int(world.router.n));
  const out: DeliveryOrder[] = [];
  for (let i = 0; i < n; i++) {
    const o = stores[rng.int(stores.length)]; let d = rng.int(world.router.n);
    while (d === o) d = rng.int(world.router.n);
    const est = rng.uniform(200, 600);
    out.push(ord(0, rng.uniform(0, tEnd), o, d, est, est * rng.uniform(0.6, 1.6), due));
  }
  out.sort((a, b) => a.t - b.t).forEach((r, i) => { r.id = i; });
  return out;
}

/** 暴力：把一份站点序列按路网时间逐段算出 ff，再求代价 */
function costOf(seq: Stop[], t0: number, c: CostCtx): number {
  const ff = seq.map((s, i) => (i === 0 ? 0 : T(stopNode(seq[i - 1]), stopNode(s))));
  return planCost(seq, ff, t0, c);
}

test('最优插入与暴力枚举全部插入位置的结果一致', () => {
  const rng = new Rng(11);
  let checked = 0;
  for (let trial = 0; trial < 40; trial++) {
    const orders = randomOrders(5, 10, rng, 900 + rng.int(1500));
    const { eng, sim } = build(NONE, orders);
    const r = sim.addRider(rng.int(world.router.n));
    sim.start(0, 100); eng.runUntil(20);
    // 骑手已有的计划：前 m 个订单随机排成一个合法顺序
    const m = 1 + rng.int(3), have = sim.orders.slice(0, m), q = sim.orders[4];
    const seq: Stop[] = [];
    const pending = have.map((o) => ({ o, picked: false }));
    while (pending.length) {
      const i = rng.int(pending.length), e = pending[i];
      if (!e.picked) { seq.push({ o: e.o, kind: PICK }); e.picked = true; } else { seq.push({ o: e.o, kind: DROP }); pending.splice(i, 1); }
    }
    seq.forEach((s, i) => { s.ff = i === 0 ? 0 : T(stopNode(seq[i - 1]), stopNode(s)); });
    assert.ok(sim.setPlan(r, seq), sim.lastReject);
    eng.runUntil(20 + rng.uniform(0, 60));
    if (r.plan.length !== seq.length) continue;   // 第一站已经完成的情形另算，这里只比对计划原样的时刻
    const c = costCtx(sim, D_DEFAULT);
    const A = world.router.newSearch(), B = world.router.newSearch();
    A.reach(q.o, BIKE, Infinity); B.reach(q.d, BIKE, Infinity);
    const ins = bestInsertion(sim, r, q, A, B, c, 5, { ff: [], seq: [] });
    // 暴力
    const t0 = sim.headArrival(r), base = costOf(r.plan, t0, c);
    assert.ok(Math.abs(base - currentCost(sim, r, c, [])) < 1e-6);
    let best = Infinity;
    const L = r.plan.length;
    for (let i = 1; i <= L; i++) for (let j = i; j <= L; j++) {
      const s2: Stop[] = [...r.plan.slice(0, i), { o: q, kind: PICK }, ...r.plan.slice(i, j), { o: q, kind: DROP }, ...r.plan.slice(j)];
      let load = r.load, ok = true;
      for (const s of s2) { load += s.kind === PICK ? 1 : -1; if (load > P.capacity) ok = false; }
      if (ok) best = Math.min(best, costOf(s2, t0, c) - base);
    }
    if (best === Infinity) { assert.equal(ins, null); continue; }
    assert.ok(ins);
    assert.ok(Math.abs(ins.cost - best) < 1e-6, `第 ${trial} 组：${ins.cost} 对 ${best}`);
    // 返回的计划里各站的 ff 与路网时间一致，且内核接受
    ins.stops.forEach((s, i) => { if (i > 0) assert.ok(Math.abs(s.ff! - T(stopNode(ins.stops[i - 1]), stopNode(s))) < 1e-9); });
    assert.ok(sim.setPlan(r, ins.stops), sim.lastReject);
    checked++;
  }
  assert.ok(checked >= 25, `只比对了 ${checked} 组`);
});

test('空闲骑手的插入代价等于"去店、等餐、直送"的手算值；超过订单数上限时不可插入', () => {
  const o = id(4, 4), d = id(8, 4), start = id(0, 4);
  const { eng, sim } = build(NONE, [ord(0, 0, o, d, 400, 400, 800), ord(1, 0, o, id(4, 8), 400, 400)]);
  const r = sim.addRider(start);
  sim.start(0, 100); eng.runUntil(10);
  const [q, q2] = sim.orders;
  const c = costCtx(sim, D_DEFAULT);
  const A = world.router.newSearch(), B = world.router.newSearch();
  A.reach(q.o, BIKE, Infinity); B.reach(q.d, BIKE, Infinity);
  const ins = bestInsertion(sim, r, q, A, B, c, 5, { ff: [], seq: [] })!;
  const tDone = Math.max(10 + T(start, o), 400) + P.pickup_s + T(o, d) + P.dropoff_s;
  const expect = tDone - 0 + D_DEFAULT.late_weight * (tDone - 800) + D_DEFAULT.dur_weight * (tDone - 10);
  assert.ok(tDone > 800);
  assert.ok(Math.abs(ins.cost - expect) < 1e-6);
  assert.ok(sim.setPlan(r, ins.stops));
  // 计划里已有一单，上限为 1 时第二单插不进去
  A.reach(q2.o, BIKE, Infinity); B.reach(q2.d, BIKE, Infinity);
  assert.equal(bestInsertion(sim, r, q2, A, B, c, 1, { ff: [], seq: [] }), null);
  assert.ok(bestInsertion(sim, r, q2, A, B, c, 2, { ff: [], seq: [] }));
  // 搜索范围太小，够不到骑手计划里的站点时也不可插入
  A.reach(q2.o, BIKE, 10); B.reach(q2.d, BIKE, 10);
  assert.equal(bestInsertion(sim, r, q2, A, B, c, 2, { ff: [], seq: [] }), null);
});

test('三单以内的顺序枚举与暴力全排列的结果一致', () => {
  const rng = new Rng(23);
  const perms = <X>(a: X[]): X[][] => (a.length <= 1 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p])));
  for (let trial = 0; trial < 30; trial++) {
    const n = 1 + rng.int(3);
    const orders = randomOrders(n + 1, 10, rng, 600 + rng.int(1200));
    const { eng, sim } = build(NONE, orders);
    sim.addRider(0);
    sim.start(0, 100); eng.runUntil(50);
    const c = costCtx(sim, D_DEFAULT);
    const startNode = rng.int(world.router.n), cap = 1 + rng.int(3);
    // 一半的情形里，多出来的那个订单已经在骑手身上（只有送达一站）
    const onboard = trial % 2 === 0 ? sim.orders[n] : null;
    const load0 = onboard ? 1 : 0;
    const stops: Stop[] = sim.orders.slice(0, n).flatMap((o) => pd(o));
    if (onboard) stops.push({ o: onboard, kind: DROP });
    const got = bestSequence(stops, T, c, { keepHead: false, t0: 50, node: startNode }, load0, cap);
    let best = Infinity;
    for (const p of perms(stops)) {
      let load = load0, ok = true;
      const picked = new Set<Order>();
      for (const s of p) {
        if (s.kind === PICK) { picked.add(s.o); if (++load > cap) ok = false; }
        else { if (s.o !== onboard && !picked.has(s.o)) ok = false; load--; }
      }
      if (!ok) continue;
      best = Math.min(best, costOf(p, 50 + T(startNode, stopNode(p[0])) * c.scale, c));
    }
    if (best === Infinity) { assert.equal(got, null); continue; }
    assert.ok(got);
    assert.ok(Math.abs(got.cost - best) < 1e-6, `第 ${trial} 组：${got.cost} 对 ${best}`);
    assert.equal(got.stops.length, stops.length);
  }
  // 固定第一站：结果的第一站不变，代价不低于不固定时的最优
  const { eng, sim } = build(NONE, randomOrders(3, 10, rng));
  sim.addRider(0); sim.start(0, 100); eng.runUntil(50);
  const c = costCtx(sim, D_DEFAULT);
  const stops = sim.orders.flatMap((o) => pd(o));
  const kept = bestSequence(stops, T, c, { keepHead: true, t0: 80 }, 0, 3)!;
  assert.equal(kept.stops[0].o, stops[0].o); assert.equal(kept.stops[0].kind, PICK);
  let best = Infinity;
  for (const p of perms(stops.slice(1))) {
    const seq = [stops[0], ...p];
    const seen = new Set<Order>(); let ok = true;
    for (const s of seq) { if (s.kind === PICK) seen.add(s.o); else if (!seen.has(s.o)) ok = false; }
    if (ok) best = Math.min(best, costOf(seq, 80, c));
  }
  assert.ok(Math.abs(kept.cost - best) < 1e-6);
});

test('骑手索引：按当前位置和计划终点都能找到，每个骑手只出现一次，离线的不在其中', () => {
  const { eng, sim } = build(NONE, [ord(0, 0, id(1, 0), id(10, 10), 50, 50)]);
  const a = sim.addRider(id(0, 0)), b = sim.addRider(id(5, 5)); sim.addRider(id(10, 9), [[5000, 6000]]);
  sim.start(0, 100); eng.runUntil(1);
  assert.ok(sim.setPlan(a, pd(sim.orders[0])));
  const idx = new RiderIndex(sim); idx.build();
  const s = world.router.newSearch(), out: Rider[] = [];
  // 从 a 的计划终点附近搜：a 因终点在此被找到；离线的骑手虽然就在旁边，不在索引里
  s.reach(id(10, 10), BIKE, 200);
  assert.deepEqual(idx.near(s, 200, 9, 200, 9, () => true, out).map((r) => r.id), [a.id]);
  s.reach(id(5, 5), BIKE, 5000);
  assert.deepEqual(idx.near(s, 5000, 9, 5000, 9, () => true, out).map((r) => r.id).sort(), [a.id, b.id]);
  // 两类分开计数：只要空闲的，或只要有单的
  assert.deepEqual(idx.near(s, 5000, 0, 5000, 9, () => true, out).map((r) => r.id), [b.id]);
  assert.deepEqual(idx.near(s, 5000, 9, 5000, 0, () => true, out).map((r) => r.id), [a.id]);
  // 空闲骑手的范围单独算：b 就在搜索起点，范围为 0 也能找到；a 在范围之外
  assert.deepEqual(idx.near(s, 100, 9, 0, 9, () => true, out).map((r) => r.id), [b.id]);
  idx.build(true);
  assert.deepEqual(idx.near(s, 5000, 9, 5000, 9, () => true, out).map((r) => r.id), [b.id]);
});

function runPolicy(name: string, seed: number, riders: number, n: number, opts: Record<string, unknown> = {}) {
  const rng = new Rng(seed);
  const orders = randomOrders(n, 3600, rng.derive('orders'));
  const { eng, sim } = build(makeDeliveryPolicy(name, opts, {}), orders, {}, flat(0.15, seed));
  const init = rng.derive('init');
  for (let i = 0; i < riders; i++) sim.addRider(init.int(world.router.n), i % 3 === 0 ? [[0, 2400]] : [[0, Infinity]]);
  sim.start(0, 3600); eng.runUntil(3600 + 7200);
  return sim;
}

for (const name of ['D0', 'D1', 'D2']) {
  test(`${name}：守恒检查通过，没有被拒动作，订单全部送达，同种子两次运行结果相同`, () => {
    const sim = runPolicy(name, 5, 40, 120);
    assert.deepEqual(checkDelivery(sim), []);
    const s = sim.summary();
    assert.equal(s.rejected_actions, 0);
    assert.equal(s.unfinished, 0);
    assert.equal(s.delivered, 120);
    assert.ok(s.max_load <= P.capacity);
    if (name === 'D0') { assert.equal(s.max_load, 1); assert.equal(s.bundle_rate, 0); }
    // 先取后送：逐单核对
    for (const o of sim.orders) assert.ok(o.tAtStore <= o.tPick && o.tPick < o.tDeliver && o.tPick >= o.ready + P.pickup_s - 1e-9);
    assert.equal(JSON.stringify(runPolicy(name, 5, 40, 120).summary()), JSON.stringify(s));
    // 换一个种子结果不同（确认随机数确实起作用）
    assert.notEqual(JSON.stringify(runPolicy(name, 6, 40, 120).summary()), JSON.stringify(s));
  });
}

test('对照组：骑手太少时订单送不完，但约束仍不被突破', () => {
  for (const name of ['D0', 'D1', 'D2']) {
    const sim = runPolicy(name, 9, 2, 300);
    const s = sim.summary();
    assert.ok(s.unfinished > 0, `${name} 居然全送完了`);
    assert.ok(s.unfinished > 100);
    assert.ok(s.max_load <= P.capacity);
    assert.equal(s.rejected_actions, 0);
    assert.deepEqual(checkDelivery(sim), []);
  }
});

test('订单数上限 plan_max 起作用：设为 1 时 D1 不并单', () => {
  const s = runPolicy('D1', 5, 30, 200, { plan_max: 1 }).summary();
  assert.equal(s.max_load, 1);
  assert.equal(s.bundle_rate, 0);
});
