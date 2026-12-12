// 验收项 A3 的检查：h1、h1td 两份清单里，每次运行的电量折算后利润与同场景、同种子参考上界之比，写成 h1/ub-check.json。
// 报告第 7 节"与参考上界的关系"小节里的数字从这个文件取。只读产物，不跑仿真。
// 用法：npx tsx experiments/report/ub-check.ts
import fs from 'node:fs';
import path from 'node:path';
import { RESULTS_DIR } from '../lib/scenario.ts';

const SWEEPS = ['h1', 'h1td'];
const out: Record<string, unknown> = { note: '每次运行的 profit_adj 除以同场景同种子上界运行的 profit_adj_ub；上界运行在 h1 里', sweeps: SWEEPS };
for (const scenario of ['base', 'tight']) {
  const ub = new Map<string, number>();
  for (const d of fs.readdirSync(path.join(RESULTS_DIR, 'h1'))) {
    const m = new RegExp(`^${scenario}-UB-s(\\d+)$`).exec(d);
    if (m) ub.set(m[1], JSON.parse(fs.readFileSync(path.join(RESULTS_DIR, 'h1', d, 'metrics.json'), 'utf8')).profit_adj_ub);
  }
  let n = 0, exceed = 0, max = -Infinity, maxRun = '', strandings = 0, rejected = 0;
  for (const sw of SWEEPS) {
    for (const d of fs.readdirSync(path.join(RESULTS_DIR, sw))) {
      const m = new RegExp(`^${scenario}-(.+)-s(\\d+)$`).exec(d);
      const f = path.join(RESULTS_DIR, sw, d, 'metrics.json');
      if (!m || m[1] === 'UB' || !fs.existsSync(f)) continue;
      const bound = ub.get(m[2]);
      if (bound === undefined) throw new Error(`${sw}/${d} 没有同种子的上界运行`);
      const met = JSON.parse(fs.readFileSync(f, 'utf8'));
      const r = met.profit_adj / bound;
      n++; if (r > 1) exceed++;
      if (r > max) { max = r; maxRun = `${sw}/${d}`; }
      strandings += met.strandings; rejected += met.rejected_actions;
    }
  }
  out[scenario] = { n, ub_runs: ub.size, exceed, max_ratio: max, max_run: maxRun, strandings, rejected_actions: rejected };
}
const file = path.join(RESULTS_DIR, 'h1', 'ub-check.json');
fs.writeFileSync(file, JSON.stringify(out, null, 1) + '\n');
console.log(`[ub-check] 写出 ${file}`);
console.log(JSON.stringify(out, null, 1));
