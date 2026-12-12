// 价值表的水平统计：把时序差分训练前后的表与全日规划的对偶变量放在一起比，写成 <场景>-train-R6TD/diagnose.json。
// 报告第 9 节（R6-TD 的负面结果）里的数字从这个文件取。只读产物，不跑仿真。
// 用法：npx tsx experiments/report/td-diagnose.ts
import fs from 'node:fs';
import path from 'node:path';
import { RESULTS_DIR } from '../lib/scenario.ts';

interface Table { nz: number; K: number; T: number; G: number[]; H: number[] }
const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
const std = (a: number[]) => { const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2))); };

function stats(v: Table, kwhPerLevel: number) {
  const at = (t: number, i: number, k: number) => v.G[t * v.K + k] + v.H[(t * v.nz + i) * v.K + k];
  const level: number[] = [], slope: number[] = [], spread: number[] = [];
  for (let t = 0; t < v.T; t++) {
    const lv: number[] = [], sl: number[] = [], sp: number[] = [];
    for (let k = 0; k < v.K; k++) {
      const col: number[] = [];
      for (let i = 0; i < v.nz; i++) {
        col.push(at(t, i, k));
        if (k + 1 < v.K) sl.push((at(t, i, k + 1) - at(t, i, k)) / kwhPerLevel);
      }
      lv.push(...col);
      sp.push(std(col));
    }
    level.push(mean(lv)); slope.push(mean(sl)); spread.push(mean(sp));
  }
  return {
    level_mean: mean(level), level_period_max: Math.max(...level),
    slope_per_kwh_mean: mean(slope), slope_per_kwh_period_max: Math.max(...slope),
    zone_std_period_min: Math.min(...spread), zone_std_period_max: Math.max(...spread),
  };
}

for (const sc of ['base', 'tight']) {
  const dir = path.join(RESULTS_DIR, `${sc}-train-R6TD`);
  if (!fs.existsSync(path.join(dir, 'value.json'))) { console.log(`[td-diagnose] ${sc}：没有训练产物，跳过`); continue; }
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  const battery: number = meta.scenario?.ridehail?.vehicle?.battery_kwh;
  if (!(battery > 0)) throw new Error(`${sc}：meta.json 里取不到电池容量`);
  const day0: Table = JSON.parse(fs.readFileSync(path.join(dir, 'value-day0.json'), 'utf8'));
  const trained: Table = JSON.parse(fs.readFileSync(path.join(dir, 'value.json'), 'utf8'));
  const kwh = battery / (trained.K - 1);
  const out: Record<string, unknown> = { scenario: sc, battery_kwh: battery, kwh_per_level: kwh, day0: stats(day0, kwh), trained: stats(trained, kwh) };
  // 全日规划的对偶变量在 0 点的水平（各电量档的全城平均）
  const dp = path.join(RESULTS_DIR, `${sc}-dayplan-s1`, 'value_by_period.csv');
  if (fs.existsSync(dp)) {
    const lines = fs.readFileSync(dp, 'utf8').trim().split('\n');
    const head = lines[0].split(',');
    const row0 = lines[1].split(',').map(Number);
    const vs = head.map((h, i) => (h.startsWith('v_k') ? row0[i] : NaN)).filter((x) => Number.isFinite(x));
    out.dual_t0_min = Math.min(...vs); out.dual_t0_max = Math.max(...vs);
    out.dual_slope_per_kwh_t0 = (vs[vs.length - 1] - vs[0]) / battery;
  }
  // 训练记录：前一半天数和后一半天数的误差绝对值均值（验收项 A5 的判据）
  const cv = fs.readFileSync(path.join(dir, 'curve.csv'), 'utf8').trim().split('\n');
  const ch = cv[0].split(',');
  const err = cv.slice(1).map((l) => Number(l.split(',')[ch.indexOf('td_abs_err_mean')]));
  const half = Math.floor(err.length / 2);
  out.days = err.length; out.td_err_first_half = mean(err.slice(0, half)); out.td_err_second_half = mean(err.slice(half));
  fs.writeFileSync(path.join(dir, 'diagnose.json'), JSON.stringify(out, null, 1) + '\n');
  console.log(`[td-diagnose] ${sc}：`, JSON.stringify(out));
}
