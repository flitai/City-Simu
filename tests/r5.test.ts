// R5、R6 和价值表的单测。编号对应 docs/dispatch/20-ridehail-design.md 第 5.1 节的 T8 到 T10。
import test from 'node:test';
import assert from 'node:assert/strict';
import { gridGraph } from './helpers.ts';
import { makeWorld, type World } from '../sim-core/world.ts';
import { Engine } from '../sim-core/engine.ts';
import { Rng } from '../sim-core/rng.ts';
import { TravelModel } from '../sim-core/motion.ts';
import { RideSim, type RideParams, type RidePolicy, type StationCfg } from '../sim-core/ridehail.ts';
import type { RideRequest } from '../demand/ridehail.ts';
import { checkRide } from '../experiments/lib/ride-run.ts';
import { loadLpSolver } from '../policies/solvers/lp.ts';
import { addDay, emptyStats, type TripStats } from '../policies/ridehail/history.ts';
import { r5Lp, type R5Opts, type R5Policy } from '../policies/ridehail/r5-lp.ts';
import { ValueTable } from '../policies/ridehail/value.ts';
import type { RideEnv } from '../policies/ridehail/env.ts';

const NX = 12, NY = 12;
const world: World = makeWorld(gridGraph(NX, NY, 500));
const id = (i: number, j: number) => j * NX + i;
// 实验用的求解器设置（不做交叉，相对间隙 1e-4）
const lp = await loadLpSolver();

const P: RideParams = {
  battery_kwh: 12.5, kwh_per_km: 0.2, aux_kw: 0, vehicle_max_kw: 100, taper_start: 0.8, taper_end_ratio: 0.2,
  board_s: 30, alight_s: 20, fare: { base: 8, per_km: 2, per_min: 0.5, min: 10 }, cost_per_km: 0.3,
  price_by_hour: Array.from({ length: 24 }, (_, h) => (h < 3 ? 0.5 : 1.5)), init_soc: [0.5, 0.9],
};
const RATIO = 0.6;
const fare = (distM: number, ffS: number) => Math.max(P.fare.min, P.fare.base + (P.fare.per_km * distM) / 1000 + (P.fare.per_min * ffS) / RATIO / 60);
const STATIONS: StationCfg[] = [{ id: 'A', node: id(2, 2), ports: 2, kw: 100 }, { id: 'B', node: id(9, 8), ports: 1, kw: 60 }];
const HORIZON = 6 * 3600;

function randomRequests(n: number, rng: Rng): RideRequest[] {
  const out: RideRequest[] = [];
  for (let i = 0; i < n; i++) {
    const o = rng.int(world.router.n); let d = rng.int(world.router.n);
    while (d === o) d = rng.int(world.router.n);
    out.push({ id: 0, t: rng.uniform(0, HORIZON), o, d, patience: 400, purpose: 0 });
  }
  out.sort((a, b) => a.t - b.t).forEach((r, i) => { r.id = i; });
  return out;
}
/** 历史样本：另外两"天"的随机订单 */
function history(): TripStats {
  const st = emptyStats(world.zones.coarse.count);
  for (const seed of [101, 102]) addDay(st, randomRequests(600, new Rng(seed)), world.router.newSearch(), world.zones.coarse.ofNode, fare);
  return st;
}
/** 预测：每 15 分钟 25 单，按各规划分区的节点数分摊（订单的起点是在节点上均匀抽的） */
function makeEnv(extra: Partial<RideEnv> = {}): RideEnv {
  const zp = world.zones.plan;
  const f = Float64Array.from(zp.nodes, (a) => (25 * a.length) / world.router.n);
  return { originForecast: (bin) => (bin * 900 < HORIZON ? f : new Float64Array(zp.count)), lp, history: history(), ...extra };
}
function runOnce(policy: RidePolicy, seed = 3) {
  const rng = new Rng(seed);
  const eng = new Engine();
  const travel = new TravelModel(new Array(24).fill(RATIO), 1, 0.15, new Rng(7).derive('travel'));
  const sim = new RideSim(world, eng, travel, P, STATIONS, randomRequests(600, rng.derive('d')), policy);
  for (let i = 0; i < 25; i++) sim.addVehicle(rng.int(world.router.n), rng.uniform(0.3, 0.9));
  sim.start(0, HORIZON);
  eng.every(300, 0, () => { assert.deepEqual(checkRide(sim), []); });
  eng.runUntil(HORIZON + 2 * 3600);
  return { sim, s: sim.summary() };
}
const OPTS: Partial<R5Opts> = { day_s: HORIZON, pick_s: 60, pick_m: 600 };

test('T8 价值表：保序后对电量不减且总和不变；时序差分在人工轨迹上收敛到剩余片段数', () => {
  const nz = 3, K = 5, T = 4;
  const rng = new Rng(11);
  const dual = Float64Array.from({ length: T * nz * K }, () => rng.uniform(-5, 20));
  const v = ValueTable.fromDuals(dual, nz, K, T, 900, 0, 30);
  for (let t = 0; t < T; t++) for (let i = 0; i < nz; i++) {
    let sum = 0, raw = 0;
    for (let k = 0; k < K; k++) {
      if (k > 0) assert.ok(v.at(i, k, t) >= v.at(i, k - 1, t) - 1e-12, `(${i},${t}) 第 ${k} 档低于第 ${k - 1} 档`);
      sum += v.at(i, k, t); raw += dual[(t * nz + i) * K + k];
    }
    assert.ok(Math.abs(sum - raw) < 1e-9, '保序回归不应改变各档之和');
  }
  // 时域之外取终端价值；电量方向线性插值
  assert.equal(v.get(0, 0.5, 4 * 900), 15);
  assert.ok(Math.abs(v.get(1, 0.125, 0) - (v.at(1, 0, 0) + v.at(1, 1, 0)) / 2) < 1e-12);
  // 写出再读入不变
  assert.deepEqual(ValueTable.fromData(JSON.parse(JSON.stringify(v.toData()))).toData(), v.toData());

  // 人工轨迹：一个区，每个片段长一个时段、回报恒为 1，共 10 个时段，终端价值 0。真值是 V(t) = 10 − t
  const u = new ValueTable(1, 2, 10, 100, 0, 0);
  for (let sweep = 0; sweep < 400; sweep++) for (let t = 0; t < 10; t++) {
    u.update(0, 1, t * 100, 1 + u.get(0, 1, (t + 1) * 100) - u.get(0, 1, t * 100), 0.05, 0.2);
  }
  for (let t = 0; t < 10; t++) assert.ok(Math.abs(u.get(0, 1, t * 100) - (10 - t)) < 1e-3, `V(${t}) = ${u.get(0, 1, t * 100)}`);
});

for (const value of ['none', 'lp'] as const) {
  test(`T9 ${value === 'none' ? 'R5' : 'R6-LP'}：随机需求下守恒成立，无抛锚，无被拒动作，线性规划确实在起作用`, () => {
    const policy = r5Lp(makeEnv(), { ...OPTS, value });
    const { s } = runOnce(policy);
    assert.equal(s.requests, 600);
    assert.equal(s.unfinished, 0);
    assert.equal(s.strandings, 0);
    assert.equal(s.rejected_actions, 0);
    assert.ok(s.service_rate > 0.5, `完成率 ${s.service_rate}`);
    const g = policy.diag;
    assert.equal(g.lpSolves, (HORIZON + 2 * 3600) / 900 + 1);
    assert.equal(g.lpFailed, 0);
    assert.ok(g.chargesDone > 0, `线性规划派出的充电车次 ${g.chargesDone}`);
    assert.ok(g.chargesDone <= g.chargesAsked && g.movesDone <= g.movesAsked);
    if (value === 'lp') { assert.ok(g.day?.optimal); assert.ok(policy.valueTable() !== null); }
  });
}

test('T10 可复现：R5 同种子跑两次指标完全相同', () => {
  const a = runOnce(r5Lp(makeEnv(), { ...OPTS, value: 'none' })).s;
  const b = runOnce(r5Lp(makeEnv(), { ...OPTS, value: 'none' })).s;
  assert.deepEqual(a, b);
});

test('R6 的学习与回放：学习时价值表被更新；学到的表交给 R6-TD 后能跑通', () => {
  const learner: R5Policy = r5Lp(makeEnv(), { ...OPTS, value: 'lp', learn: true });
  const { s } = runOnce(learner);
  assert.equal(s.strandings, 0); assert.equal(s.rejected_actions, 0);
  assert.ok(learner.diag.tdSegments > 600, `片段数 ${learner.diag.tdSegments}`);
  const table = learner.valueTable()!;
  // 学习之后仍然对电量不减（每次更新后不强制，所以这里先做保序再查）
  table.isotonic();
  const data = JSON.parse(JSON.stringify(table.toData()));
  const fixed = r5Lp(makeEnv({ valueTable: data }), { ...OPTS, value: 'table' });
  const r = runOnce(fixed);
  assert.equal(r.s.strandings, 0); assert.equal(r.s.rejected_actions, 0); assert.equal(r.s.unfinished, 0);
  // 不学习时价值表不变
  assert.deepEqual(fixed.valueTable()!.toData(), data);
});

test('对照（应报错）：缺求解器、缺历史样本、要学习却没有价值表', () => {
  const env = makeEnv();
  assert.throws(() => r5Lp({ ...env, lp: undefined }), /求解器/);
  assert.throws(() => r5Lp({ ...env, history: undefined }), /历史样本/);
  assert.throws(() => r5Lp(env, { value: 'none', learn: true }), /价值表/);
  assert.throws(() => r5Lp(env, { value: 'table' }), /价值表/);
});
