// 运行一次外卖实验。由 experiments/run.ts 在策略名以 D 开头时转到这里，参数写法相同：
//   npm run exp -- --scenario dev --policy D1 --seed 1 [--set delivery.riders=500 ...] [--popt 策略参数=值 ...] [--out 目录名] [--progress]
// 产物写到 experiments/results/<运行编号>/：meta.json、metrics.json、timeseries.csv、timing.json。
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { loadScenario, applyOverride, runIdOf, RESULTS_DIR } from './lib/scenario.ts';
import { cityContext } from './lib/ride-run.ts';
import { setupDelivery, checkDelivery, deliveryTimeseriesCsv, timedDelivery } from './lib/delivery-run.ts';
import { makeDeliveryPolicy } from '../policies/delivery/index.ts';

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
const policyName = opt('policy', 'D0')!;
const seed = Number(opt('seed', '1'));

const t0 = performance.now();
const sc = loadScenario(scenarioName);
for (const s of sets) applyOverride(sc, s);
const runId = opt('out') ?? runIdOf(scenarioName, policyName, popts, seed, sets);
const ctx = cityContext(sc.city);
const tLoad = performance.now();
let tp!: ReturnType<typeof timedDelivery>;
let raw!: ReturnType<typeof makeDeliveryPolicy>;
const { eng, sim, orders, stores } = setupDelivery(ctx, sc, (env) => (tp = timedDelivery((raw = makeDeliveryPolicy(policyName, popts, env)))).policy, seed);
const tSetup = performance.now();
sim.start(sc.horizon.start_s, sc.horizon.end_s);
if (args.includes('--progress')) {
  let last = performance.now();
  eng.every(3600, sc.horizon.start_s + 3600, () => {
    const now = performance.now();
    console.error(`[exp] 仿真 ${(eng.now / 3600).toFixed(0)} 时：本小时耗时 ${((now - last) / 1000).toFixed(1)} 秒，未指派 ${sim.open.length} 单，已送达 ${sim.m.delivered} 单`);
    last = now;
  });
}
eng.runUntil(sc.horizon.end_s + sc.horizon.drain_s);
const tRun = performance.now();

const checks = checkDelivery(sim);
const metrics = { ...sim.summary(), checks_failed: checks };
let commit = 'unknown', dirty = true;
try { commit = execSync('git rev-parse --short HEAD', { cwd: RESULTS_DIR + '/..' }).toString().trim(); dirty = execSync('git status --porcelain', { cwd: RESULTS_DIR + '/..' }).toString().trim().length > 0; } catch { /* 不在 git 仓库里 */ }
const meta = {
  run_id: runId, kind: 'delivery', commit, dirty, node: process.version,
  scenario: sc, overrides: sets, policy: { name: policyName, opts: popts }, seed,
  derived: { orders: orders.length, stores: stores.length, riders: sim.riders.length },
};
const timing = {
  load_world_ms: Math.round(tLoad - t0), setup_ms: Math.round(tSetup - tLoad), run_ms: Math.round(tRun - tSetup),
  events: eng.processed, policy: tp.report(),
};
const dir = path.join(RESULTS_DIR, runId);
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 1));
fs.writeFileSync(path.join(dir, 'metrics.json'), JSON.stringify(metrics, null, 1));
fs.writeFileSync(path.join(dir, 'timeseries.csv'), deliveryTimeseriesCsv(sim));
fs.writeFileSync(path.join(dir, 'timing.json'), JSON.stringify(timing, null, 1));
// 策略自己的计数（成束个数、推迟次数等）。只有 D3 及以上有
const diag = (raw as { diag?: Record<string, number> }).diag;
if (diag) fs.writeFileSync(path.join(dir, 'diag.json'), JSON.stringify(diag, null, 1));

console.log(`[exp] ${runId}：订单 ${orders.length}，门店 ${stores.length}，骑手 ${sim.riders.length}`);
console.log(`[exp] 加载 ${timing.load_world_ms} ms，搭建 ${timing.setup_ms} ms，运行 ${timing.run_ms} ms，事件 ${eng.processed} 个`);
console.log(JSON.stringify(metrics, null, 1));
if (checks.length) { console.error('[exp] 守恒检查未通过：\n  ' + checks.join('\n  ')); process.exitCode = 1; }
