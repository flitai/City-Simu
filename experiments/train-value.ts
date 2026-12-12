// 价值表的时序差分训练。设计见 docs/dispatch/20-ridehail-design.md 第 3.7 节。
// 用法：npx tsx experiments/train-value.ts --scenario base [--days 10] [--seed0 1101] [--set 键=值 ...] [--popt 策略参数=值 ...] [--out 目录名]
//
// 在训练种子上一天接一天地跑 R6：第一天的价值表是全日规划的对偶变量，之后每天接着上一天的表继续修正。
// 每天结束后对表做一次保序。步长按天衰减：第 n 天乘 1/(1 + n/n0)。
// 产物写到 experiments/results/<场景>-train-R6TD/：value.json（最后的价值表）、value-day0.json（第一天结束后的表，便于对比）、
// curve.csv（收敛曲线）、meta.json。
// 评估时用：npm run exp -- --scenario base --policy R6-TD --value experiments/results/base-train-R6TD/value.json
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { loadScenario, applyOverride, RESULTS_DIR } from './lib/scenario.ts';
import { cityContext, setupRide, checkRide } from './lib/ride-run.ts';
import { loadHistory } from './lib/history-cache.ts';
import { loadLpSolver } from '../policies/solvers/lp.ts';
import { r5Lp, R5_DEFAULT, type R5Opts, type R5Policy } from '../policies/ridehail/r5-lp.ts';
import type { ValueTableData } from '../policies/ridehail/value.ts';

const args = process.argv.slice(2);
const opt = (k: string, d?: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const sets = args.flatMap((a, i) => (a === '--set' ? [args[i + 1]] : []));
const popts: Record<string, unknown> = {};
for (const e of args.flatMap((a, i) => (a === '--popt' ? [args[i + 1]] : []))) {
  const k = e.indexOf('=');
  try { popts[e.slice(0, k)] = JSON.parse(e.slice(k + 1)); } catch { popts[e.slice(0, k)] = e.slice(k + 1); }
}
const scenarioName = opt('scenario', 'base')!;
const days = Number(opt('days', '10')), seed0 = Number(opt('seed0', '1101')), n0 = Number(opt('n0', '5'));
const sc = loadScenario(scenarioName);
for (const s of sets) applyOverride(sc, s);
const runId = opt('out') ?? `${scenarioName}-train-R6TD`;
const dir = path.join(RESULTS_DIR, runId);
fs.mkdirSync(dir, { recursive: true });

const ctx = cityContext(sc.city);
const lp = await loadLpSolver();
const history = loadHistory(ctx, sc, 5, undefined, (m) => console.error(`[train] ${m}`));
const base = { ...R5_DEFAULT, ...(popts as Partial<R5Opts>) };

let table: ValueTableData | undefined;
const rows = ['day,seed,alpha_g,alpha_h,service_rate,profit_adj,td_segments,td_abs_err_mean,table_abs_change_mean,run_s'];
for (let n = 0; n < days; n++) {
  const t0 = performance.now();
  const decay = 1 / (1 + n / n0);
  const o: Partial<R5Opts> = { ...popts, value: table ? 'table' : 'lp', learn: true, alpha_g: base.alpha_g * decay, alpha_h: base.alpha_h * decay };
  let policy!: R5Policy;
  const { eng, sim } = setupRide(ctx, sc, (env) => (policy = r5Lp(env, o)), seed0 + n, { lp, history, valueTable: table });
  sim.start(sc.horizon.start_s, sc.horizon.end_s);
  eng.runUntil(sc.horizon.end_s + sc.horizon.drain_s);
  const bad = checkRide(sim);
  if (bad.length) throw new Error(`第 ${n} 天守恒检查未通过：${bad.join('；')}`);
  const s = sim.summary();
  if (s.strandings || s.rejected_actions) throw new Error(`第 ${n} 天出现抛锚 ${s.strandings} 次、被拒动作 ${s.rejected_actions} 次`);
  const v = policy.valueTable()!;
  v.isotonic();
  const next = v.toData();
  // 与上一天的表相比，各格的平均变化（第一天与对偶变量初值相比不在这里算，记为空）
  let change = '';
  if (table) {
    let sum = 0;
    for (let i = 0; i < next.H.length; i++) sum += Math.abs(next.H[i] - table.H[i]);
    let g = 0;
    for (let i = 0; i < next.G.length; i++) g += Math.abs(next.G[i] - table.G[i]);
    change = (sum / next.H.length + g / next.G.length).toFixed(4);
  }
  table = next;
  const g = policy.diag;
  const sec = (performance.now() - t0) / 1000;
  rows.push([n, seed0 + n, o.alpha_g!.toFixed(5), o.alpha_h!.toFixed(5), s.service_rate, s.profit_adj, g.tdSegments, (g.tdAbsErr / Math.max(1, g.tdSegments)).toFixed(4), change, sec.toFixed(0)].join(','));
  console.error(`[train] 第 ${n} 天（种子 ${seed0 + n}）：完成率 ${s.service_rate}，利润 ${s.profit_adj}，片段 ${g.tdSegments}，误差均值 ${(g.tdAbsErr / Math.max(1, g.tdSegments)).toFixed(3)}，用时 ${sec.toFixed(0)} 秒`);
  // 每天都落盘，中途断了也有结果
  fs.writeFileSync(path.join(dir, 'curve.csv'), rows.join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'value.json'), JSON.stringify(table));
  if (n === 0) fs.writeFileSync(path.join(dir, 'value-day0.json'), JSON.stringify(table));
}
let commit = 'unknown', dirty = true;
try { commit = execSync('git rev-parse --short HEAD', { cwd: RESULTS_DIR + '/..' }).toString().trim(); dirty = execSync('git status --porcelain', { cwd: RESULTS_DIR + '/..' }).toString().trim().length > 0; } catch { /* 不在 git 仓库里 */ }
fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ run_id: runId, kind: 'ridehail-train', commit, dirty, node: process.version, scenario: sc, overrides: sets, policy: { name: 'R6-TD', opts: popts }, days, seed0, n0 }, null, 1));
console.log(rows.join('\n'));
