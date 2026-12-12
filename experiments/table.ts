// 把若干次运行的汇总指标并排打印成表。数字直接读各运行目录的 metrics.json 和 timing.json。
// 用法：npx tsx experiments/table.ts <运行编号> [<运行编号> ...]
// 运行编号里可以有上界（<场景>-UB-s<种子>），这时最后多一行"利润占上界的比例"。
import fs from 'node:fs';
import path from 'node:path';
import { RESULTS_DIR } from './lib/scenario.ts';

const ids = process.argv.slice(2);
const KEYS = ['service_rate', 'abandon_rate', 'wait_mean_s', 'wait_p95_s', 'empty_km_share', 'km_pickup', 'km_rebalance', 'km_to_charger',
  'trips_per_vehicle_day', 'queue_wait_mean_s', 'queue_wait_p95_s', 'charge_sessions', 'charged_kwh', 'revenue', 'energy_cost', 'km_cost',
  'profit_adj', 'soc_mean_end', 'strandings', 'rejected_actions'];
// 上界的运行目录（<场景>-UB-s<种子>）指标名不同：served_ub、service_rate_ub、profit_adj_ub。这里对齐到策略运行的列名
const UB_MAP: Record<string, string> = { service_rate: 'service_rate_ub', profit_adj: 'profit_adj_ub', revenue: 'revenue', energy_cost: 'energy_cost', km_cost: 'km_cost', charged_kwh: 'charged_kwh', served: 'served_ub' };
const runs = ids.map((id) => {
  const dir = path.join(RESULTS_DIR, id);
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'metrics.json'), 'utf8'));
  const t = JSON.parse(fs.readFileSync(path.join(dir, 'timing.json'), 'utf8'));
  const ub = 'profit_adj_ub' in raw;
  const m: Record<string, unknown> = ub ? Object.fromEntries(Object.entries(UB_MAP).map(([k, v]) => [k, raw[v]])) : raw;
  return { id, m, ub, checks: ub ? '' : String(raw.checks_failed.length), run_s: (((ub ? t.build_ms + t.solve_ms : t.run_ms) as number) / 1000).toFixed(1) };
});
const w = Math.max(11, ...ids.map((s) => s.length + 1));
const cell = (v: unknown) => (v === undefined ? '' : String(v));
console.log('指标'.padEnd(22) + runs.map((r) => r.id.padStart(w)).join(''));
for (const k of ['served', ...KEYS]) console.log(k.padEnd(24) + runs.map((r) => cell(r.m[k]).padStart(w)).join(''));
console.log('checks_failed'.padEnd(24) + runs.map((r) => r.checks.padStart(w)).join(''));
console.log('run_s'.padEnd(24) + runs.map((r) => r.run_s.padStart(w)).join(''));
// 有上界时，给出各策略的利润占上界的比例
const ubRun = runs.find((r) => r.ub);
if (ubRun) console.log('profit_adj / UB'.padEnd(24) + runs.map((r) => (Number(r.m.profit_adj) / Number(ubRun.m.profit_adj)).toFixed(4).padStart(w)).join(''));
