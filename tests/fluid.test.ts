// 流体模型和线性规划封装的单测。编号对应 docs/dispatch/20-ridehail-design.md 第 5.1 节。
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadLpSolver, LpBuilder } from '../policies/solvers/lp.ts';
import { solveFluid, addBySoc, type FluidData, type FluidRun } from '../policies/ridehail/fluid.ts';

// 单测用精确设置（做交叉、默认容差），手算对照才能对到 1e-6；T7 另外检查实验用的快速设置给出相近的目标值
const lp = await loadLpSolver({ exact: true });
const lpFast = await loadLpSolver();
const near = (a: number, b: number, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${a} 应约等于 ${b}`);

test('T1 求解器封装：最优值、解和对偶变量与手算一致', () => {
  // 最大化 3x + 2y，x + y ≤ 4，x + 3y ≤ 6。最优在 (4, 0)，值 12。
  // 第一条约束的右端加 1，最优值加 3；第二条不紧，对偶为 0。
  const b = new LpBuilder();
  b.put(0, 1); b.put(1, 1); b.endCol(3);
  b.put(0, 1); b.put(1, 3); b.endCol(2);
  const r = lp.solve(b.build(true, Float64Array.of(-Infinity, -Infinity), Float64Array.of(4, 6)));
  assert.ok(r.optimal);
  near(r.objective, 12); near(r.x[0], 4); near(r.x[1], 0, 1e-7);
  near(r.rowDual[0], 3); near(r.rowDual[1], 0, 1e-7);
  // 最小化 2x + 3y，x + y ≥ 4，x ≤ 3。最优 (3, 1)，值 9。右端加 1，值加 3。
  const c = new LpBuilder();
  c.put(0, 1); c.endCol(2, 0, 3);
  c.put(0, 1); c.endCol(3);
  const r2 = lp.solve(c.build(false, Float64Array.of(4), Float64Array.of(Infinity)));
  near(r2.objective, 9); near(r2.rowDual[0], 3);
  // 同一列里重复的行号要合并：x 在第 0 行出现两次，系数 1 + 1 = 2。最大化 x，2x ≤ 6，得 3。
  const e = new LpBuilder();
  e.put(0, 1); e.put(0, 1); e.endCol(1);
  near(lp.solve(e.build(true, Float64Array.of(-Infinity), Float64Array.of(6))).objective, 3);
});

/** 手工构造的小模型。默认：不耗电、不充电、行程和调度都恰好一个时段 */
function toy(nz: number, K: number, over: Partial<FluidData> = {}): FluidData {
  const dt = 900;
  const full = (v: number) => new Float64Array(nz * nz).fill(v);
  return {
    nz, K, dt,
    nbr: Array.from({ length: nz }, (_, i) => [i - 1, i + 1].filter((j) => j >= 0 && j < nz)),
    moveTime: full(dt), moveDist: full(5000),
    chargeZone: new Int32Array(nz).fill(-1), ports: new Float64Array(nz), kw: new Float64Array(nz),
    accTime: new Float64Array(nz), accDist: new Float64Array(nz),
    // 每个区的订单都在本区内结束
    mixJ: Array.from({ length: 24 * nz }, (_, n) => [n % nz]), mixP: Array.from({ length: 24 * nz }, () => [1]),
    mixFare: Array.from({ length: 24 * nz }, () => [10]),
    odTime: full(dt), odDist: full(0),
    battery_kwh: 50, kwh_per_km: 0, aux_kw: 0, cost_per_km: 1, board_s: 0, alight_s: 0,
    price_by_hour: new Array(24).fill(1), scale_by_hour: new Array(24).fill(1),
    // 线性充电：每千瓦时 3600/kw 秒
    chargeTime: (s0, s1, kw) => (s1 > s0 ? ((s1 - s0) * 50 * 3600) / kw : 0),
    ...over,
  };
}
function run(d: FluidData, T: number, over: Partial<FluidRun> = {}): FluidRun {
  return {
    t0: 0, T, lambda: new Float64Array(T * d.nz), inflow: new Float64Array(T * d.nz * d.K), portUsed: new Float64Array(T * d.nz),
    terminal: () => 0, pick_s: 0, pick_m: 0, eta: 1, smin: 0, ...over,
  };
}

test('T2 两区域算例：目标值和服务量与手算一致', () => {
  // 0 区车费 10 元，1 区 30 元；0 区到 1 区调度一个时段、5 公里、每公里 1 元。
  // 10 辆车起初都在 0 区。需求：0 区三个时段 4、4、0；1 区 0、6、6。
  // 手算：第 0 时段服务 4 单（40），调 6 辆去 1 区（−30）；第 1 时段 1 区服务 6 单（180），0 区服务 4 单（40）；
  // 第 2 时段 1 区服务 6 单（180）。合计 410，服务 20 单，调度 6 车次。
  const d = toy(2, 2);
  for (let h = 0; h < 24; h++) d.mixFare[h * 2 + 1] = [30];
  const r = run(d, 3);
  r.lambda.set([4, 0, 4, 6, 0, 6]);
  r.inflow[(0 * 2 + 0) * 2 + 1] = 10;
  const s = solveFluid(lp, d, r);
  assert.ok(s.optimal);
  near(s.objective, 410); near(s.served, 20); near(s.moves, 6);
  near(s.revenue, 440); near(s.kmCost, 30);
  assert.deepEqual(s.moves0.map((m) => [m.i, m.j, m.k, Math.round(m.n)]), [[0, 1, 1, 6]]);
});

test('T3 守恒：进入终端的车辆数等于外来车流之和', () => {
  const d = toy(3, 4, { kwh_per_km: 0.2, cost_per_km: 0.1, odDist: new Float64Array(9).fill(7000), odTime: new Float64Array(9).fill(1300) });
  d.ports[1] = 2; d.kw[1] = 60; d.chargeZone.fill(1); d.accTime.fill(200); d.accDist.fill(1500);
  const r = run(d, 8, { terminal: (_i, k) => k * 3 });
  for (let t = 0; t < 8; t++) for (let i = 0; i < 3; i++) r.lambda[t * 3 + i] = 3 + ((t + i) % 3);
  addBySoc(r.inflow, (0 * 3 + 0) * 4, 4, 0.55, 5);
  addBySoc(r.inflow, (0 * 3 + 2) * 4, 4, 0.9, 4);
  r.inflow[(3 * 3 + 1) * 4 + 2] = 2.5;   // 第 3 时段有 2.5 辆车做完手头的事
  const s = solveFluid(lp, d, r);
  assert.ok(s.optimal);
  near(s.terminalMass, 11.5, 1e-7);
  assert.ok(s.served > 0 && s.charges > 0, '这个算例里应当既有服务也有充电');
  near(s.objective, s.revenue - s.kmCost - s.energyCost + s.terminalValue, 1e-7);
});

test('T4 拆分保持期望：历时 1.4 个时段、耗电 0.3 档的动作，到达时刻和电量的期望不变', () => {
  // 一个区、11 档。服务一单：历时 1260 秒，耗电 0.03。终端价值对电量和时刻都是线性的，
  // 所以目标值 = 车费 + 终端价值(期望电量, 期望时刻)。
  const d = toy(1, 11, { kwh_per_km: 0.2, cost_per_km: 0, odTime: Float64Array.of(1260), odDist: Float64Array.of(7500) });  // 7.5 km × 0.2 ÷ 50 = 0.03
  const r = run(d, 1, { terminal: (_i, k, tAbs) => 100 * (k / 10) - 0.01 * tAbs });
  r.lambda[0] = 1; r.inflow[10] = 1;
  const s = solveFluid(lp, d, r);
  // 服务：10 + 100 × 0.97 − 0.01 × 1260 = 94.4；原地等：100 − 9 = 91
  near(s.objective, 94.4); near(s.served, 1);
  // addBySoc 同样保持期望
  const a = new Float64Array(6);
  addBySoc(a, 0, 6, 0.5, 2);
  near(a.reduce((x, y) => x + y, 0), 2); near(a.reduce((x, y, k) => x + y * (k / 5), 0), 1.0);
});

test('T5 对照（应为零）：没有需求时服务量为零，目标值不超过初始车队的终端价值', () => {
  const d = toy(2, 3, { kwh_per_km: 0.2 });
  const r = run(d, 4, { terminal: (_i, k) => 5 * k });
  r.inflow[(0 * 2 + 0) * 3 + 2] = 6;
  const s = solveFluid(lp, d, r);
  near(s.served, 0, 1e-7); near(s.moves, 0, 1e-7);
  near(s.objective, 6 * 10);
});

test('T6 对照（应不动）：没有桩时不充电；电量在保留量以下的车不服务、不调度', () => {
  const d = toy(2, 6, { kwh_per_km: 0.2, cost_per_km: 0.1, odDist: new Float64Array(4).fill(10000) });  // 每单耗电 0.04
  const r = run(d, 4, { smin: 0.1 });
  r.lambda.fill(5);
  r.inflow[(0 * 2 + 0) * 6 + 0] = 4;     // 电量 0
  const s0 = solveFluid(lp, d, r);
  near(s0.served, 0, 1e-7); near(s0.charges, 0, 1e-7); near(s0.moves, 0, 1e-7);
  // 同样的车放在第 1 档（0.2）：0.2 − 0.04 ≥ 0.1，可以服务，但电量降到 0.16 之后落在第 0 档和第 1 档之间
  const r1 = run(d, 4, { smin: 0.1 });
  r1.lambda.fill(5); r1.inflow[(0 * 2 + 0) * 6 + 1] = 4;
  const s1 = solveFluid(lp, d, r1);
  assert.ok(s1.served > 4 && s1.served < 16, `服务量 ${s1.served} 应多于 4 单（第一轮），又因电量耗尽而少于 16 单`);
  near(s1.charges, 0, 1e-7);
});

test('T7 单调：桩数、需求、车队各自加倍，目标值都不下降', () => {
  const make = (portsX: number, demandX: number, fleetX: number, solver = lp) => {
    const d = toy(3, 6, { kwh_per_km: 0.2, cost_per_km: 0.1, odDist: new Float64Array(9).fill(25000), odTime: new Float64Array(9).fill(1500) });
    d.ports[1] = 1 * portsX; d.kw[1] = 60; d.chargeZone.fill(1); d.accTime.fill(300); d.accDist.fill(2000);
    const r = run(d, 12, { smin: 0.1, terminal: (_i, k) => 2 * k });
    for (let t = 0; t < 12; t++) for (let i = 0; i < 3; i++) r.lambda[t * 3 + i] = demandX * (2 + ((t * 7 + i * 3) % 4));
    for (let i = 0; i < 3; i++) addBySoc(r.inflow, (0 * 3 + i) * 6, 6, 0.3 + 0.1 * i, 3 * fleetX);
    return solveFluid(solver, d, r);
  };
  const base = make(1, 1, 1);
  assert.ok(base.optimal && base.charges > 0, '基准算例里应当有充电');
  for (const [name, s] of [['桩数', make(2, 1, 1)], ['需求', make(1, 2, 1)], ['车队', make(1, 1, 2)]] as const) {
    assert.ok(s.objective >= base.objective - 1e-6, `${name}加倍后目标值从 ${base.objective} 降到了 ${s.objective}`);
  }
  // 桩数加倍在这个算例里确实有用（否则这项检查没有分辨力）
  assert.ok(make(2, 1, 1).objective > base.objective + 1e-3);
  // 实验用的快速设置（不做交叉，相对间隙 1e-4）给出的目标值与精确设置相差不超过千分之一
  const fast = make(1, 1, 1, lpFast);
  assert.ok(fast.optimal, `快速设置的状态码 ${fast.status}`);
  near(fast.objective, base.objective, 1e-3);
});

test('历史样本：按起点和钟点汇总，终点分布的截断与归一，车费按起讫对取平均', async () => {
  const { gridRouter } = await import('./helpers.ts');
  const { addDay, emptyStats, destMix } = await import('../policies/ridehail/history.ts');
  const router = gridRouter(6, 6, 500);
  // 人为分三个区：按节点下标 0–11、12–23、24–35
  const zoneOf = Int32Array.from({ length: router.n }, (_, i) => Math.floor(i / 12));
  const st = emptyStats(3);
  // 8 点从 0 区出发的 10 单：6 单到 1 区，3 单到 2 区，1 单留在 0 区；另有 9 点的 2 单
  const reqs: { t: number; o: number; d: number }[] = [];
  for (let n = 0; n < 6; n++) reqs.push({ t: 8 * 3600 + n, o: 0, d: 13 });
  for (let n = 0; n < 3; n++) reqs.push({ t: 8 * 3600 + 100 + n, o: 1, d: 30 });
  reqs.push({ t: 8 * 3600 + 200, o: 2, d: 5 });
  reqs.push({ t: 9 * 3600 + 5, o: 0, d: 13 }, { t: 9 * 3600 + 6, o: 0, d: 13 });
  // 车费就取路程的公里数，便于核对
  addDay(st, reqs, router.newSearch(), zoneOf, (distM) => distM / 1000);
  assert.equal(st.days, 1); assert.equal(st.unroutable, 0);
  assert.equal(st.count[8 * 3 + 0], 10); assert.equal(st.count[9 * 3 + 0], 2);
  assert.deepEqual(st.destJ[8 * 3 + 0], [0, 1, 2]); assert.deepEqual(st.destN[8 * 3 + 0], [1, 6, 3]);
  assert.equal(st.binCount[32 * 3 + 0], 10);   // 8:00 是第 32 个 15 分钟时段
  assert.equal(st.odCount[0 * 3 + 1], 8);      // 不分钟点：8 点 6 单 + 9 点 2 单
  // 全取
  const all = destMix(st, 8, 0, 1);
  assert.deepEqual(all.j, [0, 1, 2]);
  near(all.p[0], 0.1); near(all.p[1], 0.6); near(all.p[2], 0.3);
  // 到 1 区的 6 单路程相同，平均车费等于单程公里数
  near(all.fare[1], st.odDist[0 * 3 + 1] / st.odCount[0 * 3 + 1] / 1000);
  // 取到累计 0.9：留下 1 区和 2 区，归一后 2/3 和 1/3
  const cut = destMix(st, 8, 0, 0.9);
  assert.deepEqual(cut.j, [1, 2]); near(cut.p[0], 2 / 3); near(cut.p[1], 1 / 3);
  // 没有样本的钟点返回空
  assert.deepEqual(destMix(st, 3, 0, 1), { j: [], p: [], fare: [] });
  // 再加同样的一天：计数翻倍，分布不变
  addDay(st, reqs, router.newSearch(), zoneOf, (distM) => distM / 1000);
  assert.deepEqual(st.destN[8 * 3 + 0], [2, 12, 6]);
  near(destMix(st, 8, 0, 1).p[1], 0.6);
});
