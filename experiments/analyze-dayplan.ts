// 全日规划的结构分析：电量敏感度与到站距离的关系、充电的起始电量、价值表的日内形状。
// 对应 docs/dispatch/20-ridehail-design.md 第 5.2 节的验收项 A4（Afèche 等 2026 的阈值结构）。
// 用法：npx tsx experiments/analyze-dayplan.ts --scenario base [--seed 1] [--set 键=值 ...]
// 产物写到 experiments/results/<场景>-dayplan-s<种子>/：zones.csv（每个粗分区一行）、value_by_period.csv、summary.json。
import fs from 'node:fs';
import path from 'node:path';
import { loadScenario, applyOverride, RESULTS_DIR } from './lib/scenario.ts';
import { cityContext, setupRide } from './lib/ride-run.ts';
import { loadHistory } from './lib/history-cache.ts';
import { loadLpSolver } from '../policies/solvers/lp.ts';
import { r5Lp, type R5Policy } from '../policies/ridehail/r5-lp.ts';

const args = process.argv.slice(2);
const opt = (k: string, d?: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const sets = args.flatMap((a, i) => (a === '--set' ? [args[i + 1]] : []));
const scenarioName = opt('scenario', 'base')!, seed = Number(opt('seed', '1'));
const sc = loadScenario(scenarioName);
for (const s of sets) applyOverride(sc, s);
const ctx = cityContext(sc.city);
const lp = await loadLpSolver();
const history = loadHistory(ctx, sc, 5, undefined, (m) => console.error(`[dayplan] ${m}`));
let policy!: R5Policy;
const t0 = performance.now();
const { sim } = setupRide(ctx, sc, (env) => (policy = r5Lp(env, { value: 'lp' })), seed, { lp, history });
// start 只做初始化（策略在这里解全日规划），不推进仿真
sim.start(sc.horizon.start_s, sc.horizon.end_s);
const solveS = (performance.now() - t0) / 1000;
const day = policy.diag.day!, V = policy.valueTable()!, d = policy.fluidData();
const { nz, K } = d, T = V.T;
const C = sim.p.battery_kwh;
const pbar = sim.p.price_by_hour.reduce((a, b) => a + b, 0) / 24;
const energyStep = (C * pbar) / (K - 1);   // 多一档电量按平均电价值多少钱

// 每个区：到站距离、日订单量（历史样本）、电量敏感度（第 1 档到第 2 档的价值差，对时段取平均）、充电起始电量
const demand = new Float64Array(nz);
for (let h = 0; h < 24; h++) for (let i = 0; i < nz; i++) demand[i] += history.count[h * nz + i] / history.days;
const rows: { i: number; h3: string; dist_km: number; ports: number; orders: number; sens: number; sens_peak: number; charges: number; charge_soc: number }[] = [];
for (let i = 0; i < nz; i++) {
  let s = 0, sp = 0, np = 0;
  for (let t = 0; t < T; t++) {
    const dv = V.at(i, 2, t) - V.at(i, 1, t);
    s += dv;
    const hour = ((V.t0 + t * V.dt) % 86400) / 3600;
    if (hour >= 7 && hour < 20) { sp += dv; np++; }
  }
  let n = 0, soc = 0;
  for (let k = 0; k < K; k++) { n += day.chargeFrom[i * K + k]; soc += day.chargeFrom[i * K + k] * (k / (K - 1)); }
  rows.push({ i, h3: sim.w.zones.coarse.h3[i], dist_km: d.accDist[i] / 1000, ports: d.ports[i], orders: demand[i], sens: s / T, sens_peak: np ? sp / np : 0, charges: n, charge_soc: n > 0 ? soc / n : NaN });
}
const corr = (a: number[], b: number[], w?: number[]) => {
  const ww = w ?? a.map(() => 1), sw = ww.reduce((x, y) => x + y, 0);
  const ma = a.reduce((x, y, k) => x + y * ww[k], 0) / sw, mb = b.reduce((x, y, k) => x + y * ww[k], 0) / sw;
  let sab = 0, saa = 0, sbb = 0;
  for (let k = 0; k < a.length; k++) { sab += ww[k] * (a[k] - ma) * (b[k] - mb); saa += ww[k] * (a[k] - ma) ** 2; sbb += ww[k] * (b[k] - mb) ** 2; }
  return sab / Math.sqrt(saa * sbb);
};
// 只看有需求的区（日订单不少于 50），否则边缘的空区会主导相关系数
const act = rows.filter((r) => r.orders >= 50 && Number.isFinite(r.dist_km));
const chg = act.filter((r) => r.charges >= 1);
const med = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const dmed = med(act.map((r) => r.dist_km));
const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
const summary = {
  scenario: scenarioName, seed, lp: { rows: day.rows, cols: day.cols, nonzeros: day.nonzeros, optimal: day.optimal, objective: r4(day.objective), solve_s: Math.round(solveS) },
  plan: { served: r4(day.served), charges: r4(day.charges), moves: r4(day.moves), charged_kwh: r4(day.chargedKwh), energy_cost: r4(day.energyCost) },
  energy_value_per_level: r4(energyStep),
  zones_active: act.length, dist_median_km: r4(dmed),
  // 电量敏感度（元/档）与到站距离的相关系数：不加权、按日订单量加权；全天平均和 7 到 20 点平均
  corr_sens_dist: r4(corr(act.map((r) => r.dist_km), act.map((r) => r.sens))),
  corr_sens_dist_weighted: r4(corr(act.map((r) => r.dist_km), act.map((r) => r.sens), act.map((r) => r.orders))),
  corr_sens_peak_dist: r4(corr(act.map((r) => r.dist_km), act.map((r) => r.sens_peak))),
  sens_near_mean: r4(mean(act.filter((r) => r.dist_km <= dmed).map((r) => r.sens))),
  sens_far_mean: r4(mean(act.filter((r) => r.dist_km > dmed).map((r) => r.sens))),
  // 充电起始电量（按车次加权的平均电量状态）：离站近的区和远的区
  zones_charging: chg.length,
  charge_soc_near: r4(mean(chg.filter((r) => r.dist_km <= dmed).map((r) => r.charge_soc))),
  charge_soc_far: r4(mean(chg.filter((r) => r.dist_km > dmed).map((r) => r.charge_soc))),
  corr_charge_soc_dist: chg.length > 2 ? r4(corr(chg.map((r) => r.dist_km), chg.map((r) => r.charge_soc), chg.map((r) => r.charges))) : null,
};
const dir = path.join(RESULTS_DIR, `${scenarioName}-dayplan-s${seed}`);
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'zones.csv'), 'zone,h3,dist_to_station_km,ports,orders_per_day,sens_yuan_per_level,sens_peak_yuan_per_level,charge_starts,charge_start_soc\n'
  + rows.map((r) => [r.i, r.h3, r.dist_km.toFixed(3), r.ports, r.orders.toFixed(1), r.sens.toFixed(3), r.sens_peak.toFixed(3), r.charges.toFixed(2), Number.isNaN(r.charge_soc) ? '' : r.charge_soc.toFixed(3)].join(',')).join('\n') + '\n');
// 价值表的日内形状：各时段、各电量档对区域的平均，以及开始充电的车次
const vb = ['t_s,' + Array.from({ length: K }, (_, k) => `v_k${k}`).join(',') + ',charge_starts,served'];
for (let t = 0; t < T; t++) {
  const cols: string[] = [];
  for (let k = 0; k < K; k++) { let s = 0; for (let i = 0; i < nz; i++) s += V.at(i, k, t); cols.push((s / nz).toFixed(3)); }
  vb.push(`${V.t0 + t * V.dt},${cols.join(',')},${day.chargeStartsByT[t].toFixed(2)},${day.servedByT[t].toFixed(1)}`);
}
fs.writeFileSync(path.join(dir, 'value_by_period.csv'), vb.join('\n') + '\n');
fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(summary, null, 1));
console.log(JSON.stringify(summary, null, 1));
