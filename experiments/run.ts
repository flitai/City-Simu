// 运行一次实验。
// 用法：npm run exp -- --scenario dev --policy R1 --seed 1 [--set ridehail.fleet=800 ...] [--popt 策略参数=值 ...] [--out 目录名] [--value 价值表文件]
// 产物写到 experiments/results/<运行编号>/：meta.json、metrics.json、timeseries.csv、timing.json
// （含义见 docs/dispatch/00-conventions.md 第 7 节）。
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { loadScenario, applyOverride, runIdOf, RESULTS_DIR } from './lib/scenario.ts';
import { cityContext, setupRide, checkRide, timeseriesCsv, timed } from './lib/ride-run.ts';
import { makeRidePolicy, NEEDS_LP } from '../policies/ridehail/index.ts';
import { loadLpSolver } from '../policies/solvers/lp.ts';
import { loadHistory } from './lib/history-cache.ts';
import type { RideEnv } from '../policies/ridehail/env.ts';
import type { R5Policy } from '../policies/ridehail/r5-lp.ts';

const args = process.argv.slice(2);
const opt = (k: string, d?: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const sets = args.flatMap((a, i) => (a === '--set' ? [args[i + 1]] : []));
const popts: Record<string, unknown> = {};
for (const e of args.flatMap((a, i) => (a === '--popt' ? [args[i + 1]] : []))) {
  const k = e.indexOf('=');
  if (k < 0) throw new Error(`策略参数应写成 键=值：${e}`);
  try { popts[e.slice(0, k)] = JSON.parse(e.slice(k + 1)); } catch { popts[e.slice(0, k)] = e.slice(k + 1); }
}
const scenarioName = opt('scenario', 'dev')!;
const policyName = opt('policy', 'R0')!;
const seed = Number(opt('seed', '1'));
// 策略名以 D 加数字开头的是外卖实验，转给 run-delivery.ts（参数写法相同）
if (/^D\d/.test(policyName)) { await import('./run-delivery.ts'); process.exit(process.exitCode ?? 0); }

const t0 = performance.now();
const sc = loadScenario(scenarioName);
for (const s of sets) applyOverride(sc, s);
const runId = opt('out') ?? runIdOf(scenarioName, policyName, popts, seed, sets);
const ctx = cityContext(sc.city);
const tLoad = performance.now();
// 用到线性规划的策略：先加载求解器和历史样本（训练种子生成，有缓存），外部价值表用 --value 文件 给出
const extras: Partial<RideEnv> = {};
if (NEEDS_LP.has(policyName)) {
  extras.lp = await loadLpSolver();
  extras.history = loadHistory(ctx, sc, 5, undefined, (m) => console.error(`[exp] ${m}`));
  const vf = opt('value');
  if (vf) extras.valueTable = JSON.parse(fs.readFileSync(vf, 'utf8'));
}
const tPrep = performance.now();
let tp!: ReturnType<typeof timed>;
let raw!: ReturnType<typeof makeRidePolicy>;
const { eng, sim, requests, stations } = setupRide(ctx, sc, (env) => (tp = timed(raw = makeRidePolicy(policyName, popts, env))).policy, seed, extras);
const tSetup = performance.now();
sim.start(sc.horizon.start_s, sc.horizon.end_s);
if (args.includes('--progress')) {
  // 每个仿真小时报一次进度。只用于观察耗时，不影响指标
  let last = performance.now();
  eng.every(3600, sc.horizon.start_s + 3600, () => {
    const now = performance.now();
    const c = tp.report();
    console.error(`[exp] 仿真 ${(eng.now / 3600).toFixed(0)} 时：本小时耗时 ${((now - last) / 1000).toFixed(1)} 秒，等待订单 ${sim.waiting.length}，批量匹配累计 ${((c.onBatch?.total_ms ?? 0) / 1000).toFixed(1)} 秒，空车回调累计 ${((c.onIdle?.total_ms ?? 0) / 1000).toFixed(1)} 秒`);
    last = now;
  });
}
eng.runUntil(sc.horizon.end_s + sc.horizon.drain_s);
const tRun = performance.now();

const checks = checkRide(sim);
const metrics = { ...sim.summary(), checks_failed: checks };
let commit = 'unknown', dirty = true;
try { commit = execSync('git rev-parse --short HEAD', { cwd: RESULTS_DIR + '/..' }).toString().trim(); dirty = execSync('git status --porcelain', { cwd: RESULTS_DIR + '/..' }).toString().trim().length > 0; } catch { /* 不在 git 仓库里 */ }
const meta = {
  run_id: runId, kind: 'ridehail', commit, dirty, node: process.version,
  scenario: sc, overrides: sets, policy: { name: policyName, opts: popts }, seed,
  derived: { requests: requests.length, stations: stations.length, ports: stations.reduce((a, s) => a + s.ports, 0), vehicles: sim.vehicles.length },
};
const timing = {
  load_world_ms: Math.round(tLoad - t0), prepare_ms: Math.round(tPrep - tLoad), setup_ms: Math.round(tSetup - tPrep), run_ms: Math.round(tRun - tSetup),
  events: eng.processed, policy: tp.report(),
  // 策略自己的运行统计（线性规划的求解次数、要求和实际派出的车次等），只有 R5、R6 有
  diag: 'diag' in raw ? (({ day, ...rest }) => ({ ...rest, day: day && { optimal: day.optimal, objective: day.objective, served: day.served, rows: day.rows, cols: day.cols, nonzeros: day.nonzeros } }))((raw as R5Policy).diag) : undefined,
};
const dir = path.join(RESULTS_DIR, runId);
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 1));
fs.writeFileSync(path.join(dir, 'metrics.json'), JSON.stringify(metrics, null, 1));
fs.writeFileSync(path.join(dir, 'timeseries.csv'), timeseriesCsv(sim));
fs.writeFileSync(path.join(dir, 'timing.json'), JSON.stringify(timing, null, 1));

console.log(`[exp] ${runId}：订单 ${requests.length}，车辆 ${sim.vehicles.length}，充电站 ${stations.length} 个共 ${meta.derived.ports} 桩`);
console.log(`[exp] 加载 ${timing.load_world_ms} ms，搭建 ${timing.setup_ms} ms，运行 ${timing.run_ms} ms，事件 ${eng.processed} 个`);
console.log(JSON.stringify(metrics, null, 1));
if (checks.length) { console.error('[exp] 守恒检查未通过：\n  ' + checks.join('\n  ')); process.exitCode = 1; }
