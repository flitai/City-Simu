// 批量跑实验：把一份清单展开成若干次运行，多进程并行，跑完逐个核对产物。
// 用法：npm run exp:sweep -- <清单名> [--jobs 6] [--only 正则] [--dry] [--force]
//
// 清单文件是 experiments/sweeps/<清单名>.json：
//   { "note": "说明", "groups": [ { "scenario": "base", "policies": ["R1", "R3"], "seeds": "1..10",
//       "sets": [[], ["ridehail.fleet=4800"]], "popts": [{}, {"interval": 20}], "value": "experiments/results/{scenario}-train-R6TD/value.json" } ] }
// 一组里"场景改写 × 策略参数 × 策略 × 种子"全部组合各跑一次。sets、popts 缺省时各只有一个空项。
// 策略名 UB 表示事后流体上界（转给 ub.ts）。value 只对 R6-TD 起作用，{scenario} 换成场景名。
//
// 产物在 experiments/results/<清单名>/<运行编号>/，运行编号的写法与单次运行相同。另外写：
//   <清单名>/manifest.json          每次运行的状态、耗时、退出码，以及本次代码的摘要值
//   <清单名>/<运行编号>/sweep.json   这次运行所用代码的摘要值和耗时
//   <清单名>/logs/<运行编号>.log     该次运行的全部输出
// 已有产物且代码摘要值相同的运行会跳过（中断后重跑同一条命令即可接着跑）；--force 全部重跑。
// 代码摘要值覆盖 sim-core、policies、demand、experiments 的脚本和场景、城市配置。工作区没有提交时靠它确认各次运行用的是同一份代码。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RESULTS_DIR, runIdOf } from './lib/scenario.ts';

interface Group {
  scenario: string;
  policies: string[];
  /** 种子列表，或 "1..10" */
  seeds: number[] | string;
  sets?: string[][];
  popts?: Record<string, unknown>[];
  value?: string;
}
interface SweepFile { note?: string; groups: Group[] }
interface Run {
  id: string; scenario: string; policy: string; popts: Record<string, unknown>; sets: string[]; seed: number; value?: string;
  status: 'pending' | 'ok' | 'skipped' | 'failed'; exit?: number; wall_s?: number; problems?: string[];
}

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const args = process.argv.slice(2);
const opt = (k: string, d?: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const name = args[0];
if (!name || name.startsWith('--')) throw new Error('用法：npm run exp:sweep -- <清单名> [--jobs 6] [--only 正则] [--dry] [--force]');
const jobs = Number(opt('jobs', '6'));
const only = opt('only') ? new RegExp(opt('only')!) : null;
const dry = args.includes('--dry'), force = args.includes('--force');

const specFile = path.join(here, 'sweeps', `${name}.json`);
if (!fs.existsSync(specFile)) throw new Error(`找不到清单文件 ${specFile}`);
const spec = JSON.parse(fs.readFileSync(specFile, 'utf8')) as SweepFile;

function seedsOf(s: number[] | string): number[] {
  if (Array.isArray(s)) return s;
  const m = /^(\d+)\.\.(\d+)$/.exec(s);
  if (!m) throw new Error(`种子应写成列表或 "起..止"：${s}`);
  const out: number[] = [];
  for (let i = Number(m[1]); i <= Number(m[2]); i++) out.push(i);
  return out;
}

const runs: Run[] = [];
/** 清单里有、但被 --only 筛掉的运行。它们在 manifest.json 里的记录原样保留 */
const others: string[] = [];
const seen = new Set<string>();
for (const g of spec.groups) {
  for (const sets of g.sets ?? [[]]) for (const popts of g.popts ?? [{}]) for (const policy of g.policies) for (const seed of seedsOf(g.seeds)) {
    // 上界不带策略参数
    const po = policy === 'UB' ? {} : popts;
    const id = runIdOf(g.scenario, policy, po, seed, sets);
    if (seen.has(id)) continue;
    seen.add(id);
    if (only && !only.test(id)) { others.push(id); continue; }
    runs.push({ id, scenario: g.scenario, policy, popts: po, sets, seed, value: policy === 'R6-TD' ? g.value?.replace('{scenario}', g.scenario) : undefined, status: 'pending' });
  }
}

/** 所有会影响结果的文件的摘要值 */
function codeHash(): string {
  const h = crypto.createHash('sha1');
  const files: string[] = [];
  const walk = (p: string) => {
    const st = fs.statSync(p);
    if (st.isDirectory()) { for (const f of fs.readdirSync(p).sort()) if (!f.startsWith('.')) walk(path.join(p, f)); } else files.push(p);
  };
  for (const d of ['sim-core', 'policies', 'demand', 'shared', 'experiments/lib', 'experiments/scenarios', 'experiments/run.ts', 'experiments/run-delivery.ts', 'experiments/ub.ts', 'config/cities']) walk(path.join(ROOT, d));
  for (const f of files) { h.update(path.relative(ROOT, f)); h.update(fs.readFileSync(f)); }
  return h.digest('hex').slice(0, 16);
}
const hash = codeHash();
const outDir = path.join(RESULTS_DIR, name);
const dirOf = (r: Run) => path.join(outDir, r.id);

// 粗略的单次耗时（秒），只用来排先后（长的先跑）和给出预计总量
const costOf = (r: Run) => (r.policy.startsWith('R6') ? 900 : r.policy === 'R5' ? 600 : r.policy === 'UB' ? 250 : /^D\d/.test(r.policy) ? 110 : 60);

/** 已有产物且代码摘要值相同的不用重跑 */
function done(r: Run): boolean {
  const side = path.join(dirOf(r), 'sweep.json');
  if (!fs.existsSync(side) || !fs.existsSync(path.join(dirOf(r), 'metrics.json'))) return false;
  return (JSON.parse(fs.readFileSync(side, 'utf8')) as { code_hash: string }).code_hash === hash;
}
/** 读产物，返回发现的问题（空表示正常） */
function verify(r: Run, startedMs: number): string[] {
  const f = path.join(dirOf(r), 'metrics.json');
  if (!fs.existsSync(f)) return ['没有 metrics.json'];
  if (fs.statSync(f).mtimeMs < startedMs) return ['metrics.json 比本次运行的开始时间早'];
  const m = JSON.parse(fs.readFileSync(f, 'utf8')) as Record<string, unknown>;
  const bad: string[] = [];
  if (r.policy === 'UB') { if (m.optimal !== true) bad.push('线性规划没有解到最优'); return bad; }
  if (Array.isArray(m.checks_failed) && m.checks_failed.length) bad.push(`守恒检查未通过 ${m.checks_failed.length} 项`);
  if (m.strandings) bad.push(`抛锚 ${m.strandings} 次`);
  if (m.rejected_actions) bad.push(`被拒动作 ${m.rejected_actions} 次`);
  return bad;
}

const todo = force ? runs : runs.filter((r) => !done(r));
for (const r of runs) if (!todo.includes(r)) r.status = 'skipped';
todo.sort((a, b) => costOf(b) - costOf(a));
const cpuS = todo.reduce((a, r) => a + costOf(r), 0);
console.log(`[sweep] ${name}：共 ${runs.length} 次运行，已有 ${runs.length - todo.length} 次，待跑 ${todo.length} 次；代码摘要 ${hash}；并行 ${jobs}；粗估 ${(cpuS / 3600).toFixed(1)} 核时、约 ${(cpuS / jobs / 60).toFixed(0)} 分钟`);
if (dry) { for (const r of todo) console.log(`  ${r.id}`); process.exit(0); }

fs.mkdirSync(path.join(outDir, 'logs'), { recursive: true });
const started = new Date().toISOString();
// 用 --only 只跑一部分时，其余运行沿用上一次 manifest.json 里的记录，不会被这次覆盖掉
const mfFile = path.join(outDir, 'manifest.json');
const prev = new Map<string, unknown>();
if (others.length && fs.existsSync(mfFile)) for (const r of (JSON.parse(fs.readFileSync(mfFile, 'utf8')) as { runs: { id: string }[] }).runs) prev.set(r.id, r);
const kept = others.map((id) => prev.get(id)).filter(Boolean);
const writeManifest = (finished?: string) => fs.writeFileSync(mfFile, JSON.stringify({
  sweep: name, note: spec.note, code_hash: hash, jobs, started, finished,
  runs: [...runs.map(({ value, ...r }) => ({ ...r, value })), ...kept],
}, null, 1));

function launch(r: Run): Promise<void> {
  return new Promise((resolve) => {
    const script = r.policy === 'UB' ? 'experiments/ub.ts' : 'experiments/run.ts';
    const a = ['--import', 'tsx', script, '--scenario', r.scenario, '--seed', String(r.seed), '--out', path.join(name, r.id)];
    if (r.policy !== 'UB') a.push('--policy', r.policy);
    for (const s of r.sets) a.push('--set', s);
    for (const [k, v] of Object.entries(r.popts)) a.push('--popt', `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`);
    if (r.value) a.push('--value', r.value);
    const t0 = Date.now();
    const log = fs.openSync(path.join(outDir, 'logs', `${r.id}.log`), 'w');
    const child = spawn(process.execPath, a, { cwd: ROOT, stdio: ['ignore', log, log] });
    child.on('close', (code) => {
      fs.closeSync(log);
      r.exit = code ?? -1;
      r.wall_s = Math.round((Date.now() - t0) / 1000);
      const bad = verify(r, t0);
      // 上界脚本和运行脚本在守恒检查不过时退出码为 1，但产物照写；这里以产物为准
      if (r.exit !== 0 && !bad.length) bad.push(`退出码 ${r.exit}`);
      r.problems = bad.length ? bad : undefined;
      r.status = bad.length ? 'failed' : 'ok';
      if (r.status === 'ok') fs.writeFileSync(path.join(dirOf(r), 'sweep.json'), JSON.stringify({ sweep: name, code_hash: hash, wall_s: r.wall_s, finished: new Date().toISOString() }, null, 1));
      resolve();
    });
  });
}

let next = 0, finished = 0;
async function worker(): Promise<void> {
  while (next < todo.length) {
    const r = todo[next++];
    await launch(r);
    finished++;
    console.log(`[sweep] ${finished}/${todo.length} ${r.id}：${r.status === 'ok' ? '完成' : '失败（' + r.problems!.join('；') + '）'}，${r.wall_s} 秒`);
    writeManifest();
  }
}
writeManifest();
await Promise.all(Array.from({ length: Math.min(jobs, todo.length) }, worker));
writeManifest(new Date().toISOString());

const failed = runs.filter((r) => r.status === 'failed');
const missing = runs.filter((r) => !fs.existsSync(path.join(dirOf(r), 'metrics.json')));
console.log(`[sweep] ${name} 结束：成功 ${runs.filter((r) => r.status === 'ok').length}，跳过 ${runs.filter((r) => r.status === 'skipped').length}，失败 ${failed.length}；清单里 ${runs.length} 次运行中有 ${runs.length - missing.length} 个目录有 metrics.json`);
for (const r of failed) console.log(`  失败 ${r.id}：${r.problems!.join('；')}（日志 ${path.join('experiments/results', name, 'logs', r.id + '.log')}）`);
if (failed.length || missing.length) process.exitCode = 1;
