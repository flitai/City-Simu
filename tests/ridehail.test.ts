// 网约车内核的单测：订单生命周期、电量与充电、充电站排队、守恒、可复现，以及应失败的对照组。
import test from 'node:test';
import assert from 'node:assert/strict';
import { gridGraph } from './helpers.ts';
import { makeWorld, type World } from '../sim-core/world.ts';
import { Engine } from '../sim-core/engine.ts';
import { Rng } from '../sim-core/rng.ts';
import { TravelModel } from '../sim-core/motion.ts';
import { CAR, routeDist, routeTime } from '../sim-core/routing.ts';
import { RideSim, VS, RS, type RideParams, type RidePolicy, type StationCfg } from '../sim-core/ridehail.ts';
import type { RideRequest } from '../demand/ridehail.ts';
import { checkRide } from '../experiments/lib/ride-run.ts';
import { r0Nearest } from '../policies/ridehail/r0-nearest.ts';
import { r1Batch } from '../policies/ridehail/r1-batch.ts';
import { r2Queue } from '../policies/ridehail/r2-queue.ts';
import { pkPowerOfK } from '../policies/ridehail/pk-powerofk.ts';
import { r3Rebalance } from '../policies/ridehail/r3-rebalance.ts';
import { r4SocAware } from '../policies/ridehail/r4-socaware.ts';
import { Rebalancer, REBALANCE_DEFAULT } from '../policies/ridehail/rebalance.ts';
import type { RideEnv } from '../policies/ridehail/env.ts';
import { VehicleIndex, batchMatch, DEFAULT_DISPATCH } from '../policies/ridehail/common.ts';

const NX = 12, NY = 12;
const world: World = makeWorld(gridGraph(NX, NY, 500));
const id = (i: number, j: number) => j * NX + i;

const P: RideParams = {
  battery_kwh: 50, kwh_per_km: 0.2, aux_kw: 0, vehicle_max_kw: 100, taper_start: 0.8, taper_end_ratio: 0.2,
  board_s: 30, alight_s: 20, fare: { base: 8, per_km: 2, per_min: 0.5, min: 10 }, cost_per_km: 0.3,
  price_by_hour: Array.from({ length: 24 }, (_, h) => (h < 12 ? 0.5 : 1.5)), init_soc: [0.5, 0.9],
};
const flat = (ratio = 1, cv = 0, seed = 7) => new TravelModel(new Array(24).fill(ratio), 1, cv, new Rng(seed).derive('travel'));
const NONE: RidePolicy = { name: '无', matchInterval: 0, planInterval: 0 };
const req = (i: number, t: number, o: number, d: number, patience = 600): RideRequest => ({ id: i, t, o, d, patience, purpose: 0 });

function randomRequests(n: number, tEnd: number, rng: Rng, patience = 400): RideRequest[] {
  const out: RideRequest[] = [];
  for (let i = 0; i < n; i++) {
    const o = rng.int(world.router.n); let d = rng.int(world.router.n);
    while (d === o) d = rng.int(world.router.n);
    out.push(req(0, rng.uniform(0, tEnd), o, d, patience));
  }
  out.sort((a, b) => a.t - b.t).forEach((r, i) => { r.id = i; });
  return out;
}
function build(policy: RidePolicy, requests: RideRequest[], stations: StationCfg[], opts: { p?: Partial<RideParams>; travel?: TravelModel } = {}) {
  const eng = new Engine();
  const sim = new RideSim(world, eng, opts.travel ?? flat(), { ...P, ...opts.p }, stations, requests, policy);
  return { eng, sim };
}

test('单车单订单：等待时间、送达时刻、车费、里程和耗电与手算一致', () => {
  const o = id(3, 3), d = id(9, 6), start = id(0, 0);
  // 策略：订单一到就派给 0 号车
  const policy: RidePolicy = { ...NONE, onRequest(sim, q) { assert.ok(sim.assign(sim.vehicles[0], q)); } };
  const { eng, sim } = build(policy, [req(0, 100, o, d)], []);
  sim.addVehicle(start, 0.8);
  sim.start(0, 3600); eng.runUntil(7200);
  const pick = world.router.route(start, o, CAR)!, trip = world.router.route(o, d, CAR)!;
  const q = sim.reqs[0];
  assert.equal(q.state, RS.DONE);
  assert.ok(Math.abs(q.tPickup - (100 + routeTime(pick))) < 1e-9);
  assert.ok(Math.abs(q.tDropoff - (q.tPickup + P.board_s + routeTime(trip) + P.alight_s)) < 1e-9);
  const s = sim.summary();
  assert.equal(s.served, 1);
  assert.ok(Math.abs(s.wait_mean_s - routeTime(pick)) < 0.06);
  const fare = Math.max(10, 8 + (2 * routeDist(trip)) / 1000 + (0.5 * routeTime(trip)) / 60);
  assert.ok(Math.abs(s.revenue - fare) < 0.06);
  assert.ok(Math.abs(s.km_pickup - routeDist(pick) / 1000) < 0.06 && Math.abs(s.km_occupied - routeDist(trip) / 1000) < 0.06);
  const v = sim.vehicles[0];
  assert.equal(v.state, VS.IDLE); assert.equal(v.node, d);
  assert.ok(Math.abs(sim.energy(v) - (0.8 * 50 - (0.2 * (routeDist(pick) + routeDist(trip))) / 1000)) < 1e-9);
  assert.deepEqual(checkRide(sim), []);
});

test('拥堵系数：行驶时间按 1 ÷ 速度比放大，里程不变', () => {
  const policy: RidePolicy = { ...NONE, onRequest(sim, q) { sim.assign(sim.vehicles[0], q); } };
  const { eng, sim } = build(policy, [req(0, 0, id(2, 2), id(8, 8))], [], { travel: flat(0.5) });
  sim.addVehicle(id(2, 2), 0.8);
  sim.start(0, 3600); eng.runUntil(7200);
  const trip = world.router.route(id(2, 2), id(8, 8), CAR)!;
  const q = sim.reqs[0];
  assert.ok(Math.abs(q.tDropoff - q.tPickup - (P.board_s + 2 * routeTime(trip) + P.alight_s)) < 1e-9);
  assert.ok(Math.abs(sim.m.dist[1] - routeDist(trip)) < 1e-9);
});

test('充电曲线：解析式与数值积分一致，chargeTime 与 socAfter 互逆', () => {
  const { sim } = build(NONE, [], []);
  const kw = 100, C = P.battery_kwh;
  // 独立的欧拉积分：功率在 taper_start 之前为 kw，之后线性降到 taper_end_ratio × kw
  const power = (s: number) => (s < 0.8 ? kw : kw * (1 - ((1 - 0.2) * (s - 0.8)) / (1 - 0.8)));
  for (const s0 of [0.1, 0.5, 0.79, 0.85]) {
    let s = s0; const dt = 0.05;
    for (let t = 0; t < 1800; t += dt) s = Math.min(1, s + (power(s) * dt) / 3600 / C);
    assert.ok(Math.abs(sim.socAfter(s0, 1800, kw) - s) < 2e-4, `s0=${s0}: ${sim.socAfter(s0, 1800, kw)} 对 ${s}`);
  }
  for (const [s0, s1] of [[0.1, 0.5], [0.2, 0.8], [0.3, 0.95], [0.85, 0.99]]) {
    const t = sim.chargeTime(s0, s1, kw);
    assert.ok(Math.abs(sim.socAfter(s0, t, kw) - s1) < 1e-9);
  }
  // 末段降功率：从 0.8 充到 0.95 比从 0.2 充到 0.35 慢
  assert.ok(sim.chargeTime(0.8, 0.95, kw) > 1.5 * sim.chargeTime(0.2, 0.35, kw));
  assert.equal(sim.chargeTime(0.6, 0.5, kw), 0);
});

test('充电站：先进先出，占用不超过桩数，电费按小时分段计价', () => {
  const st: StationCfg[] = [{ id: 'S', node: id(5, 5), ports: 1, kw: 100 }];
  const { eng, sim } = build(NONE, [], st);
  // 三辆车离站由近到远，同时出发去充电，应按到站顺序充
  const a = sim.addVehicle(id(5, 4), 0.3), b = sim.addVehicle(id(5, 2), 0.3), c = sim.addVehicle(id(5, 0), 0.3);
  const t0 = 12 * 3600 - 600; // 跨过 12 点，电价从 0.5 变为 1.5
  eng.now = t0;
  sim.start(t0, t0 + 1);
  const order: number[] = [];
  const wasIdle = new Set<number>();
  sim.policy.onIdle = (_s, v) => { if (!wasIdle.has(v.id)) { wasIdle.add(v.id); order.push(v.id); } };
  for (const v of [c, b, a]) assert.ok(sim.charge(v, 0, 0.6));
  let maxBusy = 0;
  eng.every(10, t0, () => { maxBusy = Math.max(maxBusy, 1 - sim.stationFree(0)); assert.deepEqual(checkRide(sim), []); });
  eng.runUntil(t0 + 4 * 3600);
  assert.deepEqual(order, [a.id, b.id, c.id]);
  assert.equal(maxBusy, 1);
  assert.equal(sim.m.chargeSessions, 3);
  const w = sim.m.queueWaits;
  assert.ok(w[0] === 0 && w[1] > 0 && w[2] > w[1]);
  for (const v of [a, b, c]) assert.ok(Math.abs(sim.soc(v) - 0.6) < 1e-9);
  // 电费：充入的电量按所在小时的电价累计，应介于全按谷价和全按峰价之间，并与逐秒积分一致
  const kwh = sim.m.chargedKwh;
  assert.ok(sim.m.energyCost > kwh * 0.5 && sim.m.energyCost < kwh * 1.5);
  // a 车的充电起点已知：到站即充。逐秒积分它的电费作为独立核对
  // 到站路程从寻路器取：最快的路不一定最短（远处的车会绕到干道上）
  const km = (from: number) => routeDist(world.router.route(from, id(5, 5), CAR)!) / 1000;
  const ta = t0 + routeTime(world.router.route(id(5, 4), id(5, 5), CAR)!);
  const ea0 = 0.3 * 50 - 0.2 * km(id(5, 4));
  let cost = 0, s = ea0 / 50, t = ta;
  while (s < 0.6 - 1e-12) { const ds = Math.min(0.6 - s, (100 * 1) / 3600 / 50); cost += ds * 50 * (t < 12 * 3600 ? 0.5 : 1.5); s += ds; t += 1; }
  const durA = sim.chargeTime(ea0 / 50, 0.6, 100);
  assert.ok(ta + durA > 12 * 3600 && ta < 12 * 3600, '这个算例应当跨过 12 点');
  // 另两辆车都在 12 点之后充，电价 1.5
  const eb0 = 0.3 * 50 - 0.2 * km(id(5, 2)), ec0 = 0.3 * 50 - 0.2 * km(id(5, 0));
  const expect = cost + (0.6 * 50 - eb0) * 1.5 + (0.6 * 50 - ec0) * 1.5;
  assert.ok(Math.abs(sim.m.energyCost - expect) < 0.05, `${sim.m.energyCost} 对 ${expect}`);
});

test('附加功耗：空闲一小时耗电 aux_kw 千瓦时', () => {
  const { eng, sim } = build(NONE, [], [], { p: { aux_kw: 1.5 } });
  const v = sim.addVehicle(0, 0.5);
  sim.start(0, 10); eng.runUntil(3600);
  assert.ok(Math.abs(sim.energy(v) - (25 - 1.5)) < 1e-9);
});

test('中途改派：调度空驶中的车接单，里程和电量账仍然平', () => {
  // 策略：空闲的车一律调度到对角，批量匹配时可以把调度中的车改派去接单
  let index: VehicleIndex;
  const policy: RidePolicy = {
    name: '测试', matchInterval: 15, planInterval: 0,
    init(sim) { index = new VehicleIndex(sim); },
    onBatch(sim) { batchMatch(sim, index, DEFAULT_DISPATCH, (_q, c) => 1e5 - c.eta); },
    onIdle(sim, v) { sim.rebalance(v, v.node === id(0, 0) ? id(NX - 1, NY - 1) : id(0, 0)); },
  };
  const rng = new Rng(11);
  const { eng, sim } = build(policy, randomRequests(300, 3600, rng.derive('d')), [], { travel: flat(0.6, 0.2) });
  for (let i = 0; i < 12; i++) sim.addVehicle(rng.int(world.router.n), 0.9);
  sim.start(0, 3600);
  for (const v of sim.vehicles) policy.onIdle!(sim, v);
  let reassigned = 0;
  eng.every(7, 0, () => { assert.deepEqual(checkRide(sim), []); });
  const assign = sim.assign.bind(sim);
  sim.assign = (v, q) => { if (v.state === VS.REBALANCING) reassigned++; return assign(v, q); };
  eng.runUntil(3600 * 3);
  assert.ok(reassigned > 20, `改派次数太少，没测到：${reassigned}`);
  assert.ok(sim.m.dist[2] > 0 && sim.m.served > 50);
  assert.deepEqual(checkRide(sim), []);
});

for (const [name, mk] of [['R0', () => r0Nearest()], ['R1', () => r1Batch(10)], ['R2', () => r2Queue()], ['PK', () => pkPowerOfK()]] as const) {
  test(`${name}：随机需求下守恒成立，无抛锚，无被拒动作`, () => {
    const rng = new Rng(3);
    const st: StationCfg[] = [{ id: 'A', node: id(2, 2), ports: 2, kw: 100 }, { id: 'B', node: id(9, 8), ports: 1, kw: 60 }];
    // 续航故意取小（12.5 千瓦时，约 60 公里），让充电在几小时内反复发生
    const { eng, sim } = build(mk(), randomRequests(600, 6 * 3600, rng.derive('d')), st, { p: { battery_kwh: 12.5 }, travel: flat(0.6, 0.15) });
    for (let i = 0; i < 25; i++) sim.addVehicle(rng.int(world.router.n), rng.uniform(0.3, 0.9));
    sim.start(0, 6 * 3600);
    eng.every(300, 0, () => { assert.deepEqual(checkRide(sim), []); });
    eng.runUntil(8 * 3600);
    const s = sim.summary();
    assert.deepEqual(checkRide(sim), []);
    assert.equal(s.requests, 600);
    assert.equal(s.unfinished, 0);
    assert.equal(s.served + s.abandoned, 600);
    assert.equal(s.strandings, 0);
    assert.equal(s.rejected_actions, 0);
    assert.ok(s.charge_sessions > 20, `充电次数 ${s.charge_sessions}`);
    assert.ok(s.service_rate > 0.5, `完成率 ${s.service_rate}`);
    assert.ok(Math.abs(s.km_total - (s.km_pickup + s.km_occupied + s.km_rebalance + s.km_to_charger)) < 0.3);
  });
}

test('可复现：同种子两次运行的指标和分时序列完全相同，换种子则不同', () => {
  const run = (seed: number) => {
    const rng = new Rng(seed);
    const st: StationCfg[] = [{ id: 'A', node: id(2, 2), ports: 2, kw: 100 }];
    const { eng, sim } = build(r1Batch(10), randomRequests(600, 3 * 3600, rng.derive('d')), st, { p: { battery_kwh: 12.5 }, travel: flat(0.6, 0.15, seed) });
    for (let i = 0; i < 15; i++) sim.addVehicle(rng.int(world.router.n), rng.uniform(0.3, 0.9));
    sim.start(0, 3 * 3600); eng.runUntil(4 * 3600);
    return JSON.stringify([sim.summary(), sim.m.bins]);
  };
  const a = run(5);
  assert.equal(run(5), a);
  assert.notEqual(run(6), a);
});

test('对照（应被拒）：没有充电站时车辆不抛锚，电量不够的订单不接', () => {
  const rng = new Rng(9);
  // 续航约 25 公里，没有充电站：车辆把电用到保留量为止，之后的订单只能放弃
  const { eng, sim } = build(r1Batch(10), randomRequests(800, 4 * 3600, rng.derive('d')), [], { p: { battery_kwh: 5 } });
  for (let i = 0; i < 10; i++) sim.addVehicle(rng.int(world.router.n), 1);
  sim.start(0, 4 * 3600); eng.runUntil(5 * 3600);
  const s = sim.summary();
  assert.equal(s.strandings, 0);
  assert.equal(s.charge_sessions, 0);
  assert.ok(s.abandon_rate > 0.5, `放弃率 ${s.abandon_rate}`);
  // 每辆车剩余电量不低于保留量（5%）
  for (const v of sim.vehicles) assert.ok(sim.soc(v) >= DEFAULT_DISPATCH.soc_reserve - 1e-9);
  // 后半段几乎没有订单被完成
  const late = sim.reqs.filter((q) => q.t > 3 * 3600);
  assert.ok(late.filter((q) => q.state === RS.DONE).length < 0.05 * late.length);
  assert.deepEqual(checkRide(sim), []);
});

test('对照（应被拒）：超出续航的行程不派；非法动作被拒并计数', () => {
  // 电量只够开 2 公里，订单行程约 7 公里
  const { eng, sim } = build(r0Nearest(), [req(0, 10, id(0, 0), id(11, 3), 300)], [], { p: { battery_kwh: 0.5 } });
  const v = sim.addVehicle(id(0, 0), 0.8);
  sim.start(0, 3600); eng.runUntil(3600);
  assert.equal(sim.reqs[0].state, RS.ABANDONED);
  assert.equal(v.state, VS.IDLE);
  assert.equal(sim.m.strandings, 0);
  // 非法动作：给已结束的订单派车、去不存在的充电站、原地调度、释放不在充电的车
  assert.equal(sim.assign(v, sim.reqs[0]), false);
  assert.equal(sim.charge(v, 0, 0.8), false);
  assert.equal(sim.rebalance(v, v.node), false);
  assert.equal(sim.release(v), false);
  assert.equal(sim.m.rejectedActions, 4);
});

test('对照（内核如实记录）：策略硬派超续航订单时，抛锚被计数而不是被掩盖', () => {
  const policy: RidePolicy = { ...NONE, onRequest(sim, q) { sim.assign(sim.vehicles[0], q); } };
  const { eng, sim } = build(policy, [req(0, 10, id(0, 0), id(11, 11), 300)], [], { p: { battery_kwh: 0.5 } });
  sim.addVehicle(id(0, 0), 0.8);
  sim.start(0, 3600); eng.runUntil(7200);
  assert.equal(sim.m.strandings, 1);
});

test('提前放出：充电中的车被放出后立即空闲，电量在起点和目标之间，排队的车接上', () => {
  const st: StationCfg[] = [{ id: 'S', node: id(5, 5), ports: 1, kw: 50 }];
  const { eng, sim } = build(NONE, [], st);
  const a = sim.addVehicle(id(5, 5), 0.2), b = sim.addVehicle(id(5, 5), 0.2);
  sim.start(0, 1);
  assert.ok(sim.charge(a, 0, 0.9)); assert.ok(sim.charge(b, 0, 0.9));
  assert.equal(a.state, VS.CHARGING); assert.equal(b.state, VS.QUEUING);
  eng.runUntil(600);
  assert.ok(sim.release(a));
  assert.equal(a.state, VS.IDLE); assert.equal(b.state, VS.CHARGING);
  assert.ok(Math.abs(sim.soc(a) - (0.2 + (50 * 600) / 3600 / 50)) < 1e-9);
  assert.ok(Math.abs(sim.m.chargedKwh - (50 * 600) / 3600) < 1e-9);
  assert.deepEqual(checkRide(sim), []);
});

// ---------------- 空车调度 ----------------

function rebalanceSetup(forecastZone: number | null, perBin: number, soc = 0.9) {
  const zp = world.zones.plan;
  const env: RideEnv = { originForecast: () => { const f = new Float64Array(zp.count); if (forecastZone !== null) f[forecastZone] = perBin; return f; } };
  const reb = new Rebalancer(env, { ...REBALANCE_DEFAULT, max_ff_s: 900 });
  const { eng, sim } = build(NONE, [], []);
  return { zp, reb, eng, sim, soc };
}

test('调度：车从没有需求的分区调往预测有缺口的分区，数量不超过缺口', () => {
  const zp = world.zones.plan;
  assert.ok(zp.count >= 3, `方格城市的规划分区太少：${zp.count}`);
  // 目标分区取节点最多的一个；车都放在别的分区
  const target = zp.nodes.map((a, z) => [a.length, z]).sort((a, b) => b[0] - a[0])[0][1];
  const { reb, eng, sim } = rebalanceSetup(target, 6);
  const others = [...Array(world.router.n).keys()].filter((i) => zp.ofNode[i] !== target);
  const rng = new Rng(21);
  for (let i = 0; i < 20; i++) sim.addVehicle(others[rng.int(others.length)], 0.9);
  sim.start(0, 1); reb.init(sim);
  const moved = reb.plan(sim);
  // 15 分钟的窗口正好是一个时段，预测 6 单，目标分区没有车，缺口 6
  assert.equal(reb.last.deficit, 6);
  assert.equal(moved, 6);
  const going = sim.vehicles.filter((v) => v.state === VS.REBALANCING);
  assert.equal(going.length, 6);
  for (const v of going) assert.equal(zp.ofNode[v.trip!.nodes[v.trip!.nodes.length - 1]], target);
  eng.runUntil(3600);
  assert.equal(sim.vehicles.filter((v) => zp.ofNode[v.node] === target).length, 6);
  assert.ok(sim.m.dist[2] > 0);
  assert.deepEqual(checkRide(sim), []);
  // 车到位后再规划一次：供给已满足，不再调
  assert.equal(reb.plan(sim), 0);
});

test('调度对照（应不动）：没有预测需求时不调；电量不够时不调', () => {
  const zp = world.zones.plan;
  const target = zp.nodes.map((a, z) => [a.length, z]).sort((a, b) => b[0] - a[0])[0][1];
  const others = [...Array(world.router.n).keys()].filter((i) => zp.ofNode[i] !== target);
  {
    const { reb, sim } = rebalanceSetup(null, 0);
    for (let i = 0; i < 10; i++) sim.addVehicle(others[i * 3], 0.9);
    sim.start(0, 1); reb.init(sim);
    assert.equal(reb.plan(sim), 0);
    assert.equal(sim.vehicles.filter((v) => v.state !== VS.IDLE).length, 0);
  }
  {
    // 电量 20%，调度后必须还剩 20%（min_soc_after），所以一辆也不许动
    const { reb, sim } = rebalanceSetup(target, 6);
    for (let i = 0; i < 10; i++) sim.addVehicle(others[i * 3], 0.2);
    sim.start(0, 1); reb.init(sim);
    assert.equal(reb.plan(sim), 0);
    assert.equal(reb.last.deficit, 6);
  }
});

test('R3：随机需求下守恒成立，无抛锚，无被拒动作，确有调度里程', () => {
  const rng = new Rng(3);
  const zp = world.zones.plan;
  // 预测：需求集中在一个分区，实际订单是全城随机的，所以预测是错的；守恒和安全性不应受影响
  const hot = zp.ofNode[id(2, 2)];
  const env: RideEnv = { originForecast: () => { const f = new Float64Array(zp.count); f[hot] = 4; return f; } };
  const st: StationCfg[] = [{ id: 'A', node: id(2, 2), ports: 2, kw: 100 }, { id: 'B', node: id(9, 8), ports: 1, kw: 60 }];
  const { eng, sim } = build(r3Rebalance(env), randomRequests(600, 6 * 3600, rng.derive('d')), st, { p: { battery_kwh: 12.5 }, travel: flat(0.6, 0.15) });
  for (let i = 0; i < 25; i++) sim.addVehicle(rng.int(world.router.n), rng.uniform(0.3, 0.9));
  sim.start(0, 6 * 3600);
  eng.every(300, 0, () => { assert.deepEqual(checkRide(sim), []); });
  eng.runUntil(8 * 3600);
  const s = sim.summary();
  assert.deepEqual(checkRide(sim), []);
  assert.equal(s.unfinished, 0);
  assert.equal(s.strandings, 0);
  assert.equal(s.rejected_actions, 0);
  assert.ok(s.km_rebalance > 0);
  assert.ok(s.service_rate > 0.5, `完成率 ${s.service_rate}`);
});

for (const variant of ['H1', 'H2', 'H+'] as const) test(`R4-${variant}：随机需求下守恒成立，无抛锚，无被拒动作`, () => {
  const rng = new Rng(3);
  const zp = world.zones.plan;
  // 预测：需求集中在一个分区，实际订单是全城随机的，所以预测是错的；守恒和安全性不应受影响
  const hot = zp.ofNode[id(2, 2)];
  const env: RideEnv = { originForecast: () => { const f = new Float64Array(zp.count); f[hot] = 4; return f; } };
  const st: StationCfg[] = [{ id: 'A', node: id(2, 2), ports: 2, kw: 100 }, { id: 'B', node: id(9, 8), ports: 1, kw: 60 }];
  const { eng, sim } = build(r4SocAware(env, { variant }), randomRequests(600, 6 * 3600, rng.derive('d')), st, { p: { battery_kwh: 12.5 }, travel: flat(0.6, 0.15) });
  for (let i = 0; i < 25; i++) sim.addVehicle(rng.int(world.router.n), rng.uniform(0.3, 0.9));
  sim.start(0, 6 * 3600);
  eng.every(300, 0, () => { assert.deepEqual(checkRide(sim), []); });
  eng.runUntil(8 * 3600);
  const s = sim.summary();
  assert.deepEqual(checkRide(sim), []);
  assert.equal(s.unfinished, 0);
  assert.equal(s.strandings, 0);
  assert.equal(s.rejected_actions, 0);
  assert.ok(s.service_rate > 0.5, `完成率 ${s.service_rate}`);
});
