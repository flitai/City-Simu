// 外卖前瞻策略（D3、D4、D5）的单测，对应 docs/dispatch/30-delivery-design.md 第 5.1 节的 T1 到 T14。
import test from 'node:test';
import assert from 'node:assert/strict';
import { gridGraph } from './helpers.ts';
import { makeWorld, type World } from '../sim-core/world.ts';
import { Engine } from '../sim-core/engine.ts';
import { Rng } from '../sim-core/rng.ts';
import { TravelModel } from '../sim-core/motion.ts';
import { BIKE, routeTime } from '../sim-core/routing.ts';
import { DeliverySim, CS, OS, PICK, DROP, stopNode, type DeliveryParams, type DeliveryPolicy, type Order, type Rider, type Stop } from '../sim-core/delivery.ts';
import { DeliveryDemandModel, type DeliveryDemandParams, type DeliveryOrder, type Store } from '../demand/delivery.ts';
import type { ZoneFeatures } from '../demand/features.ts';
import { checkDelivery } from '../experiments/lib/delivery-run.ts';
import { D_DEFAULT, RiderIndex, bestSequence, costCtx, planCost, type CostCtx } from '../policies/delivery/common.ts';
import { BUNDLE_DEFAULT, formBundles, pairUnit, type BundleOpts } from '../policies/delivery/bundle.ts';
import { D3_DEFAULT, globalPrice, type AdvPolicy } from '../policies/delivery/d3-bundle.ts';
import { ZonePrice, type ZoneOpts } from '../policies/delivery/d5-value.ts';
import { makeDeliveryPolicy } from '../policies/delivery/index.ts';
import type { DeliveryEnv } from '../policies/delivery/env.ts';

const NX = 12, NY = 12;
const world: World = makeWorld(gridGraph(NX, NY, 500));
const id = (i: number, j: number) => j * NX + i;
const P: DeliveryParams = { capacity: 4, pickup_s: 60, dropoff_s: 90 };
const flat = (cv = 0, seed = 7) => new TravelModel(new Array(24).fill(1), 1, cv, new Rng(seed).derive('travel'));
const NONE: DeliveryPolicy = { name: '无', batchInterval: 0 };
const T = (a: number, b: number) => (a === b ? 0 : routeTime(world.router.route(a, b, BIKE)!));
const ord = (i: number, t: number, o: number, d: number, est = 300, act = est, due = 1800): DeliveryOrder => ({ id: i, t, store: 0, o, d, readyEst: t + est, ready: t + act, due: t + due });
const pd = (o: Order): Stop[] => [{ o, kind: PICK }, { o, kind: DROP }];
const near = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) < eps;

function build(policy: DeliveryPolicy, orders: DeliveryOrder[], p: Partial<DeliveryParams> = {}, travel = flat()) {
  const eng = new Engine();
  const sim = new DeliverySim(world, eng, travel, { ...P, ...p }, orders, policy);
  return { eng, sim };
}
const X = world.router.x, Y = world.router.y;
const TAU0 = BUNDLE_DEFAULT.deadhead_s;

test('T1 骑手时间价格：空闲比例为 0、f_0 的一半、f_0、1 时与手算一致，离线骑手不计', () => {
  // 10 个在线骑手加 1 个离线的；busy 个骑手手上有单
  const price = (busy: number) => {
    const { eng, sim } = build(NONE, Array.from({ length: 10 }, (_, i) => ord(i, 0, id(1, 1), id(6, 6))));
    for (let i = 0; i < 10; i++) sim.addRider(id(i, 0));
    sim.addRider(id(0, 5), [[5000, 6000]]);
    sim.start(0, 100); eng.runUntil(1);
    for (let i = 0; i < busy; i++) assert.ok(sim.setPlan(sim.riders[i], pd(sim.orders[i])));
    return globalPrice(sim, 2, 0.2);
  };
  assert.ok(near(price(10), 2));     // 空闲比例 0
  assert.ok(near(price(9), 1));      // 空闲比例 0.1 = f_0 的一半
  assert.ok(near(price(8), 0));      // 空闲比例 0.2 = f_0
  assert.equal(price(0), 0);         // 全部空闲
  assert.equal(price(5), 0);
});

test('T2 骑手索引登记待取餐站：位置和计划终点都远的骑手，在他要去取餐的店附近能找到；取完之后找不到', () => {
  const store = id(6, 6);
  const { eng, sim } = build(NONE, [ord(0, 0, store, id(11, 0), 50, 50)]);
  const a = sim.addRider(id(0, 0));
  sim.start(0, 100); eng.runUntil(1);
  assert.ok(sim.setPlan(a, pd(sim.orders[0])));
  const idx = new RiderIndex(sim), s = world.router.newSearch(), out: Rider[] = [];
  const find = (pickups: boolean) => {
    idx.build(false, pickups);
    s.reach(id(6, 5), BIKE, 900);
    // 按位置和终点找：范围 150 秒以内没有人
    assert.deepEqual(idx.near(s, 150, 9, 150, 9, () => true, out).map((r) => r.id), []);
    return idx.nearPickups(s, 150, 9, () => true, out).map((r) => r.id);
  };
  assert.deepEqual(find(true), [a.id]);
  // 对照：不登记取餐站时找不到
  assert.deepEqual(find(false), []);
  // 范围不够时找不到（店在一条边以外，约 91 秒）
  idx.build(false, true); s.reach(id(6, 5), BIKE, 900); idx.near(s, 0, 0, 0, 0, () => true, out);
  assert.deepEqual(idx.nearPickups(s, 60, 9, () => true, out), []);
  // 已经按位置找到的不重复追加
  idx.build(false, true); s.reach(id(0, 0), BIKE, 3000);
  assert.deepEqual(idx.near(s, 3000, 9, 3000, 9, () => true, out).map((r) => r.id), [a.id]);
  assert.deepEqual(idx.nearPickups(s, 3000, 9, () => true, out).map((r) => r.id), [a.id]);
  // 取完餐之后
  eng.runUntil(sim.orders[0].ready + T(id(0, 0), store) + P.pickup_s + 5);
  assert.equal(sim.orders[0].state, OS.PICKED);
  idx.build(false, true); s.reach(id(6, 5), BIKE, 900); idx.near(s, 0, 0, 0, 0, () => true, out);
  assert.deepEqual(idx.nearPickups(s, 150, 9, () => true, out), []);
});

/** 独立写的两单合送：枚举 4 种"取完再送"的顺序，逐段用寻路器算时间 */
function brutePair(a: Order, b: Order, lam: number, c: CostCtx) {
  const leg = (o: Order) => c.pickup_s + T(o.o, o.d) * c.scale + c.dropoff_s;
  const soloT = (o: Order) => Math.max(c.now, o.readyEst) + leg(o);
  const late = (t: number, o: Order) => Math.max(0, t - o.due);
  let best = -Infinity, bestSeq = '';
  for (const [x, y] of [[a, b], [b, a]]) for (const [u, v] of [[a, b], [b, a]]) {
    const begin = Math.max(c.now, x.readyEst);
    let t = begin + c.pickup_s;
    t = Math.max(t + T(x.o, y.o) * c.scale, y.readyEst) + c.pickup_s;
    t += T(y.o, u.d) * c.scale + c.dropoff_s; const tu = t;
    t += T(u.d, v.d) * c.scale + c.dropoff_s; const tv = t;
    const ta = u === a ? tu : tv, tb = u === a ? tv : tu;
    const saved = (TAU0 + leg(a)) + (TAU0 + leg(b)) - (TAU0 + t - begin);
    const gain = lam * saved - (ta - soloT(a)) - (tb - soloT(b)) - c.lateW * (late(ta, a) + late(tb, b) - late(soloT(a), a) - late(soloT(b), b));
    if (gain > best) { best = gain; bestSeq = `${x.id}${y.id}${u.id}${v.id}`; }
  }
  return { gain: best, seq: bestSeq };
}

test('T3 两两收益与暴力枚举一致', () => {
  const rng = new Rng(11).derive('pairs');
  const n = world.router.n;
  const raw: DeliveryOrder[] = [];
  for (let i = 0; i < 80; i++) {
    const o = rng.int(n); let d = rng.int(n); if (d === o) d = (d + 1) % n;
    raw.push(ord(i, 0, o, d, 100 + rng.int(900), 300, 1200 + rng.int(1500)));
  }
  const { eng, sim } = build(NONE, raw);
  sim.start(0, 100); eng.runUntil(60);
  const c = costCtx(sim, D_DEFAULT);
  let differentBest = 0;
  for (let k = 0; k < 40; k++) {
    const a = sim.orders[2 * k], b = sim.orders[2 * k + 1];
    for (const lam of [0, 1, 2.5]) {
      const u = pairUnit(a, b, () => lam, c, T, TAU0)!;
      const bf = brutePair(a, b, lam, c);
      assert.ok(near(u.gain, bf.gain), `第 ${k} 对，λ=${lam}：${u.gain} 对 ${bf.gain}`);
      const seq = u.seq.map((s) => s.o.id).join('');
      if (seq !== bf.seq) differentBest++;
      // 束的站点顺序合法：两取在前、两送在后，ff 与寻路器一致
      assert.deepEqual(u.seq.map((s) => s.kind), [PICK, PICK, DROP, DROP]);
      for (let i = 1; i < 4; i++) assert.ok(near(u.seq[i].ff!, T(stopNode(u.seq[i - 1]), stopNode(u.seq[i]))));
    }
  }
  // 收益并列时顺序可以不同，但不应该常见
  assert.ok(differentBest <= 2, `最优顺序不同的有 ${differentBest} 例`);
});

/** 同店两单：出餐估计都在下单后 300 秒 */
function twoOrders(store: number, da: number, db: number) {
  const { eng, sim } = build(NONE, [ord(0, 0, store, da), ord(1, 0, store, db)]);
  sim.start(0, 100); eng.runUntil(1);
  return { sim, c: costCtx(sim, D_DEFAULT), a: sim.orders[0], b: sim.orders[1] };
}
const WIDE: BundleOpts = { ...BUNDLE_DEFAULT, bundle_cust_m: 1e9 };
const bundle = (sim: DeliverySim, orders: Order[], lam: number, c: CostCtx, o: BundleOpts = WIDE) => formBundles(orders, () => lam, c, T, o, X, Y, sim.p.capacity);

test('T4 相容性的手算例：同店、顾客相邻，λ=2 时并，λ=0 时不并；顾客在相反方向时不并', () => {
  const S = id(5, 5), da = id(10, 5), db = id(10, 6);
  {
    const { sim, c, a, b } = twoOrders(S, da, db);
    // 手算。分送：各自 300 出餐，取 60，骑到，交 90。合送（先送 a）：300 出餐，取两次共 120，送 a，再送 b
    const soloA = 300 + 60 + T(S, da) + 90, soloB = 300 + 60 + T(S, db) + 90;
    const ta = 300 + 120 + T(S, da) + 90, tb = ta + T(da, db) + 90;
    const saved = 2 * TAU0 + (150 + T(S, da)) + (150 + T(S, db)) - (TAU0 + tb - 300);
    const gainAB = (lam: number) => lam * saved - (ta - soloA) - (tb - soloB);
    // 另一种顺序（先送 b）
    const tb2 = 300 + 120 + T(S, db) + 90, ta2 = tb2 + T(db, da) + 90;
    const saved2 = 2 * TAU0 + (150 + T(S, da)) + (150 + T(S, db)) - (TAU0 + ta2 - 300);
    const gainBA = (lam: number) => lam * saved2 - (ta2 - soloA) - (tb2 - soloB);
    const want = Math.max(gainAB(2), gainBA(2));
    assert.ok(want > 0);
    const u = pairUnit(a, b, () => 2, c, T, TAU0)!;
    assert.ok(near(u.gain, want), `${u.gain} 对 ${want}`);
    assert.deepEqual(bundle(sim, [a, b], 2, c).map((x) => x.orders.map((q) => q.id).sort()), [[0, 1]]);
    // λ = 0：合送只让顾客多等，不并
    assert.ok(Math.max(gainAB(0), gainBA(0)) < 0);
    assert.deepEqual(bundle(sim, [a, b], 0, c).map((x) => x.orders.map((q) => q.id)), [[0], [1]]);
    // 超时进收益：把 b 的承诺时刻压到合送会超时、分送不超时，收益减少 late_weight × 超时
    b.due = soloB + 10;
    const u2 = pairUnit(a, b, () => 2, c, T, TAU0)!;
    const wantLate = Math.max(gainAB(2) - c.lateW * (tb - b.due), gainBA(2) - c.lateW * Math.max(0, tb2 - b.due));
    assert.ok(near(u2.gain, wantLate), `${u2.gain} 对 ${wantLate}`);
  }
  {
    // 顾客一东一西：合送省不下骑手时间
    const { sim, c, a, b } = twoOrders(S, id(10, 5), id(0, 5));
    assert.ok(pairUnit(a, b, () => 2, c, T, TAU0)!.gain < 0);
    assert.deepEqual(bundle(sim, [a, b], 2, c).map((x) => x.orders.map((q) => q.id)), [[0], [1]]);
  }
  {
    // 筛选条件：两家店相距超过 bundle_store_m，或出餐估计相差超过 bundle_ready_s，不进入比较
    const { eng, sim } = build(NONE, [ord(0, 0, S, da), ord(1, 0, id(7, 5), db), ord(2, 0, S, db, 300 + 600)]);
    sim.start(0, 100); eng.runUntil(1);
    const c = costCtx(sim, D_DEFAULT);
    const [a, b, k] = sim.orders;
    assert.ok(pairUnit(a, b, () => 2, c, T, TAU0)!.gain > 0);
    assert.deepEqual(bundle(sim, [a, b], 2, c).map((x) => x.orders.length), [1, 1]);
    assert.deepEqual(bundle(sim, [a, b], 2, c, { ...WIDE, bundle_store_m: 1200 }).map((x) => x.orders.length), [2]);
    assert.deepEqual(bundle(sim, [a, k], 2, c).map((x) => x.orders.length), [1, 1]);
    assert.deepEqual(bundle(sim, [a, k], 2, c, { ...WIDE, bundle_ready_s: 700 }).map((x) => x.orders.length), [2]);
  }
});

test('T5 贪心成束：收益最大的一对先结成束，每个订单恰在一束里，束不超过 bundle_max', () => {
  // 店 S1 三单（顾客在东边相邻三个路口），店 S2 两单（顾客在西边），另有一单孤零零
  const S1 = id(5, 5), S2 = id(5, 10);
  const { eng, sim } = build(NONE, [
    ord(0, 0, S1, id(10, 4)), ord(1, 0, S1, id(10, 5)), ord(2, 0, S1, id(10, 6)),
    ord(3, 0, S2, id(0, 10)), ord(4, 0, S2, id(0, 11)), ord(5, 0, id(0, 0), id(3, 0)),
  ]);
  sim.start(0, 100); eng.runUntil(1);
  const c = costCtx(sim, D_DEFAULT);
  const q = sim.orders;
  const g = (i: number, j: number) => pairUnit(q[i], q[j], () => 2, c, T, TAU0)!.gain;
  // 两单为限：S1 的三对里收益最大的一对成束，剩下一单单送
  const cand = [[0, 1], [0, 2], [1, 2]].map(([i, j]) => ({ i, j, g: g(i, j) })).sort((x, y) => y.g - x.g || x.i - y.i || x.j - y.j);
  const two = bundle(sim, q, 2, c, { ...WIDE, bundle_max: 2 });
  const ids = (us: typeof two) => us.map((u) => u.orders.map((x) => x.id).sort((x, y) => x - y));
  const want2 = [[cand[0].i, cand[0].j], [3 - cand[0].i - cand[0].j], [3, 4], [5]].sort((x, y) => x[0] - y[0]);
  assert.deepEqual(ids(two), want2);
  // 三单为限：S1 的三单成一束（收益高于两单束），S2 两单一束，孤单的一单各自成束
  const three = bundle(sim, q, 2, c, { ...WIDE, bundle_max: 3 });
  assert.deepEqual(ids(three), [[0, 1, 2], [3, 4], [5]]);
  assert.ok(three[0].gain > cand[0].g);
  // 三单束的站点顺序合法，送达时刻与按顺序推演一致
  const u = three[0];
  const seen = new Set<Order>();
  for (const s of u.seq) { if (s.kind === PICK) seen.add(s.o); else assert.ok(seen.has(s.o)); }
  assert.equal(u.seq.length, 6);
  // 一单为限：不并
  assert.deepEqual(ids(bundle(sim, q, 2, c, { ...WIDE, bundle_max: 1 })), [[0], [1], [2], [3], [4], [5]]);
  // 每个订单恰好出现一次
  for (const us of [two, three]) assert.deepEqual(us.flatMap((x) => x.orders.map((y) => y.id)).sort((x, y) => x - y), [0, 1, 2, 3, 4, 5]);
  // 价格按订单取：S2 处价格为 0 时那一对不并，S1 的照并
  const byStore = formBundles(q, (o) => (o.o === S2 ? 0 : 2), c, T, WIDE, X, Y, sim.p.capacity);
  assert.deepEqual(ids(byStore), [[0, 1, 2], [3], [4], [5]]);
});

test('T6 第一站固定、已有订单在身时，顺序枚举与暴力全排列一致', () => {
  const rng = new Rng(21).derive('seq');
  const n = world.router.n;
  for (let trial = 0; trial < 30; trial++) {
    const raw: DeliveryOrder[] = [];
    for (let i = 0; i < 3; i++) {
      const o = rng.int(n); let d = rng.int(n); if (d === o) d = (d + 1) % n;
      raw.push(ord(i, 0, o, d, 100 + rng.int(600), 300, 900 + rng.int(1500)));
    }
    const { eng, sim } = build(NONE, raw);
    sim.start(0, 100); eng.runUntil(1);
    const c = costCtx(sim, D_DEFAULT);
    c.durW = trial % 2;
    const [x, a, b] = sim.orders;
    // x 已经在身上（只剩送达），a、b 还没取。第一站固定为取 a
    const stops: Stop[] = [{ o: a, kind: PICK }, { o: x, kind: DROP }, { o: a, kind: DROP }, { o: b, kind: PICK }, { o: b, kind: DROP }];
    const cap = trial % 3 === 0 ? 2 : 4, t0 = 200;
    const got = bestSequence(stops, T, c, { keepHead: true, t0 }, 1, cap);
    // 暴力：其余四站的全部排列
    let best = Infinity;
    const rest = stops.slice(1), perm: Stop[] = [], used = [false, false, false, false];
    const rec = () => {
      if (perm.length === 4) {
        const seq = [stops[0], ...perm];
        let load = 1, ok = true; const picked = new Set<Order>([x]);
        for (const s of seq) {
          if (s.kind === PICK) { load++; picked.add(s.o); if (load > cap) ok = false; } else { if (!picked.has(s.o)) ok = false; load--; }
        }
        if (!ok) return;
        const ff = seq.map((s, i) => (i === 0 ? 0 : T(stopNode(seq[i - 1]), stopNode(s))));
        best = Math.min(best, planCost(seq, ff, t0, c));
        return;
      }
      for (let k = 0; k < 4; k++) if (!used[k]) { used[k] = true; perm.push(rest[k]); rec(); perm.pop(); used[k] = false; }
    };
    rec();
    if (best === Infinity) { assert.equal(got, null); continue; }
    assert.ok(got && near(got.cost, best), `第 ${trial} 次：${got?.cost} 对 ${best}`);
    assert.equal(got!.stops[0].o, a); assert.equal(got!.stops[0].kind, PICK);
  }
});

/** 只有一个骑手的 D4：返回各订单的指派时刻 */
function commitRun(orders: DeliveryOrder[], start: number, opts: Record<string, unknown>, name = 'D4') {
  const { eng, sim } = build(makeDeliveryPolicy(name, opts, {}), orders);
  sim.addRider(start);
  sim.start(0, 3600); eng.runUntil(3 * 3600);
  assert.deepEqual(checkDelivery(sim), []);
  assert.equal(sim.summary().rejected_actions, 0);
  return sim;
}

test('T7 延迟承诺：出餐还早的订单到"急"的那一批才派；束里有两单的不等；等过上限的不等', () => {
  const S = id(5, 5), start = id(2, 5), T0 = T(start, S);
  // 参数都明写，不依赖默认值（默认值是在训练种子上选的，会变）
  const NOBUF = { ready_buffer: 0, due_buffer_s: 0, commit_slack_s: 60 };
  const one = [ord(0, 10, S, id(9, 5), 900)];   // 估计 910 秒出餐
  // 对照：D3 第一批（30 秒）就派
  assert.equal(commitRun(one, start, {}, 'D3').orders[0].tAssign, 30);
  {
    // 不设等待上限：骑手到店要 T0 秒。第一批算出"910 − T0 − 批量周期 30 − 余量 60"之后才急，取其后的第一个批次
    const sim = commitRun(one, start, { ...NOBUF, commit_max_wait_s: 1e9 });
    const urgent = 910 - T0 - 30 - 60;
    assert.equal(sim.orders[0].tAssign, Math.ceil(urgent / 30) * 30);
    assert.ok(sim.orders[0].tAssign > 300);
    // 骑手到店时餐差不多好：到店等餐不超过"批量周期 + 余量 + 一个批次的取整"
    const q = sim.orders[0];
    assert.ok(q.ready - q.tAtStore <= 30 + 60 + 30 + 1e-9 && q.tAtStore <= q.ready);
    assert.equal((sim.policy as AdvPolicy).diag.held, 1);
  }
  {
    // 余量加大 120 秒，早 120 秒派
    const sim = commitRun(one, start, { ...NOBUF, commit_max_wait_s: 1e9, commit_slack_s: 180 });
    assert.equal(sim.orders[0].tAssign, Math.ceil((910 - T0 - 30 - 180) / 30) * 30);
  }
  {
    // 出餐缓冲 0.15：推演用的出餐时刻是 10 + 1.15 × 900 = 1045
    const sim = commitRun(one, start, { ...NOBUF, ready_buffer: 0.15, commit_max_wait_s: 1e9 });
    assert.equal(sim.orders[0].tAssign, Math.ceil((1045 - T0 - 30 - 60) / 30) * 30);
  }
  {
    // 默认的等待上限 300 秒：下单后满 300 秒的第一个批次派出（10 + 300 = 310，批次在 330）
    const sim = commitRun(one, start, NOBUF);
    assert.equal(sim.orders[0].tAssign, 330);
  }
  {
    // 出餐很快的订单本来就急，不推迟
    const sim = commitRun([ord(0, 10, S, id(9, 5), 60)], start, NOBUF);
    assert.equal(sim.orders[0].tAssign, 30);
    assert.equal((sim.policy as AdvPolicy).diag.held, 0);
  }
  {
    // 同店两单并成一束：不等。只有一个骑手且空闲时全局价格为 0，这里把 f_0 设成 2 让价格为正
    const two = [ord(0, 10, S, id(9, 5), 900), ord(1, 12, S, id(9, 6), 900)];
    const sim = commitRun(two, start, { ...NOBUF, commit_max_wait_s: 1e9, idle_f0: 2, lambda_max: 4 });
    assert.deepEqual(sim.orders.map((q) => q.tAssign), [30, 30]);
    assert.equal((sim.policy as AdvPolicy).diag.pairs, 1);
    // 并单率按取餐时身上已有别的单来算：第二单取餐时算并单
    assert.equal(sim.summary().bundle_rate, 0.5);
    assert.equal(sim.summary().max_load, 2);
    // 对照：不成束时两单都等
    const sim2 = commitRun(two, start, { ...NOBUF, commit_max_wait_s: 1e9, idle_f0: 2, lambda_max: 4, bundles: false });
    assert.ok(sim2.orders.every((q) => q.tAssign > 300));
  }
});

test('整束插不进去时当场拆开：骑手只剩一个空位，两单束里的一单本批就派出，另一单等下一个空位', () => {
  const S = id(5, 5), start = id(4, 5);
  // 前两单并成一束先派出去（骑手的订单数上限设为 3，于是只剩一个空位）；后两单又成一束，放不下
  const four = [ord(0, 0, S, id(9, 5), 600), ord(1, 0, S, id(9, 6), 600), ord(2, 40, S, id(9, 4), 600), ord(3, 40, S, id(9, 3), 600)];
  const opts = { idle_f0: 2, lambda_max: 4, plan_max: 3 };
  const sim = commitRun(four, start, opts, 'D3');
  const d = (sim.policy as AdvPolicy).diag;
  assert.deepEqual(sim.orders.slice(0, 2).map((q) => q.tAssign), [30, 30]);
  assert.equal(Math.min(sim.orders[2].tAssign, sim.orders[3].tAssign), 60);
  assert.ok(Math.max(sim.orders[2].tAssign, sim.orders[3].tAssign) > 600);
  assert.ok(d.splits >= 1);
  assert.equal(d.pairs, 1);
  assert.equal(sim.summary().unfinished, 0);
  // 对照：上限够大时后两单整束派出，不拆
  const roomy = commitRun(four, start, { ...opts, plan_max: 5 }, 'D3');
  assert.deepEqual(roomy.orders.map((q) => q.tAssign), [30, 30, 60, 60]);
  assert.equal((roomy.policy as AdvPolicy).diag.splits, 0);
  assert.equal((roomy.policy as AdvPolicy).diag.pairs, 2);
});

test('T8 时间缓冲只影响策略的推演：内核里的实际时刻不变，指标按真实承诺时刻算', () => {
  const S = id(5, 5), dn = id(9, 5), start = id(2, 5);
  // 承诺时刻比实际送达晚 100 秒：真实口径准时
  const deliver = 10 + 600 + P.pickup_s + T(S, dn) + P.dropoff_s;
  const mk = () => [ord(0, 10, S, dn, 600, 600, deliver + 100 - 10)];
  const a = commitRun(mk(), start, { ready_buffer: 0, due_buffer_s: 0 }, 'D3');
  const b = commitRun(mk(), start, { ready_buffer: 0.3, due_buffer_s: 300 }, 'D3');
  for (const sim of [a, b]) {
    const q = sim.orders[0];
    assert.ok(near(q.tDeliver, deliver));
    assert.equal(sim.summary().on_time_rate, 1);
    assert.equal(sim.summary().late_mean_s, 0);
  }
  assert.equal(JSON.stringify(a.summary()), JSON.stringify(b.summary()));
  // 推演里：同一份计划，开了缓冲之后出餐更晚、承诺更早，代价多出"多等的时间 + 超时权重 × 超时"
  const { eng, sim } = build(NONE, mk());
  sim.start(0, 100); eng.runUntil(20);
  const q = sim.orders[0], c = costCtx(sim, D_DEFAULT), t0 = 20 + T0(start, S);
  const plain = planCost(pd(q), [0, T(S, dn)], t0, c);
  assert.ok(near(plain, deliver - 10));
  c.readyBuf = 0.3; c.dueBuf = 300;
  const buffered = planCost(pd(q), [0, T(S, dn)], t0, c);
  // 出餐估计推后 0.3 × 600 = 180 秒；承诺提前 300 秒，于是超时 180 + 300 − 100 = 380 秒
  assert.ok(near(buffered, deliver - 10 + 180 + c.lateW * 380), `${buffered}`);
});
function T0(a: number, b: number) { return T(a, b); }

const ZOPTS: ZoneOpts = { lambda_max: 2, look_s: 1800, nbr_weight: 0.5, cycle_s: 600, guide_keep: 1 };
const zp = world.zones.plan;

test('T9 分区稀缺度：给定预测和骑手分布，需求、供给、稀缺度、价格、缺口与手算一致', () => {
  // 分区 0 的一圈邻区是 1、4、7（方格小城市上的规划分区，见 zones.ring）
  assert.deepEqual([...zp.ring(0, 1)].sort((a, b) => a - b), [0, 1, 4, 7]);
  const n0 = zp.nodes[0], n1 = zp.nodes[1], n10 = zp.nodes[10];
  // 预测：每个 15 分钟时段，分区 0 有 20 单，分区 1 有 6 单，分区 10 有 1 单
  const f = new Float64Array(zp.count); f[0] = 20; f[1] = 6; f[10] = 1;
  const env: DeliveryEnv = { storeForecast: () => f };
  // 骑手：分区 0 有 2 个空闲；分区 1 有 3 个空闲；分区 10 有 1 个空闲、1 个离线
  // 另有两个有单的：一个 30 分钟内送完，终点在分区 0；一个出餐很晚，30 分钟内送不完
  const { eng, sim } = build(NONE, [ord(0, 0, n1[0], n0[2], 60, 60), ord(1, 0, n1[1], n0[3], 3000, 3000)]);
  sim.addRider(n0[0]); sim.addRider(n0[1]);
  sim.addRider(n1[0]); sim.addRider(n1[1]); sim.addRider(n1[2]);
  sim.addRider(n10[0]); sim.addRider(n10[1], [[5000, 6000]]);
  const b1 = sim.addRider(n1[0]), b2 = sim.addRider(n1[1]);
  sim.start(0, 100); eng.runUntil(0.5);
  assert.ok(sim.setPlan(b1, pd(sim.orders[0])));
  assert.ok(sim.setPlan(b2, pd(sim.orders[1])));
  const z = new ZonePrice(env, ZOPTS);
  z.init(sim);
  // 在 t = 0.5 算：往前看 1800 秒，跨两个整时段（差 0.5 秒的零头由第三个时段补上，预测各时段相同）
  z.update(sim, costCtx(sim, D_DEFAULT));
  const c0 = 1800 / 600;
  // 本区口径
  assert.ok(near(z.demand[0], 40) && near(z.demand[1], 12) && near(z.demand[10], 2));
  assert.equal(z.supply[0], 3);   // 2 个空闲 + 1 个将在此送完
  assert.equal(z.supply[1], 3);
  assert.equal(z.supply[10], 1);
  assert.ok(near(z.gap[0], 40 - 3 * c0) && near(z.gap[1], 12 - 3 * c0) && near(z.gap[10], 2 - 1 * c0));
  // 含邻区：分区 0 的需求 40 + 0.5 × 12 = 46，供给 3 + 0.5 × 3 = 4.5 人，折 13.5 单
  assert.ok(near(z.sigma[0], (46 - 13.5) / 46));
  assert.ok(near(z.lam[0], 2 * (46 - 13.5) / 46));
  // 分区 10：需求 2，供给 1 人折 3 单，不缺
  assert.equal(z.sigma[10], 0); assert.equal(z.lam[10], 0);
  // 没有需求也没有邻区需求的分区价格为 0
  assert.equal(z.lam[15], 0);
  assert.equal(z.lambdaAt(sim, n0[4]), z.lam[0]);
  // 逐区与公式核对
  for (let k = 0; k < zp.count; k++) {
    let d = z.demand[k], s = z.supply[k];
    for (const y of zp.ring(k, 1)) if (y !== k) { d += 0.5 * z.demand[y]; s += 0.5 * z.supply[y]; }
    assert.ok(near(z.sigma[k], Math.min(1, Math.max(0, (d - s * c0) / Math.max(d, 1)))));
  }
});

test('T10 空闲引导：富余分区的空闲骑手被调往缺人的邻区，人数不超过缺口；调动途中可以被派单打断', () => {
  const n0 = zp.nodes[0], n1 = zp.nodes[1];
  const hot = new Int32Array(zp.count).fill(-1); hot[0] = n0[0]; hot[1] = n1[0];
  // 分区 0 每时段 3.5 单（30 分钟 7 单），没有骑手；分区 1 没有需求，有 5 个空闲骑手
  const f = new Float64Array(zp.count); f[0] = 3.5;
  const env: DeliveryEnv = { storeForecast: () => f, hotNode: hot };
  const { eng, sim } = build(NONE, [ord(0, 0, n0[1], n0[5], 60, 60)]);
  for (let i = 0; i < 5; i++) sim.addRider(n1[i + 1]);
  sim.start(0, 100); eng.runUntil(0.5);
  const z = new ZonePrice(env, ZOPTS);
  z.init(sim); z.update(sim, costCtx(sim, D_DEFAULT));
  // 分区 1 富余 5 人，留 1 个，最多调 4 个；分区 0 的缺口 7 单，每人折 3 单，调到缺口不为正为止：3 人
  assert.equal(z.guide(sim), 3);
  const moving = sim.riders.filter((r) => r.state === CS.REPOSITION);
  assert.equal(moving.length, 3);
  assert.ok(near(z.gap[0], 7 - 9));
  // 被派单打断
  assert.ok(sim.setPlan(moving[0], pd(sim.orders[0])));
  assert.equal(moving[0].state, CS.TO_STORE);
  eng.runUntil(3000);
  assert.equal(sim.orders[0].state, OS.DONE);
  // 其余两个到了分区 0 的热点门店
  assert.deepEqual(moving.slice(1).map((r) => r.node), [n0[0], n0[0]]);
  assert.deepEqual(checkDelivery(sim), []);
  // 对照：guide_keep 调大到 5，一个也不调
  {
    const { eng: e2, sim: s2 } = build(NONE, []);
    for (let i = 0; i < 5; i++) s2.addRider(n1[i + 1]);
    s2.start(0, 100); e2.runUntil(0.5);
    const z2 = new ZonePrice(env, { ...ZOPTS, guide_keep: 5 });
    z2.init(s2); z2.update(s2, costCtx(s2, D_DEFAULT));
    assert.equal(z2.guide(s2), 0);
  }
});

function randomOrders(n: number, horizon: number, rng: Rng): DeliveryOrder[] {
  const nn = world.router.n, out: DeliveryOrder[] = [];
  // 门店集中在 8 个节点上，这样才有并单的机会
  const stores = Array.from({ length: 8 }, () => rng.int(nn));
  for (let i = 0; i < n; i++) {
    const o = stores[rng.int(stores.length)]; let d = rng.int(nn); if (d === o) d = (d + 1) % nn;
    const t = rng.next() * horizon, est = 200 + rng.int(600);
    out.push({ id: 0, t, store: 0, o, d, readyEst: t + est, ready: t + est * (0.6 + 0.8 * rng.next()), due: t + 1800 + rng.int(900) });
  }
  out.sort((a, b) => a.t - b.t).forEach((q, i) => { q.id = i; });
  return out;
}
/** 小城市上的预测：各分区每个 15 分钟时段的单量取 0.25 × 该分区门店的订单数 */
function gridEnv(orders: DeliveryOrder[], zero = false): DeliveryEnv {
  const f = new Float64Array(zp.count), hot = new Int32Array(zp.count).fill(-1);
  for (const q of orders) { const z = zp.ofNode[q.o]; if (!zero) f[z] += 0.25; if (hot[z] < 0 || q.o < hot[z]) hot[z] = q.o; }
  return { storeForecast: () => f, hotNode: hot };
}
/** 订单集中在前 horizon 秒里到达（默认 15 分钟），这样同一批里才有可并的订单 */
function runPolicy(name: string, seed: number, riders: number, n: number, opts: Record<string, unknown> = {}, zeroForecast = false, horizon = 900) {
  const rng = new Rng(seed);
  const orders = randomOrders(n, horizon, rng.derive('orders'));
  const { eng, sim } = build(makeDeliveryPolicy(name, opts, gridEnv(orders, zeroForecast)), orders, {}, flat(0.15, seed));
  const init = rng.derive('init');
  for (let i = 0; i < riders; i++) sim.addRider(init.int(world.router.n), i % 3 === 0 ? [[0, 2400]] : [[0, Infinity]]);
  sim.start(0, 3600); eng.runUntil(3600 + 7200);
  return sim;
}
const diagOf = (sim: DeliverySim) => (sim.policy as AdvPolicy).diag;

test('T11 应失败对照：λ_max = 0 时 D3 不成束，结果与关掉成束的 D3 相同；预测全为 0 时 D5 不引导', () => {
  const a = runPolicy('D3', 5, 40, 150, { lambda_max: 0 });
  const b = runPolicy('D3', 5, 40, 150, { lambda_max: 0, bundles: false });
  assert.equal(diagOf(a).pairs + diagOf(a).triples, 0);
  assert.equal(JSON.stringify(a.summary()), JSON.stringify(b.summary()));
  // 价格为正时确实成了束，结果也确实不同（确认上面的相等不是因为开关没接上）
  const c = runPolicy('D3', 5, 40, 150, {});
  assert.ok(diagOf(c).pairs > 0);
  assert.notEqual(JSON.stringify(c.summary()), JSON.stringify(a.summary()));
  const d = runPolicy('D5', 5, 40, 150, {}, true);
  assert.equal(diagOf(d).guided, 0);
  const e = runPolicy('D5', 5, 40, 150, {});
  assert.ok(diagOf(e).guided > 0);
  // D5 没有预测时报错，而不是悄悄退化
  assert.throws(() => makeDeliveryPolicy('D5', {}, {}), /需要需求预测/);
});

for (const [name, opts] of [['D3', {}], ['D4', {}], ['D5', {}], ['D5', { guide: false }], ['D5', { zone_price: false }]] as [string, Record<string, unknown>][]) {
  test(`T12、T13 ${name}${Object.keys(opts).length ? '（' + Object.keys(opts).join('、') + ' 关）' : ''}：守恒、无被拒动作、全部送达、载量不超限、同种子两次相同`, () => {
    const sim = runPolicy(name, 5, 40, 150, opts);
    assert.deepEqual(checkDelivery(sim), []);
    const s = sim.summary();
    assert.equal(s.rejected_actions, 0);
    assert.equal(s.unfinished, 0);
    assert.equal(s.delivered, 150);
    assert.ok(s.max_load <= P.capacity);
    for (const o of sim.orders) assert.ok(o.tAtStore <= o.tPick && o.tPick < o.tDeliver && o.tPick >= o.ready + P.pickup_s - 1e-9);
    const again = runPolicy(name, 5, 40, 150, opts);
    assert.equal(JSON.stringify(again.summary()), JSON.stringify(s));
    assert.deepEqual(diagOf(again), diagOf(sim));
    // 各机制确实在起作用
    assert.ok(diagOf(sim).pairs > 0 && diagOf(sim).storeWins > 0 && diagOf(sim).resequenced > 0);
    if (name !== 'D3') assert.ok(diagOf(sim).held > 0);
    assert.equal(diagOf(sim).guided > 0, name === 'D5' && opts.guide !== false);
    assert.notEqual(JSON.stringify(runPolicy(name, 6, 40, 150, opts).summary()), JSON.stringify(s));
  });
}

test('T12 对照组：骑手太少时订单送不完，但约束仍不被突破', () => {
  for (const name of ['D3', 'D4', 'D5']) {
    const sim = runPolicy(name, 9, 2, 300, {}, false, 3600);
    const s = sim.summary();
    assert.ok(s.unfinished > 100, `${name} 未送达 ${s.unfinished}`);
    assert.ok(s.max_load <= P.capacity);
    assert.equal(s.rejected_actions, 0);
    assert.deepEqual(checkDelivery(sim), []);
    // 骑手全忙，价格到顶，订单成了束；但骑手的空位一次只腾出一个，整束插不进去，拆开按单派
    assert.ok(diagOf(sim).splits > 0);
  }
});

test('T12 机制开关：关掉邻店候选、多轮匹配、重排之后仍然守恒，计数为 0', () => {
  const sim = runPolicy('D3', 5, 40, 150, { store_candidates: false, resequence: false, match_rounds: 1 });
  assert.deepEqual(checkDelivery(sim), []);
  assert.equal(sim.summary().unfinished, 0);
  assert.equal(diagOf(sim).storeWins, 0);
  assert.equal(diagOf(sim).resequenced, 0);
  assert.equal(D3_DEFAULT.commit, false);
});

test('T14 需求模型的预测接口：全天各分区之和等于 orders_per_day；多天实际单量按分区与预测高度相关', () => {
  const w2 = makeWorld(gridGraph(20, 20, 1000));
  const zd = w2.zones.demand, zq = w2.zones.plan;
  const uni = new Float64Array(zd.count).fill(1 / zd.count);
  const F: ZoneFeatures = { resid: uni, work: uni, leisure: uni, raw: { resid_m2: new Float64Array(zd.count), commercial_m2: new Float64Array(zd.count), store_pois: new Float64Array(zd.count) } };
  const params: DeliveryDemandParams = {
    orders_per_day: 20000,
    categories: {
      meal: { kinds: [], rate: 1, profile: [[12, 0.75, 0.5], [18.6, 1, 0.5]], prep_mean_s: 720, prep_store_cv: 0 },
      drink: { kinds: [], rate: 0.8, profile: [[9.5, 1.2, 0.4], [14.8, 1.6, 0.6]], prep_mean_s: 360, prep_store_cv: 0 },
    },
    synthetic_stores: 0, synthetic_mix: {}, synthetic_work_share: 0, popularity_cv: 0,
    distance: { d0_m: 1300, d_min_m: 200, d_max_m: 5000 },
    work_share_by_hour: new Array(24).fill(0.5), prep_noise_cv: 0.6,
    promise: { min_s: 1800, base_s: 1080, per_km_s: 240 },
    day_level_cv: 0.08, zone_noise_cv: 0.3, zone_noise_rho: 0.7,
  };
  const rs = new Rng(3).derive('stores');
  const stores: Store[] = Array.from({ length: 80 }, (_, i) => ({
    id: i, node: rs.int(w2.router.n), lon: 0, lat: 0, name: `店${i}`, kind: 'x', category: i % 3 === 0 ? 'drink' : 'meal', source: 'synthetic' as const,
    weight: rs.lognormalMeanCv(1, 1.2), prepMean: 600,
  }));
  const model = new DeliveryDemandModel(w2, F, stores, params);
  // 全天之和
  const exp = new Float64Array(zq.count);
  for (let b = 0; b < 96; b++) { const v = model.expectedByZone(b); for (let z = 0; z < zq.count; z++) exp[z] += v[z]; }
  const total = exp.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(total - 20000) < 1e-6 * 20000, `全天预测之和 ${total}`);
  // 时段下标按天取模
  assert.deepEqual(model.expectedByZone(96 + 48), model.expectedByZone(48));
  // 没有门店的分区预测为 0
  const has = new Uint8Array(zq.count); for (const s of stores) has[zq.ofNode[s.node]] = 1;
  for (let z = 0; z < zq.count; z++) if (!has[z]) assert.equal(exp[z], 0);
  // 5 天的实际单量
  const days = 5;
  const orders = model.generate(0, days * 86400, new Rng(1001).derive('demand:delivery'));
  const act = new Float64Array(zq.count);
  for (const q of orders) act[zq.ofNode[q.o]] += 1 / days;
  const mean = (a: Float64Array) => a.reduce((x, y) => x + y, 0) / a.length;
  const ma = mean(act), me = mean(exp);
  let sxy = 0, sxx = 0, syy = 0;
  for (let z = 0; z < zq.count; z++) { sxy += (act[z] - ma) * (exp[z] - me); sxx += (act[z] - ma) ** 2; syy += (exp[z] - me) ** 2; }
  const corr = sxy / Math.sqrt(sxx * syy);
  assert.ok(corr > 0.9, `相关系数 ${corr}`);
  // 总量也对得上（逐日水平因子的变异系数 0.08，5 天平均的偏差在 15% 以内）
  assert.ok(Math.abs(orders.length / days - 20000) < 0.15 * 20000, `日均 ${orders.length / days}`);
  // 对照：把预测按分区打乱之后相关系数明显变低
  let sxy2 = 0;
  for (let z = 0; z < zq.count; z++) sxy2 += (act[z] - ma) * (exp[(z * 37 + 11) % zq.count] - me);
  assert.ok(sxy2 / Math.sqrt(sxx * syy) < 0.5);
});
