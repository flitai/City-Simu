// 报告用的数据读取：从批量实验的 manifest.json 出发，读每次运行的 metrics.json、timing.json、timeseries.csv，
// 并算出报告要用的派生量。报告里的每个数字都经由这里读自产物文件。
import fs from 'node:fs';
import path from 'node:path';
import { RESULTS_DIR } from '../lib/scenario.ts';

export interface RunRec {
  sweep: string;
  id: string;
  scenario: string;
  policy: string;
  popts: Record<string, unknown>;
  sets: string[];
  seed: number;
  /** 格子：场景[+改写]/策略[@参数]。同一格子里只有种子不同 */
  cell: string;
  /** 场景加改写，例如 base 或 base+delivery.riders=6000。同一个 world、同一个种子的各策略面对同一组订单 */
  world: string;
  /** 汇总指标（metrics.json 的数值项）加派生量 */
  m: Record<string, number>;
  /** 分时指标，列名 → 各行的值 */
  ts: Record<string, number[]>;
  dir: string;
}
export interface SweepData {
  name: string;
  note?: string;
  code_hash: string;
  started: string;
  finished?: string;
  runs: RunRec[];
  /** 清单里有但没有可用产物的运行 */
  missing: { id: string; why: string }[];
  total: number;
}

export const worldOf = (scenario: string, sets: string[]) => scenario + (sets.length ? '+' + sets.join(',') : '');
export const poptTagOf = (popts: Record<string, unknown>) => Object.entries(popts).map(([k, v]) => `${k}=${v}`).join(',');
export const cellOf = (scenario: string, sets: string[], policy: string, popts: Record<string, unknown>) =>
  `${worldOf(scenario, sets)}/${policy}${Object.keys(popts).length ? '@' + poptTagOf(popts) : ''}`;

function readCsv(file: string): Record<string, number[]> {
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  const head = lines[0].split(',');
  const out: Record<string, number[]> = Object.fromEntries(head.map((h) => [h, [] as number[]]));
  for (const ln of lines.slice(1)) ln.split(',').forEach((v, i) => out[head[i]].push(v === '' ? NaN : Number(v)));
  return out;
}

/** 分时指标里某个钟点区间 [h0, h1) 内几列的合计 */
function sumHours(ts: Record<string, number[]>, col: string, h0: number, h1: number): number {
  let s = 0;
  ts.t_s.forEach((t, i) => { if (t >= h0 * 3600 && t < h1 * 3600) s += ts[col][i]; });
  return s;
}

function derive(kind: 'ride' | 'delivery' | 'ub', raw: Record<string, unknown>, timing: Record<string, unknown>, ts: Record<string, number[]>): Record<string, number> {
  const m: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) if (typeof v === 'number') m[k] = v;
  if (kind === 'ub') {
    // 上界的指标名对齐到策略运行
    m.profit_adj = m.profit_adj_ub; m.service_rate = m.service_rate_ub; m.served = m.served_ub;
    m.run_s = (Number(timing.build_ms ?? 0) + Number(timing.solve_ms ?? 0)) / 1000;
  } else {
    m.run_s = Number(timing.run_ms) / 1000;
    const pol = (timing.policy ?? {}) as Record<string, { p95_ms?: number; total_ms?: number }>;
    m.batch_p95_ms = pol.onBatch?.p95_ms ?? NaN;
  }
  if (kind !== 'delivery') {
    for (const k of ['profit_adj', 'profit', 'revenue', 'energy_cost', 'km_cost']) if (k in m) m[k + '_wan'] = m[k] / 1e4;
    for (const k of ['km_pickup', 'km_rebalance', 'km_to_charger', 'km_total']) if (k in m) m[k + '_wan'] = m[k] / 1e4;
    if ('charged_kwh' in m) { m.charged_wan_kwh = m.charged_kwh / 1e4; m.price_mean = m.energy_cost / m.charged_kwh; }
  }
  if (kind === 'ride') {
    // 一天结束时（23:45 那一行）还在站外排队的车辆数。profit_adj 不含这笔欠账，单列出来
    const i = ts.t_s.indexOf(86400 - 900);
    m.queue_24h = i >= 0 ? ts.queuing[i] : NaN;
    m.charging_peak = Math.max(...ts.charging.slice(0, 96));
  }
  if (kind === 'delivery') {
    m.gap_to_ideal = m.on_time_rate_ideal - m.on_time_rate;
    // 午高峰（12 点到 13 点下单）的订单里超时的比例。分时指标按下单时刻分箱
    m.noon_late_share = sumHours(ts, 'late', 12, 13) / sumHours(ts, 'delivered', 12, 13);
    m.evening_late_share = sumHours(ts, 'late', 18, 19) / sumHours(ts, 'delivered', 18, 19);
  }
  return m;
}

/** 读一个批量实验。清单文件不存在时返回 null */
export function loadSweep(name: string): SweepData | null {
  const dir = path.join(RESULTS_DIR, name);
  const mf = path.join(dir, 'manifest.json');
  if (!fs.existsSync(mf)) return null;
  const man = JSON.parse(fs.readFileSync(mf, 'utf8')) as {
    note?: string; code_hash: string; started: string; finished?: string;
    runs: { id: string; scenario: string; policy: string; popts: Record<string, unknown>; sets: string[]; seed: number; status: string; problems?: string[] }[];
  };
  const runs: RunRec[] = [];
  const missing: { id: string; why: string }[] = [];
  for (const r of man.runs) {
    const rd = path.join(dir, r.id);
    if (r.status === 'failed') { missing.push({ id: r.id, why: (r.problems ?? ['失败']).join('；') }); continue; }
    if (!fs.existsSync(path.join(rd, 'metrics.json')) || !fs.existsSync(path.join(rd, 'sweep.json'))) { missing.push({ id: r.id, why: r.status === 'pending' ? '还没有跑' : '没有产物' }); continue; }
    const side = JSON.parse(fs.readFileSync(path.join(rd, 'sweep.json'), 'utf8')) as { code_hash: string };
    if (side.code_hash !== man.code_hash) { missing.push({ id: r.id, why: `产物来自另一份代码（${side.code_hash}）` }); continue; }
    const raw = JSON.parse(fs.readFileSync(path.join(rd, 'metrics.json'), 'utf8')) as Record<string, unknown>;
    const timing = JSON.parse(fs.readFileSync(path.join(rd, 'timing.json'), 'utf8')) as Record<string, unknown>;
    const kind = r.policy === 'UB' ? 'ub' : /^D\d/.test(r.policy) ? 'delivery' : 'ride';
    const ts = kind === 'ub' ? {} : readCsv(path.join(rd, 'timeseries.csv'));
    runs.push({
      sweep: name, id: r.id, scenario: r.scenario, policy: r.policy, popts: r.popts, sets: r.sets, seed: r.seed,
      cell: cellOf(r.scenario, r.sets, r.policy, r.popts), world: worldOf(r.scenario, r.sets),
      m: derive(kind, raw, timing, ts), ts, dir: path.relative(RESULTS_DIR, rd),
    });
  }
  // 利润占上界的比例：同一个 world、同一个种子的上界运行
  const ub = new Map(runs.filter((r) => r.policy === 'UB').map((r) => [`${r.world}|${r.seed}`, r.m.profit_adj]));
  for (const r of runs) {
    const u = ub.get(`${r.world}|${r.seed}`);
    if (u !== undefined && 'profit_adj' in r.m) r.m.ub_ratio = r.m.profit_adj / u;
  }
  return { name, note: man.note, code_hash: man.code_hash, started: man.started, finished: man.finished, runs, missing, total: man.runs.length };
}

/** 一个格子里某个指标按种子取值 */
export function bySeed(runs: RunRec[], cell: string, metric: string): Map<number, number> {
  const out = new Map<number, number>();
  for (const r of runs) if (r.cell === cell && Number.isFinite(r.m[metric])) out.set(r.seed, r.m[metric]);
  return out;
}

/** 一个格子的分时曲线：各种子逐行取平均 */
export function meanSeries(runs: RunRec[], cell: string, col: string): number[] {
  const rs = runs.filter((r) => r.cell === cell && r.ts[col]);
  if (!rs.length) return [];
  const n = Math.min(...rs.map((r) => r.ts[col].length));
  const out = new Array<number>(n).fill(0);
  for (const r of rs) for (let i = 0; i < n; i++) out[i] += (Number.isFinite(r.ts[col][i]) ? r.ts[col][i] : 0) / rs.length;
  return out;
}
