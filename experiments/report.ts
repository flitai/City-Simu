// 生成实验报告：单文件 HTML 加各表的 CSV。
// 用法：npm run exp:report [-- --out 目录] [--tex 目录]     默认写到 experiments/results/report/
// 给了 --tex 时另外为 LaTeX 报告生成材料：<目录>/gen/tab-<小节>-<表>.tex（只有 tabular 环境，表题写在正文里），
// 并把 <目录>/report.tpl.tex 里的占位符（写成 <<清单:格子:指标|格式>>，因为 LaTeX 自己要用花括号）填好，写成 <目录>/report.tex。
//
// 数据全部来自批量实验的产物（experiments/results/<清单名>/），经 report/report-data.ts 读取；
// 正文里的数字写成占位符（见 report/notes.ts），生成时从同一批数据里取，取不到就报错，不会留下手抄的数字。
// 还没有跑的批量实验对应的小节自动略去，所以可以边跑边生成。
import fs from 'node:fs';
import path from 'node:path';
import { RESULTS_DIR } from './lib/scenario.ts';
import { loadSweep, bySeed, meanSeries, type SweepData, type RunRec } from './report/report-data.ts';
import { summarize, paired, significant, type Summary } from './report/stats.ts';
import { dotWhisker, lineChart, legend, type LineSeries } from './report/svg.ts';
import { NOTES, SECTIONS, type SectionSpec, type Col } from './report/notes.ts';

const args = process.argv.slice(2);
const opt = (k: string, d?: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const outDir = path.resolve(opt('out', path.join(RESULTS_DIR, 'report'))!);
fs.mkdirSync(path.join(outDir, 'csv'), { recursive: true });
const texDir = opt('tex') ? path.resolve(opt('tex')!) : null;
if (texDir) fs.mkdirSync(path.join(texDir, 'gen'), { recursive: true });

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const sweeps = new Map<string, SweepData | null>();
const one = (name: string) => { if (!sweeps.has(name)) sweeps.set(name, loadSweep(name)); return sweeps.get(name)!; };
/**
 * 取一个批量实验的数据。名字写成 "h2+h1" 时把几个清单并在一起用（敏感性实验的标称那一档在主对比的清单里）：
 * 第一个清单必须有产物；同一格子同一种子在几个清单里都有时取靠前的。
 */
const merged = new Map<string, SweepData | null>();
function sweep(name: string): SweepData | null {
  if (!name.includes('+')) return one(name);
  if (!merged.has(name)) {
    const parts = name.split('+').map(one);
    const first = parts[0];
    if (!first) merged.set(name, null);
    else {
      const seen = new Set<string>();
      const runs: RunRec[] = [];
      // 后面的清单只取第一份清单里有的种子：敏感性清单是 5 个种子，主对比是 10 个，
      // 同一张表、同一条曲线上的各档要用同一批天（同种子同订单），否则各档之间差的是"天"而不是自变量
      const seeds = new Set(first.runs.map((r) => r.seed));
      for (const d of parts) for (const r of d?.runs ?? []) {
        if (d !== first && !seeds.has(r.seed)) continue;
        const k = `${r.cell}|${r.seed}`;
        if (!seen.has(k)) { seen.add(k); runs.push({ ...r, m: { ...r.m } }); }
      }
      // 利润占上界的比例：上界可能在另一个清单里，并起来之后重算
      const ub = new Map(runs.filter((r) => r.policy === 'UB').map((r) => [`${r.world}|${r.seed}`, r.m.profit_adj]));
      for (const r of runs) { const u = ub.get(`${r.world}|${r.seed}`); if (u !== undefined && 'profit_adj' in r.m) r.m.ub_ratio = r.m.profit_adj / u; }
      merged.set(name, { ...first, name, runs });
    }
  }
  return merged.get(name)!;
}

// ---------- 数字的格式 ----------
const scaled = (c: Col, v: number) => v * (c.scale ?? 1);
const num = (v: number, d: number) => (Number.isFinite(v) ? v.toFixed(d) : '—');
function cellHtml(c: Col, s: Summary): string {
  if (!s.n) return '<td class="num">—</td>';
  const h = Number.isFinite(s.half) ? `<small>±${num(scaled(c, s.half), c.digits)}</small>` : '';
  return `<td class="num">${num(scaled(c, s.mean), c.digits)}${h}</td>`;
}
function diffHtml(c: Col, s: Summary): string {
  if (!s.n) return '<td class="num">—</td>';
  const v = scaled(c, s.mean);
  const body = `${v > 0 ? '+' : ''}${num(v, c.digits)}${Number.isFinite(s.half) ? `<small>±${num(scaled(c, s.half), c.digits)}</small>` : ''}`;
  return `<td class="num${significant(s) ? ' sig' : ''}">${body}</td>`;
}

// ---------- LaTeX 表 ----------
const texEsc = (t: string) => t.replace(/([%&_#])/g, '\\$1').replace(/−/g, '$-$').replace(/·/g, '$\\cdot$');
const texFiles: string[] = [];
/** 写一个 tabular。cells 里的内容已经是 LaTeX */
function writeTex(id: string, corner: string, cols: Col[], rows: { label: string; cells: string[] }[]): void {
  if (!texDir) return;
  const head = cols.map((c) => `\\shortstack{${texEsc(c.texLabel ?? c.label)}${c.unit ? `\\\\{\\scriptsize ${texEsc(c.unit)}}` : ''}}`).join(' & ');
  const body = rows.map((r) => `${texEsc(r.label)} & ${r.cells.join(' & ')} \\\\`).join('\n');
  fs.writeFileSync(path.join(texDir, 'gen', `tab-${id}.tex`), `% 由 experiments/report.ts 生成，不要手改\n\\begin{tabular}{l${'r'.repeat(cols.length)}}\n\\toprule\n${texEsc(corner)} & ${head} \\\\\n\\midrule\n${body}\n\\bottomrule\n\\end{tabular}\n`);
  texFiles.push(`tab-${id}.tex`);
}
const texCell = (c: Col, s2: Summary) => (!s2.n ? '---' : `${num(scaled(c, s2.mean), c.digits)}${Number.isFinite(s2.half) ? `{\\scriptsize\\,$\\pm$\\,${num(scaled(c, s2.half), c.digits)}}` : ''}`);
function texDiff(c: Col, s2: Summary): string {
  if (!s2.n) return '---';
  const v = scaled(c, s2.mean);
  const main = `${v > 0 ? '+' : v < 0 ? '$-$' : ''}${num(Math.abs(v), c.digits)}`;
  return `${significant(s2) ? `\\textbf{${main}}` : main}${Number.isFinite(s2.half) ? `{\\scriptsize\\,$\\pm$\\,${num(scaled(c, s2.half), c.digits)}}` : ''}`;
}
const pick = (cols: Col[], keys?: string[]) => (keys ? keys.map((k) => { const c = cols.find((x) => x.key === k); if (!c) throw new Error(`tex 列 ${k} 不在这张表里`); return c; }) : cols);

// ---------- 占位符 ----------
// {清单:格子:指标|格式}            一个格子的均值
// {清单:格子甲 vs 格子乙:指标|格式}  同种子配对差（甲 − 乙）的均值
// 格式：数字 = 小数位数；pct1 = 乘 100 后一位小数；后面加 ci 表示带上"±区间半宽"；加 + 表示正数带正号；加 half 表示只要区间半宽
const used: string[] = [];
// 批量实验以外的产物（全日规划的结构分析、价值表的训练记录等）也能取数：
//   json:<相对 experiments/results 的路径>:<键.子键>|格式      例如 json:base-dayplan-s1/summary.json:corr_charge_soc_dist|2
//   csv:<路径>:<行号或 last>:<列名>|格式                      行号从 0 起，不含表头
// 这两种的格式只有：小数位数，前面可加 pct（乘 100）或 wan（除以一万）
function artifactFact(token: string): string | null {
  const m = /^(json|csv):([^:|]+):([^|]+)\|(pct|wan)?(\d)$/.exec(token);
  if (!m) return null;
  const [, kind, rel, sel, pct, digits] = m;
  const f = path.join(RESULTS_DIR, rel);
  if (!fs.existsSync(f)) throw new Error(`占位符 {${token}}：没有文件 ${rel}`);
  let v: unknown;
  if (kind === 'json') v = sel.split('.').reduce((o: unknown, k) => (o as Record<string, unknown> | undefined)?.[k], JSON.parse(fs.readFileSync(f, 'utf8')) as unknown);
  else {
    const [row, col] = sel.split(':');
    const lines = fs.readFileSync(f, 'utf8').trim().split('\n');
    const i = lines[0].split(',').indexOf(col);
    const r = row === 'last' ? lines.length - 1 : Number(row) + 1;
    v = i < 0 || !lines[r] ? NaN : Number(lines[r].split(',')[i]);
  }
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`占位符 {${token}}：取不到数`);
  used.push(token);
  return (v * (pct === 'pct' ? 100 : pct === 'wan' ? 1e-4 : 1)).toFixed(Number(digits));
}
function fact(token: string): string {
  const art = artifactFact(token);
  if (art !== null) return art;
  const m = /^([\w+-]+):(.+):([\w]+)\|(pct)?(\d)(\+)?(ci|half)?$/.exec(token);
  if (!m) throw new Error(`占位符写法不对：{${token}}`);
  const [, sw, cells, metric, pct, digits, plus, ci] = m;
  const data = sweep(sw);
  if (!data) throw new Error(`占位符 {${token}}：批量实验 ${sw} 还没有产物`);
  const [a, b] = cells.split(' vs ');
  const s = b ? paired(bySeed(data.runs, b, metric), bySeed(data.runs, a, metric)) : summarize([...bySeed(data.runs, a, metric).values()]);
  if (!s.n) throw new Error(`占位符 {${token}}：没有数据（格子或指标名不对，或者还没有跑完）`);
  const k = pct ? 100 : 1, d = Number(digits);
  used.push(token);
  if (ci === 'half') { if (!Number.isFinite(s.half)) throw new Error(`占位符 {${token}}：只有一个种子，没有区间`); return (s.half * k).toFixed(d); }
  return `${plus && s.mean > 0 ? '+' : ''}${(s.mean * k).toFixed(d)}${ci ? (Number.isFinite(s.half) ? ` ± ${(s.half * k).toFixed(d)}` : '') : ''}`;
}
const fill = (text: string) => text.replace(/\{([^{}]+)\}/g, (_, t: string) => fact(t));
/** LaTeX 模板里的占位符写成 <<...>>。正数的正号、负号换成数学模式的写法 */
// 取不到数据的占位符不让整份报告生成失败：正文里留一个红色的"待补"，生成结束时报出个数。定稿时这个数必须是 0
const texMissing: string[] = [];
const fillTex = (text: string) => text.replace(/<<([^<>]+)>>/g, (_, t: string) => {
  try { return fact(t).replace(/^-/, '$-$').replace(/ ± /, '\\,$\\pm$\\,'); }
  catch (e) { texMissing.push(t); return '\\textcolor{red}{待补}'; }
});

// ---------- 小节的各种块 ----------
const csvFiles: string[] = [];
function writeCsv(name: string, head: string[], rows: (string | number)[][]): string {
  const f = `csv/${name}.csv`;
  // 字段里有逗号、引号或换行时按 CSV 的规则加引号（场景改写有多项时格子名里带逗号）
  const q = (v: string | number) => { const t = String(v); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  fs.writeFileSync(path.join(outDir, f), [head, ...rows].map((r) => r.map(q).join(',')).join('\n') + '\n');
  csvFiles.push(f);
  return f;
}
const seedNote = (data: SweepData, cells: string[]) => {
  const ns = cells.map((c) => bySeed(data.runs, c, 'run_s').size);
  const lo = Math.min(...ns), hi = Math.max(...ns);
  return lo === hi ? `每格 ${lo} 个种子` : `每格 ${lo} 到 ${hi} 个种子（没跑完或失败的见文末清单）`;
};

/** 汇总表：行是格子，列是指标，格里是"均值 ± 95% 区间半宽" */
function summaryTable(id: string, data: SweepData, rows: { label: string; cell: string }[], cols: Col[], caption: string, tex?: string[]): string {
  const present = rows.filter((r) => data.runs.some((x) => x.cell === r.cell));
  if (!present.length) return '';
  const tc = pick(cols, tex);
  writeTex(id, '', tc, present.map((r) => ({ label: r.label, cells: tc.map((c) => texCell(c, summarize([...bySeed(data.runs, r.cell, c.key).values()]))) })));
  const csv = writeCsv(id, ['格子', '标签', ...cols.flatMap((c) => [c.key + '_mean', c.key + '_ci_half', c.key + '_n'])],
    present.map((r) => [r.cell, r.label, ...cols.flatMap((c) => { const s = summarize([...bySeed(data.runs, r.cell, c.key).values()]); return [s.mean, s.half, s.n]; })]));
  let h = `<figure><figcaption>${esc(caption)}（${seedNote(data, present.map((r) => r.cell))}；格内是均值，小字是 95% 置信区间的半宽。<a href="${csv}">CSV</a>）</figcaption><div class="scroll"><table><thead><tr><th></th>${cols.map((c) => `<th>${esc(c.label)}${c.unit ? `<br><small>${esc(c.unit)}</small>` : ''}</th>`).join('')}</tr></thead><tbody>`;
  for (const r of present) h += `<tr><th>${esc(r.label)}</th>${cols.map((c) => cellHtml(c, summarize([...bySeed(data.runs, r.cell, c.key).values()]))).join('')}</tr>`;
  return h + '</tbody></table></div></figure>';
}

/** 配对差表：每行是"甲 − 乙"，同种子相减后统计。区间不含 0 的加粗 */
function pairedTable(id: string, data: SweepData, pairs: { a: string; b: string; label: string }[], cols: Col[], caption: string, tex?: string[]): string {
  const present = pairs.filter((p) => data.runs.some((x) => x.cell === p.a) && data.runs.some((x) => x.cell === p.b));
  if (!present.length) return '';
  const stat = (p: { a: string; b: string }, c: Col) => paired(bySeed(data.runs, p.b, c.key), bySeed(data.runs, p.a, c.key));
  const tc = pick(cols, tex);
  writeTex(id, '甲 − 乙', tc, present.map((p) => ({ label: p.label, cells: tc.map((c) => texDiff(c, stat(p, c))) })));
  const csv = writeCsv(id, ['甲', '乙', ...cols.flatMap((c) => [c.key + '_diff_mean', c.key + '_ci_half', c.key + '_n'])],
    present.map((p) => [p.a, p.b, ...cols.flatMap((c) => { const s = stat(p, c); return [s.mean, s.half, s.n]; })]));
  let h = `<figure><figcaption>${esc(caption)}（同一种子下两个策略面对同一组订单，先相减再统计；小字是 95% 区间的半宽，<b>加粗</b>表示区间不含 0。<a href="${csv}">CSV</a>）</figcaption><div class="scroll"><table><thead><tr><th>甲 − 乙</th>${cols.map((c) => `<th>${esc(c.label)}${c.unit ? `<br><small>${esc(c.unit)}</small>` : ''}</th>`).join('')}</tr></thead><tbody>`;
  for (const p of present) h += `<tr><th>${esc(p.label)}</th>${cols.map((c) => diffHtml(c, stat(p, c))).join('')}</tr>`;
  return h + '</tbody></table></div></figure>';
}

/** 点加区间图：一个指标，各格子一行 */
function dotFigure(data: SweepData, rows: { label: string; cell: string }[], c: Col, caption: string, ref?: { cell: string; metric: string; label: string }): string {
  const rs = rows.map((r) => ({ r, s: summarize([...bySeed(data.runs, r.cell, c.key).values()]) })).filter((x) => x.s.n);
  if (!rs.length) return '';
  let refLine: { x: number; label: string } | undefined;
  if (ref) { const s = summarize([...bySeed(data.runs, ref.cell, ref.metric).values()]); if (s.n) refLine = { x: scaled(c, s.mean), label: ref.label }; }
  const svg = dotWhisker({
    rows: rs.map(({ r, s }) => ({ label: r.label, mean: scaled(c, s.mean), lo: scaled(c, s.mean - s.half), hi: scaled(c, s.mean + s.half), n: s.n })),
    xLabel: c.label + (c.unit ? `（${c.unit}）` : ''), digits: c.digits, ref: refLine,
  });
  return `<figure><figcaption>${esc(caption)}（点是各种子的均值，横线是 95% 置信区间；数值见上表）</figcaption>${svg}</figure>`;
}

/** 日内曲线：几个格子的同一列，各种子平均后按小时汇总 */
function dayCurves(id: string, data: SweepData, lines: { label: string; cell: string }[], col: string, yLabel: string, digits: number, caption: string, mode: 'mean' | 'sum' | 'ratio' = 'mean', denom?: string, scale = 1): string {
  const series: LineSeries[] = [];
  for (const ln of lines) {
    const y = meanSeries(data.runs, ln.cell, col);
    if (!y.length) continue;
    const d = denom ? meanSeries(data.runs, ln.cell, denom) : [];
    const hourly: number[] = [];
    for (let h = 0; h < 24; h++) {
      const seg = y.slice(h * 4, h * 4 + 4);
      if (mode === 'ratio') { const dn = d.slice(h * 4, h * 4 + 4).reduce((a, b) => a + b, 0); hourly.push(dn > 0 ? (scale * seg.reduce((a, b) => a + b, 0)) / dn : NaN); }
      else hourly.push(scale * (mode === 'sum' ? seg.reduce((a, b) => a + b, 0) : seg.reduce((a, b) => a + b, 0) / seg.length));
    }
    series.push({ name: ln.label, y: hourly });
  }
  if (!series.length) return '';
  const svg = lineChart({ series, xs: Array.from({ length: 24 }, (_, i) => i), xLabel: '钟点', yLabel, digits, xTickFmt: (v) => `${v} 点`, xTicks: [0, 3, 6, 9, 12, 15, 18, 21], yMin: 0 });
  const csv = writeCsv(`${id}-curve-${col}`, ['钟点', ...series.map((s) => s.name)], Array.from({ length: 24 }, (_, h) => [h, ...series.map((s) => s.y[h])]));
  return `<figure><figcaption>${esc(caption)}（各种子平均。<a href="${csv}">CSV</a>）</figcaption>${legend(series.map((s) => s.name))}${svg}</figure>`;
}

/** 敏感性：横轴是若干档场景，线是策略，带 95% 区间 */
function levelFigure(data: SweepData, levels: { label: string; world: string; suffix?: string }[], policies: { label: string; policy: string }[], c: Col, xLabel: string, caption: string): string {
  const series: LineSeries[] = policies.map((p) => {
    const ss = levels.map((lv) => summarize([...bySeed(data.runs, `${lv.world}/${p.policy}${lv.suffix ?? ''}`, c.key).values()]));
    return { name: p.label, y: ss.map((s) => scaled(c, s.mean)), lo: ss.map((s) => scaled(c, s.mean - s.half)), hi: ss.map((s) => scaled(c, s.mean + s.half)) };
  }).filter((s) => s.y.some(Number.isFinite));
  if (!series.length) return '';
  const charts: string[] = [];
  // 一张图最多四条线，多的分成几张
  for (let i = 0; i < series.length; i += 4) {
    const part = series.slice(i, i + 4);
    charts.push(legend(part.map((s) => s.name)) + lineChart({ series: part, cats: levels.map((l) => l.label), xLabel, yLabel: c.label + (c.unit ? `（${c.unit}）` : ''), digits: c.digits }));
  }
  return `<figure><figcaption>${esc(caption)}（点是均值，竖线是 95% 置信区间；数值见上表）</figcaption>${charts.join('')}</figure>`;
}

// ---------- 按小节的配置生成 ----------
function renderSection(sp: SectionSpec): string | null {
  const data = sp.sweep ? sweep(sp.sweep) : null;
  if (sp.sweep && (!data || !data.runs.length)) return null;
  let body = '';
  for (const b of sp.blocks) {
    if (b.kind === 'text') { body += b.paras.map((p) => `<p>${fill(p)}</p>`).join(''); continue; }
    if (b.kind === 'html') { body += b.render({ tex: (name, content) => { if (texDir) { fs.writeFileSync(path.join(texDir, 'gen', `tab-${name}.tex`), '% 由 experiments/report.ts 生成，不要手改\n' + content); texFiles.push(`tab-${name}.tex`); } } }); continue; }
    const d = b.sweep ? sweep(b.sweep) : data;
    if (!d) continue;
    if (b.kind === 'table') body += summaryTable(`${sp.id}-${b.id}`, d, b.rows, b.cols, b.caption, b.tex);
    else if (b.kind === 'paired') body += pairedTable(`${sp.id}-${b.id}`, d, b.pairs, b.cols, b.caption, b.tex);
    else if (b.kind === 'dots') body += dotFigure(d, b.rows, b.col, b.caption, b.ref);
    else if (b.kind === 'curves') body += dayCurves(sp.id, d, b.lines, b.col, b.yLabel, b.digits, b.caption, b.mode, b.denom, b.scale);
    else if (b.kind === 'levels') {
      const rows = b.levels.flatMap((lv) => b.policies.map((p) => ({ label: `${lv.label} · ${p.label}`, cell: `${lv.world}/${p.policy}${lv.suffix ?? ''}` })));
      body += summaryTable(`${sp.id}-${b.id}`, d, rows, b.cols, b.caption, b.tex);
      for (const c of b.plot) body += levelFigure(d, b.levels, b.policies, c, b.xLabel, `${b.caption}：${c.label}`);
    }
  }
  const notes = (NOTES[sp.id] ?? []).map((p) => `<p>${fill(p)}</p>`).join('');
  return `<section id="${sp.id}"><h2>${esc(sp.title)}</h2>${sp.lead ? `<p class="lead">${fill(sp.lead)}</p>` : ''}${notes ? `<div class="notes">${notes}</div>` : ''}${body}</section>`;
}

const parts: { sp: SectionSpec; html: string }[] = [];
const skipped: string[] = [];
for (const sp of SECTIONS) {
  const h = renderSection(sp);
  if (h) parts.push({ sp, html: h }); else skipped.push(sp.title);
}

// ---------- 运行清单 ----------
const allRuns: RunRec[] = [];
let inventory = '<section id="inventory"><h2>运行清单与数据来源</h2><p>下表是本报告用到的批量实验。每次运行的目录在 <code>experiments/results/&lt;清单名&gt;/&lt;运行编号&gt;/</code>，里面有 <code>meta.json</code>（完整的场景参数、策略参数、种子）、<code>metrics.json</code>、<code>timeseries.csv</code>、<code>timing.json</code>。"代码摘要"是仿真内核、策略、需求模型、场景和城市配置全部文件的摘要值，同一个值表示用的是同一份代码和数据。</p><div class="scroll"><table><thead><tr><th>清单</th><th>内容</th><th>运行数</th><th>可用</th><th>代码摘要</th><th>开始</th><th>结束</th></tr></thead><tbody>';
const problems: string[] = [];
for (const [name, d] of sweeps) {
  if (!d) continue;
  allRuns.push(...d.runs);
  inventory += `<tr><th>${esc(name)}</th><td>${esc(d.note ?? '')}</td><td class="num">${d.total}</td><td class="num">${d.runs.length}</td><td><code>${d.code_hash}</code></td><td>${d.started.slice(0, 16).replace('T', ' ')}</td><td>${d.finished ? d.finished.slice(0, 16).replace('T', ' ') : '未结束'}</td></tr>`;
  for (const m of d.missing) problems.push(`${name}/${m.id}：${m.why}`);
}
inventory += '</tbody></table></div><p class="small">时间是协调世界时。</p>';
if (texDir) {
  // LaTeX 报告的实验清单表：清单名、内容、运行数、可用数
  const rowsTex = [...sweeps].filter(([, d]) => d).map(([name, d]) => `\\texttt{${name}} & ${texEsc(d!.note ?? '')} & ${d!.total} & ${d!.runs.length} \\\\`);
  fs.writeFileSync(path.join(texDir, 'gen', 'tab-inventory.tex'), `% 由 experiments/report.ts 生成，不要手改\n\\begin{tabular}{lL{10.2cm}rr}\n\\toprule\n清单 & 内容 & 运行数 & 可用 \\\\\n\\midrule\n${rowsTex.join('\n')}\n\\bottomrule\n\\end{tabular}\n`);
  texFiles.push('tab-inventory.tex');
  fs.writeFileSync(path.join(texDir, 'gen', 'facts.tex'), `% 由 experiments/report.ts 生成，不要手改\n\\newcommand{\\codehash}{${[...new Set([...sweeps.values()].filter((d) => d).map((d) => d!.code_hash))].join('、')}}\n\\newcommand{\\totalruns}{${[...sweeps.values()].reduce((a, d) => a + (d ? d.runs.length : 0), 0)}}\n\\newcommand{\\reportstamp}{${((d) => `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`)(new Date())}}\n`);
}
if (problems.length) inventory += `<p>以下 ${problems.length} 次运行没有可用的产物，统计里不含它们：</p><ul class="small">${problems.slice(0, 60).map((p) => `<li>${esc(p)}</li>`).join('')}${problems.length > 60 ? `<li>……共 ${problems.length} 条，全部见各清单的 manifest.json</li>` : ''}</ul>`;
const hashes = new Set([...sweeps.values()].filter((d): d is SweepData => !!d).map((d) => d.code_hash));
if (hashes.size > 1) inventory += `<p><b>注意：</b>各批量实验的代码摘要不一致（${[...hashes].join('、')}），说明中途改过代码或数据。跨清单比较数字之前要先确认改动不影响结果。</p>`;
// 全部运行的指标，一行一次运行
const keys = [...new Set(allRuns.flatMap((r) => Object.keys(r.m)))].sort();
const runsCsv = writeCsv('runs', ['sweep', 'run_id', 'scenario', 'sets', 'policy', 'popts', 'seed', ...keys],
  allRuns.map((r) => [r.sweep, r.id, r.scenario, r.sets.join(','), r.policy, JSON.stringify(r.popts), r.seed, ...keys.map((k) => (Number.isFinite(r.m[k]) ? r.m[k] : ''))]));
inventory += `<p>全部运行的逐次指标：<a href="${runsCsv}">${runsCsv}</a>（${allRuns.length} 行）。各表的 CSV 在 <code>csv/</code> 下，共 ${csvFiles.length} 个文件。</p></section>`;

// ---------- 页面 ----------
const CSS = `
:root{color-scheme:light;--page:#f9f9f9;--surface:#fff;--ink:#191919;--ink2:#666;--grid:#e7e7e7;--axis:#c2c2c2;--border:rgba(11,11,11,.10);
--s1:#257de0;--s2:#f47230;--s3:#00b894;--s4:#f2a600;--note:#f3f6fb}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--page:#0b0b0b;--surface:#191919;--ink:#efefef;--ink2:#9c9c9c;--grid:#303030;--axis:#474747;--border:rgba(255,255,255,.10);
--s1:#338ced;--s2:#e76624;--s3:#00a888;--s4:#d28e05;--note:#1f2530}}
*{box-sizing:border-box}
body{margin:0;background:var(--page);color:var(--ink);font:15px/1.7 system-ui,-apple-system,"PingFang SC","Microsoft YaHei","Segoe UI",sans-serif}
main{max-width:1080px;margin:0 auto;padding:28px 20px 80px}
h1{font-size:26px;line-height:1.3;margin:0 0 6px}
h2{font-size:20px;margin:0 0 10px;padding-top:6px}
section{background:var(--surface);border:1px solid var(--border);border-radius:10px;padding:20px 24px;margin:18px 0}
.sub{color:var(--ink2);margin:0 0 14px}
nav{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:14px;margin:14px 0 4px}
a{color:var(--s1)}
.lead{color:var(--ink2);margin-top:0}
.notes{background:var(--note);border-radius:8px;padding:10px 16px;margin:12px 0}
.notes p{margin:6px 0}
figure{margin:18px 0 22px}
figcaption{font-size:13.5px;color:var(--ink2);margin-bottom:8px}
.scroll{overflow-x:auto}
table{border-collapse:collapse;font-size:13.5px;width:100%}
th,td{padding:5px 8px;border-bottom:1px solid var(--grid);text-align:left;vertical-align:baseline;white-space:nowrap}
thead th{font-weight:600;border-bottom:1px solid var(--axis);vertical-align:bottom;text-align:right;line-height:1.3;white-space:normal;min-width:58px}
thead th:first-child{text-align:left}
tbody th{font-weight:500}
td.num{text-align:right;font-variant-numeric:tabular-nums}
td small,th small{color:var(--ink2);font-weight:400;margin-left:3px;font-size:11.5px}
td.sig{font-weight:700}
.small{font-size:13px;color:var(--ink2)}
code{font:12.5px ui-monospace,Menlo,monospace;background:var(--note);padding:1px 4px;border-radius:4px}
.chart{width:100%;max-width:760px;height:auto;display:block;overflow:visible}
.chart text{font:12px system-ui,-apple-system,"PingFang SC",sans-serif;fill:var(--ink2);font-variant-numeric:tabular-nums}
.chart text.lab,.chart text.val{fill:var(--ink)}
.chart .grid{stroke:var(--grid);stroke-width:1}
.chart .axis{stroke:var(--axis);stroke-width:1}
.chart .ref{stroke:var(--ink2);stroke-width:1.5;stroke-dasharray:6 4}
.chart .leader{stroke:var(--axis);stroke-width:1}
.chart .line{fill:none;stroke-width:2;stroke-linejoin:round;stroke-linecap:round}
.chart .whisk{stroke-width:2;stroke-linecap:round}
.chart .dot{stroke:var(--surface);stroke-width:2}
.chart .s1{stroke:var(--s1)}.chart .s2{stroke:var(--s2)}.chart .s3{stroke:var(--s3)}.chart .s4{stroke:var(--s4)}
.chart circle.s1{fill:var(--s1)}.chart circle.s2{fill:var(--s2)}.chart circle.s3{fill:var(--s3)}.chart circle.s4{fill:var(--s4)}
.chart circle.dot{stroke:var(--surface)}
.chart .cross{stroke:var(--axis);stroke-width:1;visibility:hidden}
.chart .hit:hover .cross,.chart .hit:focus .cross{visibility:visible}
.chart .hit{outline:none}
.chart g.hit:not(.xband):hover rect,.chart g.hit:not(.xband):focus rect{fill:var(--note)}
.legend{display:flex;flex-wrap:wrap;gap:4px 16px;font-size:13px;color:var(--ink2);margin:2px 0 4px}
.legend .key{display:inline-block;width:16px;height:0;border-top:2px solid;vertical-align:middle;margin-right:6px}
.k1{border-color:var(--s1)!important}.k2{border-color:var(--s2)!important}.k3{border-color:var(--s3)!important}.k4{border-color:var(--s4)!important}
#tip{position:fixed;pointer-events:none;background:var(--surface);border:1px solid var(--border);box-shadow:0 4px 14px rgba(0,0,0,.14);border-radius:8px;padding:8px 10px;font-size:12.5px;line-height:1.5;display:none;z-index:9;max-width:320px}
#tip .t{color:var(--ink2);margin-bottom:2px}
#tip .r{display:flex;gap:8px;align-items:center}
#tip .r b{margin-left:auto;padding-left:14px;font-variant-numeric:tabular-nums}
#tip .key{display:inline-block;width:12px;border-top:2px solid transparent}
`;
const JS = `
(function(){var tip=document.getElementById('tip');
function show(el,x,y){var lines=el.getAttribute('data-tip').split('\\n');tip.textContent='';
var t=document.createElement('div');t.className='t';t.textContent=lines[0];tip.appendChild(t);
for(var i=1;i<lines.length;i++){var p=lines[i].split('\\t');var r=document.createElement('div');r.className='r';
var k=document.createElement('i');k.className='key'+(p[2]?' k'+p[2]:'');r.appendChild(k);
var n=document.createElement('span');n.textContent=p[0];r.appendChild(n);var b=document.createElement('b');b.textContent=p[1]||'';r.appendChild(b);tip.appendChild(r);}
tip.style.display='block';var w=tip.offsetWidth,h=tip.offsetHeight;
tip.style.left=Math.min(window.innerWidth-w-8,x+14)+'px';tip.style.top=Math.max(8,Math.min(window.innerHeight-h-8,y-h-10))+'px';}
document.querySelectorAll('.hit').forEach(function(el){
el.addEventListener('pointermove',function(e){show(el,e.clientX,e.clientY);});
el.addEventListener('pointerleave',function(){tip.style.display='none';});
el.addEventListener('focus',function(){var b=el.getBoundingClientRect();show(el,b.left+b.width/2,b.top+20);});
el.addEventListener('blur',function(){tip.style.display='none';});});})();
`;
const now = new Date();
const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>网约车与外卖派单算法实验报告</title><style>${CSS}</style></head><body><main>
<h1>网约车与外卖派单算法实验报告</h1>
<p class="sub">北京路网（8.3 万节点）上的离线仿真实验。生成于 ${stamp}；数字全部读自 <code>experiments/results/</code> 下的产物文件。</p>
<nav>${parts.map((p) => `<a href="#${p.sp.id}">${esc(p.sp.title)}</a>`).join('')}<a href="#inventory">运行清单与数据来源</a></nav>
${skipped.length ? `<p class="small">以下小节对应的实验还没有产物，本次未生成：${skipped.map(esc).join('、')}。</p>` : ''}
${parts.map((p) => p.html).join('\n')}
${inventory}
</main><div id="tip" role="tooltip"></div><script>${JS}</script></body></html>
`;
fs.writeFileSync(path.join(outDir, 'index.html'), html);
if (texDir) {
  // 模板：<目录>/report.tpl.tex 和 <目录>/sections/*.tpl.tex，填好后写成同名的 .tex（去掉 .tpl）
  const tpls = [path.join(texDir, 'report.tpl.tex'), ...(fs.existsSync(path.join(texDir, 'sections')) ? fs.readdirSync(path.join(texDir, 'sections')).filter((f) => f.endsWith('.tpl.tex')).sort().map((f) => path.join(texDir, 'sections', f)) : [])].filter((f) => fs.existsSync(f));
  const before = used.length;
  for (const tpl of tpls) fs.writeFileSync(tpl.replace(/\.tpl\.tex$/, '.tex'), `% 由 experiments/report.ts 从 ${path.basename(tpl)} 生成，不要手改这个文件\n` + fillTex(fs.readFileSync(tpl, 'utf8')));
  console.log(`[report] LaTeX：表 ${texFiles.length} 个写到 ${path.relative(process.cwd(), path.join(texDir, 'gen'))}/，模板 ${tpls.length} 个，填了 ${used.length - before} 处占位符`);
  if (texMissing.length) console.log(`[report] LaTeX：有 ${texMissing.length} 处占位符取不到数据（正文里标成红色的"待补"），前几个：${texMissing.slice(0, 5).join('  ')}`);
}
console.log(`[report] 写出 ${path.relative(process.cwd(), path.join(outDir, 'index.html'))}（${(html.length / 1024).toFixed(0)} KB），小节 ${parts.length} 个，略去 ${skipped.length} 个，CSV ${csvFiles.length} 个，占位符 ${used.length} 处，运行 ${allRuns.length} 次`);
if (problems.length) console.log(`[report] 有 ${problems.length} 次运行没有可用产物，已在"运行清单"一节列出`);
