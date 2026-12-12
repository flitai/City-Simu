// 批量间隔实验（d5）的诊断：午高峰时空闲骑手数和未派订单数，按批量间隔对比，写成 d5/diagnose.json。
// 报告第 8 节"批量间隔与并单上限"小节里的数字从这个文件取。只读产物，不跑仿真。
// 用法：npx tsx experiments/report/d5-diagnose.ts
import fs from 'node:fs';
import path from 'node:path';
import { RESULTS_DIR } from '../lib/scenario.ts';

const SEEDS = [1, 2, 3, 4, 5];
/** 12 点到 13 点之间的采样时刻（时序文件每 900 秒一行） */
const NOON = (t: number) => t >= 12 * 3600 && t < 13 * 3600;
const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;

function noonMean(dir: string, cols: string[]): Record<string, number> {
  const lines = fs.readFileSync(path.join(RESULTS_DIR, dir, 'timeseries.csv'), 'utf8').trim().split('\n');
  const head = lines[0].split(',');
  const rows = lines.slice(1).map((l) => l.split(',').map(Number)).filter((r) => NOON(r[0]));
  if (rows.length === 0) throw new Error(`${dir} 的时序文件里没有 12 点到 13 点的行`);
  return Object.fromEntries(cols.map((c) => {
    const j = head.indexOf(c);
    if (j < 0) throw new Error(`${dir} 的时序文件没有 ${c} 这一列`);
    return [c, mean(rows.map((r) => r[j]))];
  }));
}

const COLS = ['idle', 'open_orders', 'assigned_orders', 'online'];
const cells: Record<string, (seed: number) => string> = {
  batch_15: (s) => `d5/base-D3@batch_s=15-s${s}`,
  batch_30: (s) => `d1/base-D3-s${s}`,
  batch_60: (s) => `d5/base-D3@batch_s=60-s${s}`,
  batch_120: (s) => `d5/base-D3@batch_s=120-s${s}`,
};
const out: Record<string, unknown> = { note: 'D3 在 12 点到 13 点之间各采样时刻的平均，再对评估种子 1 到 5 取平均', seeds: SEEDS };
for (const [name, dirOf] of Object.entries(cells)) {
  const per = SEEDS.map((s) => noonMean(dirOf(s), COLS));
  out[name] = Object.fromEntries(COLS.map((c) => [`noon_${c}`, mean(per.map((p) => p[c]))]));
}
// 两个设置的运行必须逐字节相同才能说"三单的束从未成形"
out.bundle_max_2_identical = SEEDS.every((s) =>
  fs.readFileSync(path.join(RESULTS_DIR, `d5/base-D3@bundle_max=2-s${s}/metrics.json`)).equals(fs.readFileSync(path.join(RESULTS_DIR, `d1/base-D3-s${s}/metrics.json`))));
const file = path.join(RESULTS_DIR, 'd5', 'diagnose.json');
fs.writeFileSync(file, JSON.stringify(out, null, 1) + '\n');
console.log(`[d5-diagnose] 写出 ${file}`);
console.log(JSON.stringify(out, null, 1));
