// 事后流体上界（参考上界 UB）。设计见 docs/dispatch/20-ridehail-design.md 第 3.3 节。
// 用法：npx tsx experiments/ub.ts --scenario base --seed 1 [--set 键=值 ...] [--K 6] [--dt 1800] [--mass 1] [--out 目录名]
//
// 数据取自评估当天的真实订单和初始车队（与同场景同种子的策略运行完全相同），参数取乐观值：
// 区内接驾为零、桩全时可用、没有行程时间噪声。产物写到 experiments/results/<场景>-UB-s<种子>/。
// 它不是严格上界，四处近似见设计报告第 7 节。
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { loadScenario, applyOverride, RESULTS_DIR } from './lib/scenario.ts';
import { cityContext, setupRide } from './lib/ride-run.ts';
import { fareEstimator } from './lib/history-cache.ts';
import { makeRidePolicy } from '../policies/ridehail/index.ts';
import { loadLpSolver } from '../policies/solvers/lp.ts';
import { addDay, emptyStats, BINS } from '../policies/ridehail/history.ts';
import { fluidDataFromSim, solveFluid, addBySoc, type FluidRun } from '../policies/ridehail/fluid.ts';

const args = process.argv.slice(2);
const opt = (k: string, d?: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const sets = args.flatMap((a, i) => (a === '--set' ? [args[i + 1]] : []));
const scenarioName = opt('scenario', 'base')!, seed = Number(opt('seed', '1'));
const K = Number(opt('K', '6')), mass = Number(opt('mass', '1')), dt = Number(opt('dt', '1800'));
if (dt % 900 !== 0) throw new Error('时段长应是 900 秒的整数倍');

const sc = loadScenario(scenarioName);
for (const s of sets) applyOverride(sc, s);
const runId = opt('out') ?? `${scenarioName}-UB-s${seed}${sets.length ? '-' + sets.join('_').replace(/[^\w.=-]/g, '') : ''}`;
const ctx = cityContext(sc.city);
// --lplog、--lpopt 键=值 只用于排查求解器的问题
const lpopts: Record<string, string | number | boolean> = {};
for (const e of args.flatMap((a, i) => (a === '--lpopt' ? [args[i + 1]] : []))) { const k = e.indexOf('='); try { lpopts[e.slice(0, k)] = JSON.parse(e.slice(k + 1)); } catch { lpopts[e.slice(0, k)] = e.slice(k + 1); } }
const lp = await loadLpSolver({ log: args.includes('--lplog'), extra: lpopts });
// 策略在这里用不上，只借 setupRide 得到与策略运行相同的订单、充电站和初始车队
const { sim, requests, stations } = setupRide(ctx, sc, (env) => makeRidePolicy('R1', undefined, env), seed);
const zc = ctx.w.zones.coarse, nz = zc.count, p = sim.p;

const t0 = performance.now();
const st = emptyStats(nz);
addDay(st, requests, ctx.w.router.newSearch(), zc.ofNode, fareEstimator(p, sc.travel.car_ratio_by_hour));
const data = fluidDataFromSim(sim, st, K, dt, mass);
const T = Math.ceil((sc.horizon.end_s - sc.horizon.start_s) / dt);
if (sc.horizon.start_s % 86400 !== 0 || T > BINS) throw new Error('上界脚本目前只支持从 0 点起、不超过一天的时域');
const pbar = p.price_by_hour.reduce((a, b) => a + b, 0) / p.price_by_hour.length;
const run: FluidRun = {
  t0: sc.horizon.start_s, T,
  lambda: new Float64Array(T * nz),
  inflow: new Float64Array(T * nz * K), portUsed: new Float64Array(T * nz),
  terminal: (_i, k) => (k / (K - 1)) * p.battery_kwh * pbar,
  pick_s: 0, pick_m: 0, eta: 1, smin: 0,
};
// 当天实际订单按 15 分钟计数，合并到线性规划的时段
for (let bin = 0; bin < BINS; bin++) {
  const t = Math.floor((bin * 900) / dt);
  if (t < T) for (let i = 0; i < nz; i++) run.lambda[t * nz + i] += st.binCount[bin * nz + i];
}
let e0 = 0;
for (const v of sim.vehicles) { addBySoc(run.inflow, zc.ofNode[v.node] * K, K, sim.soc(v)); e0 += sim.energy(v); }
const tBuild = performance.now();
const res = solveFluid(lp, data, run);
const tSolve = performance.now();

const r = (v: number, d = 1) => Math.round(v * 10 ** d) / 10 ** d;
const routable = requests.length - st.unroutable;
const metrics = {
  optimal: res.optimal, lp_status: res.status,
  requests: requests.length,
  served_ub: r(res.served), service_rate_ub: r(res.served / requests.length, 4),
  revenue: r(res.revenue), km_cost: r(res.kmCost), energy_cost: r(res.energyCost), charged_kwh: r(res.chargedKwh),
  moves: r(res.moves), charges: r(res.charges),
  // 与仿真指标 profit_adj 同口径：利润 +（结束电量 − 开始电量）× 平均电价
  profit_adj_ub: r(res.objective - e0 * pbar),
  energy_delta_kwh: r(res.terminalValue / pbar - e0),
  terminal_mass: r(res.terminalMass, 3), routable_requests: routable,
  lp: { rows: res.rows, cols: res.cols, nonzeros: res.nonzeros, K, dt, T, mix_mass: mass },
};
let commit = 'unknown', dirty = true;
try { commit = execSync('git rev-parse --short HEAD', { cwd: RESULTS_DIR + '/..' }).toString().trim(); dirty = execSync('git status --porcelain', { cwd: RESULTS_DIR + '/..' }).toString().trim().length > 0; } catch { /* 不在 git 仓库里 */ }
const meta = {
  run_id: runId, kind: 'ridehail-ub', commit, dirty, node: process.version, scenario: sc, overrides: sets, seed,
  derived: { requests: requests.length, stations: stations.length, ports: stations.reduce((a, s) => a + s.ports, 0), vehicles: sim.vehicles.length },
};
const dir = path.join(RESULTS_DIR, runId);
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 1));
fs.writeFileSync(path.join(dir, 'metrics.json'), JSON.stringify(metrics, null, 1));
fs.writeFileSync(path.join(dir, 'timing.json'), JSON.stringify({ build_ms: Math.round(tBuild - t0), solve_ms: Math.round(tSolve - tBuild) }, null, 1));
fs.writeFileSync(path.join(dir, 'served_by_period.csv'), 't_s,requests,served_ub,charge_starts\n' + Array.from({ length: T }, (_, t) => {
  let lam = 0; for (let i = 0; i < nz; i++) lam += run.lambda[t * nz + i];
  return `${t * dt},${lam},${res.servedByT[t].toFixed(2)},${res.chargeStartsByT[t].toFixed(2)}`;
}).join('\n') + '\n');
console.log(`[ub] ${runId}：线性规划 ${res.rows} 行 ${res.cols} 列 ${res.nonzeros} 非零，建模 ${Math.round(tBuild - t0)} ms，求解 ${Math.round(tSolve - tBuild)} ms`);
console.log(JSON.stringify(metrics, null, 1));
if (!res.optimal) { console.error('[ub] 线性规划没有解到最优'); process.exitCode = 1; }
