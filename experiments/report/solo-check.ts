// 单独运行的核对：其他批量实验都结束之后，把标称场景种子 1 的 R1、R3、R5 和 R5 的提速变体各单独重跑一次（批量清单 h7solo，并行数 1）。
// 这个脚本做两件事：一是把重跑的 metrics.json、timeseries.csv 与批量清单 h1（提速变体是 habl）里同一次运行的逐字节比较
// （可复现性的又一次核对）；二是把单独运行和批量并行两种情况下的仿真耗时并排记下来。
// 结果写成 h7solo/solo-check.json，报告结论一节和"未达预期"一节里的相应数字从这个文件取。只读产物，不跑仿真。
// 用法：npx tsx experiments/report/solo-check.ts
import fs from 'node:fs';
import path from 'node:path';
import { RESULTS_DIR } from '../lib/scenario.ts';

/** 键名、运行编号、并行时的同一次运行所在的清单 */
const RUNS: [string, string, string][] = [['R1', 'base-R1-s1', 'h1'], ['R3', 'base-R3-s1', 'h1'], ['R5', 'base-R5-s1', 'h1'], ['R5_fast', 'base-R5@mix_mass=0.9_lp_horizon=5400-s1', 'habl']];
const same = (a: string, b: string) => fs.existsSync(a) && fs.existsSync(b) && fs.readFileSync(a).equals(fs.readFileSync(b));
const runS = (dir: string) => Number(JSON.parse(fs.readFileSync(path.join(dir, 'timing.json'), 'utf8')).run_ms) / 1000;

const out: Record<string, unknown> = {
  note: '标称场景、种子 1。solo 是其他批量实验都结束后单独运行的一次，sweep 是批量清单 h1（R5_fast 是 habl）里多个进程并行时的同一次运行。R5_fast 是提速变体（mix_mass=0.9、lp_horizon=5400）。run_s 只含仿真本身，不含载入和准备历史样本的时间',
};
let allSame = true;
let n = 0;
for (const [p, id, from] of RUNS) {
  const solo = path.join(RESULTS_DIR, 'h7solo', id);
  const sweep = path.join(RESULTS_DIR, from, id);
  if (!fs.existsSync(path.join(solo, 'metrics.json'))) { out[p] = { missing: true }; allSame = false; continue; }
  const metricsSame = same(path.join(solo, 'metrics.json'), path.join(sweep, 'metrics.json'));
  const seriesSame = same(path.join(solo, 'timeseries.csv'), path.join(sweep, 'timeseries.csv'));
  allSame &&= metricsSame && seriesSame;
  n++;
  const a = runS(solo), b = runS(sweep);
  out[p] = { metrics_identical: metricsSame, timeseries_identical: seriesSame, solo_run_s: a, sweep_run_s: b, sweep_over_solo: b / a };
}
out.runs_compared = n;
out.all_identical = allSame && n === RUNS.length;

const file = path.join(RESULTS_DIR, 'h7solo', 'solo-check.json');
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(out, null, 1) + '\n');
console.log(`[solo-check] 写出 ${file}`);
console.log(JSON.stringify(out, null, 1));
