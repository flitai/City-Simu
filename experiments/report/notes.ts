// 报告的小节配置和正文。report.ts 按这里的配置读数据、出表、出图。
//
// 正文里的数字一律写成占位符，生成时从产物里取：
//   {清单:格子:指标|格式}             一个格子各种子的均值，例如 {h1:base/R5:service_rate|pct1}
//   {清单:格子甲 vs 格子乙:指标|格式}   同种子配对差（甲 − 乙），例如 {d1:base/D5 vs base/D2:on_time_rate|pct2+ci}
// 格子的写法是 场景[+场景改写]/策略[@策略参数]。格式：数字是小数位数；pct 表示先乘 100；+ 表示正数带正号；ci 表示带 95% 区间半宽。
// 取不到数据时生成会报错。结论性的文字只在对应的实验跑完、看过数字之后才写进 NOTES。
import fs from 'node:fs';
import path from 'node:path';
import { RESULTS_DIR } from '../lib/scenario.ts';
import { lineChart } from './svg.ts';

/** 给自绘小节用的：tex(名字, 内容) 在生成 LaTeX 材料时写一个 gen/tab-<名字>.tex，否则什么都不做 */
export interface HtmlCtx { tex: (name: string, content: string) => void }
/** texLabel：LaTeX 表头用的短名（版心窄，长表头会把整张表压小）；不给就用 label */
export interface Col { key: string; label: string; unit?: string; digits: number; scale?: number; texLabel?: string }
interface Row { label: string; cell: string }
export type Block =
  | { kind: 'text'; paras: string[] }
  | { kind: 'html'; render: (ctx: HtmlCtx) => string }
  | { kind: 'table'; id: string; sweep?: string; rows: Row[]; cols: Col[]; caption: string; tex?: string[] }
  | { kind: 'paired'; id: string; sweep?: string; pairs: { a: string; b: string; label: string }[]; cols: Col[]; caption: string; tex?: string[] }
  | { kind: 'dots'; sweep?: string; rows: Row[]; col: Col; caption: string; ref?: { cell: string; metric: string; label: string } }
  | { kind: 'curves'; sweep?: string; lines: Row[]; col: string; yLabel: string; digits: number; caption: string; mode?: 'mean' | 'sum' | 'ratio'; denom?: string; scale?: number }
  | { kind: 'levels'; id: string; sweep?: string; levels: { label: string; world: string; suffix?: string }[]; policies: { label: string; policy: string }[]; cols: Col[]; plot: Col[]; xLabel: string; caption: string; tex?: string[] };
export interface SectionSpec { id: string; title: string; sweep?: string; lead?: string; blocks: Block[] }

// ---------- 指标列 ----------
const C = {
  service: { key: 'service_rate', label: '完成率', unit: '%', digits: 2, scale: 100 },
  wait: { key: 'wait_mean_s', label: '等待均值', unit: '秒', digits: 1 },
  waitP95: { key: 'wait_p95_s', label: '等待 P95', unit: '秒', digits: 0 },
  empty: { key: 'empty_km_share', label: '空驶里程占比', texLabel: '空驶占比', unit: '%', digits: 1, scale: 100 },
  kmReb: { key: 'km_rebalance_wan', label: '调度里程', unit: '万公里', digits: 2 },
  queue: { key: 'queue_wait_mean_s', label: '充电排队均值', texLabel: '排队均值', unit: '秒', digits: 0 },
  queue24: { key: 'queue_24h', label: '24 点排队车辆', texLabel: '24 点排队', unit: '辆', digits: 0 },
  energy: { key: 'energy_cost_wan', label: '电费', unit: '万元', digits: 2 },
  price: { key: 'price_mean', label: '平均电价', unit: '元/千瓦时', digits: 3 },
  revenue: { key: 'revenue_wan', label: '车费收入', unit: '万元', digits: 1 },
  profit: { key: 'profit_adj_wan', label: '电量折算后的利润', texLabel: '折算后利润', unit: '万元', digits: 2 },
  ub: { key: 'ub_ratio', label: '占参考上界', unit: '%', digits: 2, scale: 100 },
  runS: { key: 'run_s', label: '运行耗时', unit: '秒', digits: 0 },
  onTime: { key: 'on_time_rate', label: '准时率', unit: '%', digits: 2, scale: 100 },
  gap: { key: 'gap_to_ideal', label: '距上限', unit: '百分点', digits: 2, scale: 100 },
  late: { key: 'late_mean_s', label: '平均超时', unit: '秒', digits: 1 },
  dur: { key: 'duration_mean_s', label: '配送时长均值', texLabel: '时长均值', unit: '秒', digits: 0 },
  durP95: { key: 'duration_p95_s', label: '配送时长 P95', texLabel: '时长 P95', unit: '秒', digits: 0 },
  noon: { key: 'noon_late_share', label: '12 点下单的超时比例', texLabel: '12 点超时', unit: '%', digits: 1, scale: 100 },
  kmOrder: { key: 'km_per_order', label: '单均里程', unit: '公里', digits: 3 },
  perHour: { key: 'orders_per_rider_hour', label: '骑手时效', unit: '单/小时', digits: 3 },
  bundle: { key: 'bundle_rate', label: '并单率', unit: '%', digits: 1, scale: 100 },
  unfinished: { key: 'unfinished', label: '未送达', unit: '单', digits: 1 },
  batchP95: { key: 'batch_p95_ms', label: '单批决策 P95', unit: '毫秒', digits: 0 },
  ideal: { key: 'on_time_rate_ideal', label: '准时率上限', unit: '%', digits: 2, scale: 100 },
  charged: { key: 'charged_wan_kwh', label: '充电量', unit: '万千瓦时', digits: 2 },
} satisfies Record<string, Col>;
const pp = (c: Col): Col => ({ ...c, unit: '百分点' });

const RIDE_COLS: Col[] = [C.service, C.wait, C.waitP95, C.empty, C.kmReb, C.queue, C.queue24, C.energy, C.price, C.profit, C.ub, C.runS];
const RIDE_DIFF: Col[] = [C.profit, pp(C.ub), pp(C.service), C.wait, C.energy, C.kmReb, C.queue24];
const DELIV_COLS: Col[] = [C.onTime, C.ideal, C.gap, C.late, C.dur, C.durP95, C.noon, C.kmOrder, C.perHour, C.bundle, C.unfinished, C.runS, C.batchP95];
const DELIV_DIFF: Col[] = [pp(C.onTime), C.late, C.dur, pp(C.noon), C.kmOrder, C.perHour];

// ---------- 策略的显示名 ----------
const RIDE_NAMES: Record<string, string> = {
  R0: 'R0 就近即时', R1: 'R1 批量匹配', R2: 'R2 排队感知选站', PK: 'PK power-of-k（文献基线）', R3: 'R3 缺口调度',
  'R4-H1': 'R4-H1 电量感知规则一', 'R4-H2': 'R4-H2 电量感知规则二', R4: 'R4 两条规则', R5: 'R5 滚动线性规划',
  'R6-LP': 'R6-LP 对偶变量作价值', 'R6-TD': 'R6-TD 时序差分价值表', UB: '参考上界 UB',
};
const DELIV_NAMES: Record<string, string> = { D0: 'D0 就近空闲骑手', D1: 'D1 即时最小插入', D2: 'D2 批量匹配', D3: 'D3 邻店候选与并单', D4: 'D4 承诺缓冲与延迟承诺', D5: 'D5 稀缺度与空闲引导' };
const rows = (world: string, policies: string[], names: Record<string, string>): Row[] => policies.map((p) => ({ label: names[p] ?? p, cell: `${world}/${p}` }));
const pairs = (world: string, list: [string, string][]) => list.map(([a, b]) => ({ a: `${world}/${a}`, b: `${world}/${b}`, label: `${a} − ${b}` }));
const RIDE_ALL = ['R0', 'R1', 'R2', 'PK', 'R3', 'R4-H1', 'R4-H2', 'R4', 'R5', 'R6-LP', 'R6-TD', 'UB'];
const RIDE_LADDER: [string, string][] = [['R1', 'R0'], ['R2', 'R1'], ['PK', 'R1'], ['R3', 'R2'], ['R4-H1', 'R3'], ['R4-H2', 'R3'], ['R4', 'R3'], ['R5', 'R3'], ['R6-LP', 'R5'], ['R6-TD', 'R5'], ['R6-TD', 'R6-LP']];

function rideMain(world: string, title: string, id: string): SectionSpec {
  return {
    id, title, sweep: 'h1+h1td',
    blocks: [
      { kind: 'table', id: 'summary', rows: rows(world, RIDE_ALL, RIDE_NAMES), cols: RIDE_COLS, caption: `${title}：各策略的汇总指标`, tex: ['service_rate', 'wait_mean_s', 'empty_km_share', 'km_rebalance_wan', 'queue_wait_mean_s', 'energy_cost_wan', 'profit_adj_wan', 'ub_ratio'] },
      { kind: 'dots', rows: rows(world, RIDE_ALL.filter((p) => p !== 'UB'), RIDE_NAMES), col: C.ub, caption: '电量折算后的利润占参考上界的比例' },
      { kind: 'paired', id: 'ladder', pairs: pairs(world, RIDE_LADDER), cols: RIDE_DIFF, caption: '阶梯上相邻两级的配对差' },
      { kind: 'curves', lines: rows(world, ['R3', 'R4-H1', 'R5', 'R6-TD'], RIDE_NAMES), col: 'charging', yLabel: '正在充电的车辆数', digits: 0, caption: '日内曲线：正在充电的车辆数（每小时内四个时刻的平均）' },
      { kind: 'curves', lines: rows(world, ['R3', 'R4-H1', 'R5', 'R6-TD'], RIDE_NAMES), col: 'queuing', yLabel: '在站外排队的车辆数', digits: 0, caption: '日内曲线：在充电站排队的车辆数' },
      { kind: 'curves', lines: rows(world, ['R1', 'R3', 'R5', 'R6-TD'], RIDE_NAMES), col: 'abandoned', denom: 'requests', mode: 'ratio', scale: 100, yLabel: '放弃率（%）', digits: 1, caption: '日内曲线：各钟点下单的订单里最终放弃的比例' },
    ],
  };
}

/** 价值表训练的收敛曲线：读 <场景>-train-R6TD/curve.csv */
function trainingCurves(): string {
  let out = '';
  for (const sc of ['base', 'tight']) {
    const f = path.join(RESULTS_DIR, `${sc}-train-R6TD`, 'curve.csv');
    if (!fs.existsSync(f)) continue;
    const lines = fs.readFileSync(f, 'utf8').trim().split('\n');
    const head = lines[0].split(',');
    const data = lines.slice(1).map((l) => l.split(','));
    const col = (k: string) => data.map((r) => (r[head.indexOf(k)] === '' ? NaN : Number(r[head.indexOf(k)])));
    const days = col('day');
    const name = sc === 'base' ? '标称场景' : '充电偏紧场景';
    out += `<figure><figcaption>${name}的训练过程（${days.length} 个训练日，种子 ${data[0][head.indexOf('seed')]} 到 ${data[data.length - 1][head.indexOf('seed')]}；数据来自 <code>experiments/results/${sc}-train-R6TD/curve.csv</code>）</figcaption>`;
    out += `<div class="scroll"><table><thead><tr><th>训练日</th>${days.map((d) => `<th>${d}</th>`).join('')}</tr></thead><tbody>`
      + `<tr><th>时序差分误差绝对值的均值（元）</th>${col('td_abs_err_mean').map((v) => `<td class="num">${v.toFixed(2)}</td>`).join('')}</tr>`
      + `<tr><th>价值表相对前一天的平均变化（元）</th>${col('table_abs_change_mean').map((v) => `<td class="num">${Number.isFinite(v) ? v.toFixed(1) : '—'}</td>`).join('')}</tr>`
      + `<tr><th>当天完成率（%）</th>${col('service_rate').map((v) => `<td class="num">${(v * 100).toFixed(2)}</td>`).join('')}</tr>`
      + `<tr><th>步长（分区层）</th>${col('alpha_h').map((v) => `<td class="num">${v.toFixed(3)}</td>`).join('')}</tr></tbody></table></div>`;
    out += lineChart({ series: [{ name: '误差', y: col('td_abs_err_mean') }], xs: days, xLabel: '训练日', yLabel: '时序差分误差绝对值的均值（元）', digits: 2, xTickFmt: (v) => `第 ${v} 天`, xTicks: days, yMin: 0, height: 200 });
    out += lineChart({ series: [{ name: '变化', y: col('table_abs_change_mean') }], xs: days, xLabel: '训练日', yLabel: '价值表相对前一天的平均变化（元）', digits: 1, xTickFmt: (v) => `第 ${v} 天`, xTicks: days, yMin: 0, height: 200 });
    out += '</figure>';
  }
  return out;
}

/** 需求模型的检验表：读 demand-validate/<城市>.json（npm run demand:validate 的产物） */
const DEMAND_LABELS: Record<string, [string, string]> = {
  'ride.line_km_exp_rate': ['网约车：直线位移分布的指数率参数（1/公里）', 'Liang 等 2012'],
  'ride.trip_line_km_mean': ['网约车：平均直线位移（公里）', 'Yan 等 2014'],
  'ride.line_km_mode': ['网约车：位移分布的峰位（公里）', 'Liang 等 2012'],
  'ride.line_share_under_20km': ['网约车：位移小于 20 公里的比例', 'Liang 等 2012'],
  'ride.road_share_under_8km': ['网约车：路径里程 8 公里以内的比例', 'Tong 等 2017'],
  'ride.trip_km_mean': ['网约车：平均路径里程（公里）', '北京交通发展年报 2019'],
  'ride.am_peak_hour': ['网约车：早高峰所在钟点', 'Tong 等 2017'],
  'ride.pm_peak_hour': ['网约车：晚高峰所在钟点', 'Liang 等 2012；Tong 等 2017'],
  'ride.speed_kmh_am_7_9': ['早高峰（7 到 9 点）平均车速（公里/小时）', '北京交通发展年报 2017'],
  'ride.speed_kmh_pm_17_19': ['晚高峰（17 到 19 点）平均车速（公里/小时）', '北京交通发展年报 2017'],
  'ride.line_km_per_min': ['网约车：位移与时长之比（公里/分钟）', 'Liang 等 2012'],
  'dl.line_km_mean': ['外卖：门店到顾客的平均直线距离（公里）', 'Wang 等 2025'],
  'dl.line_km_sd': ['外卖：门店到顾客直线距离的标准差（公里）', 'Wang 等 2025'],
  'dl.line_share_under_4km': ['外卖：4 公里以内订单的比例', 'Wang 等 2025'],
  'dl.promise_min_mean': ['外卖：平均承诺送达时长（分钟）', 'Wang 等 2025'],
  'dl.orders_per_store_day': ['外卖：门店日均单量', 'Wang 等 2025'],
  'dl.store_orders_cv': ['外卖：门店单量的变异系数', 'Wang 等 2025'],
  'dl.prep_err_sd_min': ['外卖：出餐估计误差的标准差（分钟）', 'Reyes 等 2018'],
};
function demandValidation(ctx: HtmlCtx): string {
  const f = path.join(RESULTS_DIR, 'demand-validate', 'beijing.json');
  if (!fs.existsSync(f)) return '<p>没有找到需求检验的产物（先运行 <code>npm run demand:validate -- beijing 5</code>）。</p>';
  const d = JSON.parse(fs.readFileSync(f, 'utf8')) as { meta: { days: number; seed0: number }; targets: { key: string; target: number; tol: number; basis: string; source: string; note?: string; value: number; ok: boolean }[] };
  const ok = d.targets.filter((t) => t.ok).length;
  const lab = (k: string) => DEMAND_LABELS[k] ?? [k, ''];
  let h = `<figure><figcaption>需求模型的检验：生成 ${d.meta.days} 天（种子 ${d.meta.seed0} 起）后的统计量与目标值对照，${d.targets.length} 项中 ${ok} 项在容差内。"依据"一列："文献"表示目标值直接取自出处，"推算"表示由出处的数字换算得到。数据来自 <code>experiments/results/demand-validate/beijing.json</code></figcaption><div class="scroll"><table><thead><tr><th>统计量</th><th>目标值</th><th>容差</th><th>实测值</th><th>在容差内</th><th>依据</th><th style="text-align:left">出处</th></tr></thead><tbody>`;
  for (const t of d.targets) h += `<tr><th>${lab(t.key)[0]}</th><td class="num">${t.target}</td><td class="num">±${t.tol}</td><td class="num">${t.value}</td><td class="num">${t.ok ? '是' : '<b>否</b>'}</td><td>${t.basis}</td><td style="white-space:normal;min-width:260px" class="small">${t.source}${t.note ? `（${t.note}）` : ''}</td></tr>`;
  h += '</tbody></table></div></figure>';
  ctx.tex('demand-validate', `\\begin{tabular}{L{6.6cm}rrrcL{3.4cm}}\n\\toprule\n统计量 & 目标值 & 容差 & 实测值 & 依据 & 出处 \\\\\n\\midrule\n${d.targets.map((t) => `${lab(t.key)[0]} & ${t.target} & $\\pm$${t.tol} & ${t.ok ? String(t.value) : `\\textbf{${t.value}}`} & ${t.basis} & ${lab(t.key)[1]} \\\\`).join('\n')}\n\\bottomrule\n\\end{tabular}\n`);
  return h;
}

export const SECTIONS: SectionSpec[] = [
  {
    id: 'method', title: '实验设置与读法',
    blocks: [{
      kind: 'text', paras: [
        '实验在北京真实路网（82709 个节点）上做，订单由需求模型合成（模型和它的检验见设计报告 <code>docs/dispatch/10-demand-design.md</code>）。仿真是确定性的事件驱动内核：同一场景、同一策略、同一种子重跑，指标文件逐字节相同。',
        '<b>场景。</b>标称场景（base）：一个工作日 24 小时，网约车 6000 辆、充电站 120 个共 600 桩（每车 0.1 个）、电池 60 千瓦时；外卖 8000 个骑手。充电偏紧场景（tight）：桩数降到每车 0.04 个、功率 60 千瓦、电池 45 千瓦时，用来考察充电成为约束时的差别。',
        '<b>策略阶梯。</b>网约车从 R0 到 R6 每级只加一个机制：就近即时派单、批量匹配、排队感知选站、缺口驱动的调度、电量感知规则、滚动线性规划（调度和充电一体）、价值函数。外卖从 D0 到 D5：就近空闲骑手、即时最小插入、批量匹配、邻店候选与并单、承诺缓冲与延迟承诺、分区稀缺度与空闲引导。各级的定义见设计报告 <code>20-ridehail-design.md</code> 和 <code>30-delivery-design.md</code>。',
        '<b>统计。</b>评估种子从 1 起，策略用到的历史样本、价值表和参数选择只用训练种子（1001 起），两者不重叠。同一场景同一种子下各策略面对的是同一组订单，所以比较两个策略时先对同种子的结果相减，再对差做统计（配对差）。表里"±"后面是 95% 置信区间的半宽（t 分布）；配对差的区间不含 0 时加粗。',
        '<b>几个要对着看的量。</b>网约车的"电量折算后的利润"是车费收入减电费减里程成本，再加上期末比期初多出来的电量按全天平均电价折算的钱，用来避免"少充电、把电费留到第二天"的策略占便宜。"参考上界"是事后流体线性规划的最优值：它事先知道全天订单、区内接驾按零计、没有随机性，所以偏乐观，不是严格上界，"占参考上界 90%"不等于"还有 10% 可挖"。外卖的准时率有一个与策略无关的上限（约 93.7%），因为实际出餐会比承诺时参照的估计晚。',
      ],
    }],
  },
  {
    id: 'demand', title: '需求模型的检验',
    lead: '订单是合成的。需求模型用瓦片里的用地和兴趣点定空间结构，用文献里的规律定行为参数；下表把生成结果的统计量与文献或统计年报里的数值逐项对照。模型的设计、每个目标值的出处和页码见 <code>docs/dispatch/10-demand-design.md</code> 和 <code>11-calibration-sources.md</code>。',
    blocks: [{ kind: 'html', render: demandValidation }],
  },
  rideMain('base', '网约车主对比：标称场景', 'h1-base'),
  rideMain('tight', '网约车主对比：充电偏紧场景', 'h1-tight'),
  {
    id: 'td', title: '价值表的训练过程',
    lead: 'R6-TD 的价值表从全日规划的对偶变量出发，在训练种子上一天接一天地用时序差分修正，步长按天衰减。',
    blocks: [{ kind: 'html', render: () => trainingCurves() }],
  },
  {
    id: 'd1', title: '外卖主对比：标称场景', sweep: 'd1',
    blocks: [
      { kind: 'table', id: 'summary', rows: rows('base', ['D0', 'D1', 'D2', 'D3', 'D4', 'D5'], DELIV_NAMES), cols: DELIV_COLS, caption: '外卖标称场景（8000 骑手）：各策略的汇总指标', tex: ['on_time_rate', 'gap_to_ideal', 'late_mean_s', 'duration_mean_s', 'duration_p95_s', 'noon_late_share', 'km_per_order', 'bundle_rate'] },
      { kind: 'dots', rows: rows('base', ['D0', 'D1', 'D2', 'D3', 'D4', 'D5'], DELIV_NAMES), col: C.onTime, caption: '准时率', ref: { cell: 'base/D2', metric: 'on_time_rate_ideal', label: '上限' } },
      { kind: 'paired', id: 'ladder', pairs: pairs('base', [['D1', 'D0'], ['D2', 'D1'], ['D3', 'D2'], ['D4', 'D3'], ['D5', 'D4'], ['D5', 'D2']]), cols: DELIV_DIFF, caption: '阶梯上相邻两级的配对差' },
      { kind: 'curves', lines: rows('base', ['D0', 'D2', 'D3', 'D5'], DELIV_NAMES), col: 'late', denom: 'delivered', mode: 'ratio', scale: 100, yLabel: '超时比例（%）', digits: 1, caption: '日内曲线：各钟点下单的订单里超时的比例' },
      { kind: 'curves', lines: rows('base', ['D0', 'D2', 'D3', 'D5'], DELIV_NAMES), col: 'idle', yLabel: '空闲骑手数', digits: 0, caption: '日内曲线：空闲骑手数' },
    ],
  },
  {
    id: 'd1-load', title: '外卖：高负载（6000 骑手）', sweep: 'd1',
    lead: '骑手数从 8000 降到 6000，订单不变。午高峰所有骑手都在忙。',
    blocks: [
      { kind: 'table', id: 'summary', rows: rows('base+delivery.riders=6000', ['D2', 'D3', 'D4', 'D5'], DELIV_NAMES), cols: DELIV_COLS, caption: '外卖高负载：各策略的汇总指标', tex: ['on_time_rate', 'gap_to_ideal', 'late_mean_s', 'duration_mean_s', 'duration_p95_s', 'noon_late_share', 'km_per_order', 'bundle_rate'] },
      { kind: 'paired', id: 'ladder', pairs: pairs('base+delivery.riders=6000', [['D3', 'D2'], ['D4', 'D3'], ['D5', 'D4'], ['D5', 'D2']]), cols: DELIV_DIFF, caption: '高负载下的配对差' },
    ],
  },
];

// ---------- 敏感性实验 ----------
const RP = (ps: string[]) => ps.map((p) => ({ label: RIDE_NAMES[p] ?? p, policy: p }));
const DP = (ps: string[]) => ps.map((p) => ({ label: DELIV_NAMES[p] ?? p, policy: p }));
const worldRows = (worlds: { label: string; world: string }[], policies: string[], names: Record<string, string>): Row[] =>
  worlds.flatMap((w) => policies.map((p) => ({ label: `${w.label} · ${names[p] ?? p}`, cell: `${w.world}/${p}` })));
const worldPairs = (worlds: { label: string; world: string }[], list: [string, string][]) =>
  worlds.flatMap((w) => list.map(([a, b]) => ({ a: `${w.world}/${a}`, b: `${w.world}/${b}`, label: `${w.label}：${a} − ${b}` })));
const DEPOT = 'ridehail.stations.layout=depot,ridehail.stations.count=20';
const FLAT = 'ridehail.vehicle.price_by_hour=[' + new Array(24).fill('0.7').join(',') + ']';
const H3_OTHER = [{ label: '标称（120 站分布式，120 千瓦）', world: 'base' }, { label: '场站式（20 站）', world: `base+${DEPOT}` }, { label: '桩功率 60 千瓦', world: 'base+ridehail.stations.kw=60,ridehail.vehicle.vehicle_max_kw=60' }];
const H4_WORLDS = [
  { label: '30 千瓦时，分布式', world: 'base+ridehail.vehicle.battery_kwh=30' }, { label: '45 千瓦时，分布式', world: 'base+ridehail.vehicle.battery_kwh=45' },
  { label: '30 千瓦时，场站式', world: `base+ridehail.vehicle.battery_kwh=30,${DEPOT}` }, { label: '45 千瓦时，场站式', world: `base+ridehail.vehicle.battery_kwh=45,${DEPOT}` },
];
const H5_WORLDS = [
  { label: '潮汐 0.5 倍', world: 'base+demand.patch.ridehail.tidal=0.5' }, { label: '标称', world: 'base' }, { label: '潮汐 1.5 倍', world: 'base+demand.patch.ridehail.tidal=1.5' },
  { label: '分区波动 0.15', world: 'base+demand.patch.ridehail.zone_noise_cv=0.15' }, { label: '分区波动 0.6', world: 'base+demand.patch.ridehail.zone_noise_cv=0.6' },
];
const H6_WORLDS = [{ label: '分时电价（标称）', world: 'base' }, { label: '全天 0.7 元', world: `base+${FLAT}` }];
const D7_WORLDS = [
  { label: '门店集中度 0.8', world: 'base+demand.patch.delivery.popularity_cv=0.8' }, { label: '标称', world: 'base' }, { label: '门店集中度 2.4', world: 'base+demand.patch.delivery.popularity_cv=2.4' },
  { label: '分区波动 0', world: 'base+demand.patch.delivery.zone_noise_cv=0' }, { label: '分区波动 0.6', world: 'base+demand.patch.delivery.zone_noise_cv=0.6' },
];
const PREP = [{ label: '0.3', world: 'base+demand.patch.delivery.prep_noise_cv=0.3' }, { label: '0.6', world: 'base' }, { label: '0.9', world: 'base+demand.patch.delivery.prep_noise_cv=0.9' }];
const RAIN = [{ label: '标称', world: 'base' }, { label: '雨天', world: 'base+travel.bike_ratio=0.7,delivery.demand_scale=1.2' }];
const RIDE_SENS: Col[] = [C.service, C.wait, C.kmReb, C.queue, C.queue24, C.energy, C.profit];
const RIDE_SENS_DIFF: Col[] = [C.profit, pp(C.service), C.wait, C.energy, C.queue24];
const DELIV_SENS: Col[] = [C.onTime, C.ideal, C.late, C.noon, C.kmOrder, C.perHour, C.bundle];

SECTIONS.push(
  {
    id: 'h2', title: '网约车：车队规模（供需比）', sweep: 'h2+h1',
    lead: '订单不变，车队从 3600 辆到 8400 辆（标称 6000 辆的 0.6 到 1.4 倍）。桩数按每车 0.1 个随车队规模变。',
    blocks: [{
      kind: 'levels', id: 'levels', xLabel: '车队规模（辆）', caption: '不同车队规模下的指标',
      levels: [3600, 4800].map((f) => ({ label: String(f), world: `base+ridehail.fleet=${f}` })).concat([{ label: '6000', world: 'base' }], [7200, 8400].map((f) => ({ label: String(f), world: `base+ridehail.fleet=${f}` }))),
      policies: RP(['R1', 'R3', 'R4-H1', 'R5']), cols: RIDE_SENS, plot: [C.service, C.profit],
    }],
  },
  {
    id: 'h3', title: '网约车：充电设施', sweep: 'h3+h1',
    lead: '改每车桩数、布局和桩功率。场站式布局是把同样多的桩集中到 20 个站（最远点采样选站）。',
    blocks: [
      {
        kind: 'levels', id: 'ports', xLabel: '每车桩数', caption: '不同桩数下的指标（分布式布局，120 千瓦）',
        levels: [{ label: '0.03', world: 'base+ridehail.stations.ports_per_vehicle=0.03' }, { label: '0.05', world: 'base+ridehail.stations.ports_per_vehicle=0.05' }, { label: '0.1', world: 'base' }, { label: '0.2', world: 'base+ridehail.stations.ports_per_vehicle=0.2' }],
        policies: RP(['R2', 'R3', 'R4-H1', 'R5']), cols: RIDE_SENS, plot: [C.profit, C.queue],
      },
      { kind: 'table', id: 'layout', rows: worldRows(H3_OTHER, ['R2', 'R3', 'R4-H1', 'R5'], RIDE_NAMES), cols: RIDE_SENS, caption: '布局和桩功率（每车 0.1 个桩）' },
      { kind: 'paired', id: 'layout-diff', pairs: worldPairs(H3_OTHER, [['R4-H1', 'R3'], ['R5', 'R3']]), cols: RIDE_SENS_DIFF, caption: '各种设施条件下的配对差' },
    ],
  },
  {
    id: 'h4', title: '网约车：电量感知规则的消融', sweep: 'h4',
    lead: '把电池减小到 30 和 45 千瓦时，布局分别取分布式和场站式，看 R4 的两条电量感知规则各自有没有用。',
    blocks: [
      { kind: 'table', id: 'summary', rows: worldRows(H4_WORLDS, ['R3', 'R4-H1', 'R4-H2', 'R4'], RIDE_NAMES), cols: RIDE_SENS, caption: '不同电池容量和布局下的指标' },
      { kind: 'paired', id: 'diff', pairs: worldPairs(H4_WORLDS, [['R4-H1', 'R3'], ['R4-H2', 'R3'], ['R4', 'R3']]), cols: RIDE_SENS_DIFF, caption: '电量感知规则相对 R3 的配对差' },
    ],
  },
  {
    id: 'h5', title: '网约车：需求假设的稳健性', sweep: 'h5+h1',
    lead: '改需求模型的两个参数：潮汐强度（通勤方向的不对称程度）和分区随机因子的变异系数（空间上的突发程度），看策略的排序会不会翻转。历史样本用同样改过的模型生成，所以这里没有预测偏差。',
    blocks: [
      { kind: 'table', id: 'summary', rows: worldRows(H5_WORLDS, ['R1', 'R3', 'R4-H1', 'R5'], RIDE_NAMES), cols: RIDE_SENS, caption: '不同需求假设下的指标' },
      { kind: 'paired', id: 'diff', pairs: worldPairs(H5_WORLDS, [['R3', 'R1'], ['R4-H1', 'R3'], ['R5', 'R3']]), cols: RIDE_SENS_DIFF, caption: '不同需求假设下的配对差' },
    ],
  },
  {
    id: 'h6', title: '网约车：分时电价', sweep: 'h6+h1',
    lead: '把分时电价换成全天 0.7 元（等于标称分时电价的日均值），看滚动规划的收益里有多少来自"挑便宜的时段充电"。',
    blocks: [
      { kind: 'table', id: 'summary', rows: worldRows(H6_WORLDS, ['R3', 'R4-H1', 'R5', 'R6-LP'], RIDE_NAMES), cols: [...RIDE_SENS, C.price, C.charged], caption: '分时电价和单一电价下的指标' },
      { kind: 'paired', id: 'diff', pairs: worldPairs(H6_WORLDS, [['R5', 'R3'], ['R6-LP', 'R5']]), cols: RIDE_SENS_DIFF, caption: '两种电价下的配对差' },
    ],
  },
  {
    id: 'h8', title: '网约车：批量窗口', sweep: 'h8+h1',
    lead: '匹配周期从 5 秒到 30 秒（标称 10 秒）。',
    blocks: [{
      kind: 'levels', id: 'levels', xLabel: '匹配周期（秒）', caption: '不同匹配周期下的指标',
      levels: [{ label: '5', world: 'base', suffix: '@interval=5' }, { label: '10', world: 'base' }, { label: '20', world: 'base', suffix: '@interval=20' }, { label: '30', world: 'base', suffix: '@interval=30' }],
      policies: RP(['R1', 'R3']), cols: [C.service, C.wait, C.waitP95, C.empty, C.profit, C.runS], plot: [C.wait, C.service],
    }],
  },
  {
    id: 'h7', title: '网约车：规模与耗时', sweep: 'h7+h7solo',
    lead: '车队 500 到 6000 辆，订单量和充电站数同比例缩放。耗时是单次运行里仿真本身的时间，不含载入数据和准备历史样本。四档都是在其他批量实验结束之后单独跑的（前三档两个进程并行，6000 辆一档一次只跑一个），只有种子 1。',
    blocks: [{
      kind: 'levels', id: 'levels', xLabel: '车队规模（辆）', caption: '不同规模下的耗时和指标',
      levels: [{ label: '500', world: 'base+ridehail.fleet=500,demand.scale=0.0833,ridehail.stations.count=10' }, { label: '1500', world: 'base+ridehail.fleet=1500,demand.scale=0.25,ridehail.stations.count=30' }, { label: '3000', world: 'base+ridehail.fleet=3000,demand.scale=0.5,ridehail.stations.count=60' }, { label: '6000', world: 'base' }],
      policies: RP(['R1', 'R3', 'R5']), cols: [C.runS, C.batchP95, C.service, C.wait, C.profit], plot: [C.runS],
    }],
  },
  {
    id: 'd2', title: '外卖：负载（骑手规模）', sweep: 'd2+d1',
    lead: '订单不变，骑手从 6000 到 10000 人（标称 8000）。',
    blocks: [{
      kind: 'levels', id: 'levels', xLabel: '骑手数', caption: '不同骑手规模下的指标',
      levels: [{ label: '6000', world: 'base+delivery.riders=6000' }, { label: '7000', world: 'base+delivery.riders=7000' }, { label: '8000', world: 'base' }, { label: '9000', world: 'base+delivery.riders=9000' }, { label: '10000', world: 'base+delivery.riders=10000' }],
      policies: DP(['D2', 'D3', 'D4', 'D5']), cols: DELIV_SENS, plot: [C.onTime, C.kmOrder],
    }],
  },
  {
    id: 'd3', title: '外卖：雨天', sweep: 'd3+d1',
    lead: '全天骑行速度比从 0.85 降到 0.7，订单量 1.2 倍。场景文件不支持只在某个时段下雨，所以是全天。',
    blocks: [
      { kind: 'table', id: 'summary', rows: worldRows(RAIN, ['D2', 'D3', 'D4', 'D5'], DELIV_NAMES), cols: DELIV_SENS, caption: '标称和雨天的指标' },
      { kind: 'paired', id: 'diff', pairs: worldPairs(RAIN, [['D3', 'D2'], ['D4', 'D3'], ['D5', 'D4'], ['D5', 'D2']]), cols: DELIV_DIFF, caption: '标称和雨天的配对差' },
    ],
  },
  {
    id: 'd4', title: '外卖：出餐不确定性', sweep: 'd4+d1',
    lead: '出餐时间噪声的变异系数从 0.3 到 0.9（标称 0.6）。噪声越大，准时率的上限越低。',
    blocks: [{
      kind: 'levels', id: 'levels', xLabel: '出餐时间噪声的变异系数', caption: '不同出餐不确定性下的指标',
      levels: [{ label: '0.3', world: 'base+demand.patch.delivery.prep_noise_cv=0.3' }, { label: '0.6', world: 'base' }, { label: '0.9', world: 'base+demand.patch.delivery.prep_noise_cv=0.9' }],
      policies: DP(['D2', 'D3', 'D4', 'D5']), cols: DELIV_SENS, plot: [C.onTime, C.gap],
    }, { kind: 'paired', id: 'diff', pairs: worldPairs(PREP, [['D3', 'D2'], ['D4', 'D3'], ['D5', 'D4'], ['D5', 'D2']]), cols: DELIV_DIFF, caption: '不同出餐不确定性下的配对差' }],
  },
  {
    id: 'd5', title: '外卖：批量间隔与并单上限', sweep: 'd5+d1',
    lead: '批量间隔越长，同一批里能凑成束的订单越多，但订单等待指派的时间也越长。',
    blocks: [
      {
        kind: 'table', id: 'summary', cols: [...DELIV_SENS, C.batchP95], caption: '不同批量间隔和并单上限下的指标',
        rows: [
          { label: 'D3，间隔 15 秒', cell: 'base/D3@batch_s=15' }, { label: 'D3，间隔 30 秒（标称）', cell: 'base/D3' }, { label: 'D3，间隔 60 秒', cell: 'base/D3@batch_s=60' }, { label: 'D3，间隔 120 秒', cell: 'base/D3@batch_s=120' },
          { label: 'D3，一束最多 2 单', cell: 'base/D3@bundle_max=2' }, { label: 'D5，间隔 30 秒（标称）', cell: 'base/D5' }, { label: 'D5，间隔 60 秒', cell: 'base/D5@batch_s=60' },
        ],
      },
      {
        kind: 'paired', id: 'diff', cols: DELIV_DIFF, caption: '相对标称设置的配对差',
        pairs: [['D3@batch_s=15', 'D3'], ['D3@batch_s=60', 'D3'], ['D3@batch_s=120', 'D3'], ['D3@bundle_max=2', 'D3'], ['D5@batch_s=60', 'D5']].map(([a, b]) => ({ a: `base/${a}`, b: `base/${b}`, label: `${a} − ${b}` })),
      },
    ],
  },
  {
    id: 'd7', title: '外卖：需求假设的稳健性', sweep: 'd7+d1',
    lead: '改门店单量的集中程度（变异系数，越大越集中在少数热门店）和分区随机因子的变异系数。',
    blocks: [
      { kind: 'table', id: 'summary', rows: worldRows(D7_WORLDS, ['D2', 'D3', 'D5'], DELIV_NAMES), cols: DELIV_SENS, caption: '不同需求假设下的指标' },
      { kind: 'paired', id: 'diff', pairs: worldPairs(D7_WORLDS, [['D3', 'D2'], ['D5', 'D3'], ['D5', 'D2']]), cols: DELIV_DIFF, caption: '不同需求假设下的配对差' },
    ],
  },
);

const abl = (base: string, variants: [string, string][]): { rows: Row[]; pairs: { a: string; b: string; label: string }[] } => ({
  rows: [{ label: `${base} 完整版`, cell: `base/${base}` }, ...variants.map(([tag, label]) => ({ label: `${base} ${label}`, cell: `base/${base}@${tag}` }))],
  pairs: variants.map(([tag, label]) => ({ a: `base/${base}@${tag}`, b: `base/${base}`, label: `${base} ${label} − 完整版` })),
});
const D3_ABL = abl('D3', [['store_candidates=false', '无邻店候选'], ['lambda_max=0', '骑手时间不计价'], ['bundles=false', '不成束'], ['match_rounds=1', '单轮匹配'], ['resequence=false', '不重排']]);
const D4_ABL = abl('D4', [['due_buffer_s=0', '无承诺缓冲'], ['commit=false', '不推迟承诺']]);
const D5_ABL = abl('D5', [['guide=false', '不引导空闲骑手'], ['zone_price=false', '不分区定价']]);
const R5_ABL = abl('R5', [['lp_moves=false', '只管充电'], ['lp_charges=false', '只管调度'], ['mix_mass=0.9,lp_horizon=5400', '提速变体']]);
const R6_ABL = abl('R6-LP', [['value_in_matching=false', '价值不进匹配']]);
SECTIONS.push(
  {
    id: 'habl', title: '网约车：滚动规划的机制消融', sweep: 'habl+h1',
    lead: '把 R5 的线性规划拆开：只执行它给出的充电流量、只执行调度流量；以及一个求解更快的变体（终点分布截到累计 0.9、时域 1.5 小时）。',
    blocks: [
      { kind: 'table', id: 'summary', rows: [{ label: 'R3 缺口调度', cell: 'base/R3' }, ...R5_ABL.rows, ...R6_ABL.rows], cols: [...RIDE_SENS, C.ub, C.runS], caption: '标称场景下各变体的指标' },
      { kind: 'paired', id: 'diff', pairs: [{ a: 'base/R5@lp_moves=false', b: 'base/R3', label: 'R5 只管充电 − R3' }, { a: 'base/R5@lp_charges=false', b: 'base/R3', label: 'R5 只管调度 − R3' }, { a: 'base/R5', b: 'base/R3', label: 'R5 − R3' }, ...R5_ABL.pairs, ...R6_ABL.pairs], cols: RIDE_SENS_DIFF, caption: '配对差' },
    ],
  },
  {
    id: 'dabl', title: '外卖：机制消融', sweep: 'dabl+d1',
    lead: 'D3、D4、D5 各关掉一个机制，其余不变。负的差值表示这个机制有用（关掉后变差）。',
    blocks: [
      { kind: 'table', id: 'summary', rows: [...D3_ABL.rows, ...D4_ABL.rows, ...D5_ABL.rows], cols: DELIV_SENS, caption: '标称场景下各变体的指标' },
      { kind: 'paired', id: 'diff', pairs: [...D3_ABL.pairs, ...D4_ABL.pairs, ...D5_ABL.pairs], cols: DELIV_DIFF, caption: '关掉一个机制相对完整版的配对差' },
    ],
  },
);

/** 各小节的结论。键是小节的 id。只在对应实验跑完、看过数字之后才写 */
export const NOTES: Record<string, string[]> = {
  'h1-base': [
    '<b>阶梯上最大的一级是滚动规划。</b>十个评估种子上，电量折算后的利润占参考上界的比例从 R0 的 {h1:base/R0:ub_ratio|pct1}% 到 R3 的 {h1:base/R3:ub_ratio|pct1}%，再到 R5 的 {h1:base/R5:ub_ratio|pct1}%。R5 相对 R3 多 {h1:base/R5 vs base/R3:profit_adj_wan|2ci} 万元，占参考上界的比例高 {h1:base/R5 vs base/R3:ub_ratio|pct2ci} 个百分点，是阶梯上最大的一步；其次是 R3 相对 R2 的 {h1:base/R3 vs base/R2:profit_adj_wan|2ci} 万元。除 R6-TD 以外，其余各级的差别都在 2 万元以内。标称场景的所有运行里抛锚次数和被拒动作数都是零，没有一次运行的利润超过同种子的参考上界。',
    '<b>批量匹配、排队感知选站和 power-of-k 在标称场景里都没有带来利润。</b>R1 相对 R0 只多 {h1:base/R1 vs base/R0:profit_adj_wan|2ci} 万元，完成率和等待时间没有可以分辨的变化：把逐单就近指派换成十秒一批的匹配，接驾里程每天只少 {h1:base/R0 vs base/R1:km_pickup_wan|2ci} 万公里。R2 把平均充电排队从 {h1:base/R1:queue_wait_mean_s|0} 秒降到 {h1:base/R2:queue_wait_mean_s|0} 秒，利润却比 R1 少 {h1:base/R1 vs base/R2:profit_adj_wan|2ci} 万元，完成率不变，电费多 {h1:base/R2 vs base/R1:energy_cost_wan|2ci} 万元。电费多出来是因为 R2 充电的平均电价每千瓦时高 {h1:base/R2 vs base/R1:price_mean|3ci} 元；另外 R2 日终的电量比 R1 少 {h1:base/R1 vs base/R2:energy_delta_kwh|0ci} 千瓦时，折算时被扣回。也就是说，在每车 0.1 个桩的标称场景里，排队并没有妨碍接单，消除排队只是把充电提早到了电价较高的时段。这个解释是从这几项差值读出来的，没有另做实验验证。文献基线 PK 比 R1 少 {h1:base/R1 vs base/PK:profit_adj_wan|2ci} 万元，完成率低 {h1:base/R1 vs base/PK:service_rate|pct2ci} 个百分点，平均等待长 {h1:base/PK vs base/R1:wait_mean_s|1ci} 秒：在接驾最快的几辆车里挑电量最高的一辆，牺牲的接驾时间没有换回可见的好处。',
    '<b>缺口调度的收益来自完成率，电量感知规则的作用很小。</b>R3 每天多跑 {h1:base/R3:km_rebalance_wan|1} 万公里的调度里程，完成率比 R2 高 {h1:base/R3 vs base/R2:service_rate|pct2ci} 个百分点，平均等待短 {h1:base/R2 vs base/R3:wait_mean_s|1ci} 秒，利润多 {h1:base/R3 vs base/R2:profit_adj_wan|2ci} 万元。在 R3 上加规则一是 {h1:base/R4-H1 vs base/R3:profit_adj_wan|2+ci} 万元，加规则二是 {h1:base/R4-H2 vs base/R3:profit_adj_wan|2+ci} 万元，两条都加是 {h1:base/R4 vs base/R3:profit_adj_wan|2+ci} 万元，幅度都不到利润的百分之一，规则二还是负的。电池更小、充电站更远时这两条规则的表现见"电量感知规则的消融"一节。',
    '<b>滚动规划用空驶里程换来了完成率和便宜的电。</b>R5 相对 R3 的 {h1:base/R5 vs base/R3:profit_adj_wan|2ci} 万元可以拆成三项。车费收入多 {h1:base/R5 vs base/R3:revenue_wan|2ci} 万元：完成率从 {h1:base/R3:service_rate|pct1}% 升到 {h1:base/R5:service_rate|pct1}%，平均等待从 {h1:base/R3:wait_mean_s|0} 秒降到 {h1:base/R5:wait_mean_s|0} 秒。电费少 {h1:base/R3 vs base/R5:energy_cost_wan|2ci} 万元：R5 充进去的电比 R3 多 {h1:base/R5 vs base/R3:charged_wan_kwh|1ci} 万千瓦时，但平均电价从每千瓦时 {h1:base/R3:price_mean|2} 元降到 {h1:base/R5:price_mean|2} 元，充电集中到了低价时段。里程成本多 {h1:base/R5 vs base/R3:km_cost_wan|2ci} 万元：调度里程从 {h1:base/R3:km_rebalance_wan|1} 万公里增加到 {h1:base/R5:km_rebalance_wan|1} 万公里，空驶里程占比从 {h1:base/R3:empty_km_share|pct1}% 升到 {h1:base/R5:empty_km_share|pct1}%。R5 的充电排队比 R3 长（平均 {h1:base/R5:queue_wait_mean_s|0} 秒对 {h1:base/R3:queue_wait_mean_s|0} 秒），这应当是把充电挤到低价时段的代价。',
    '<b>把对偶变量当作终端价值在标称场景里没有好处，时序差分的价值表是负面结果。</b>R6-LP 相对 R5 是 {h1:base/R6-LP vs base/R5:profit_adj_wan|2+ci} 万元，区间不含零，略差；平均等待长 {h1:base/R6-LP vs base/R5:wait_mean_s|1ci} 秒，电费多 {h1:base/R6-LP vs base/R5:energy_cost_wan|2ci} 万元。R6-TD 在三个种子上比 R5 少 {h1+h1td:base/R5 vs base/R6-TD:profit_adj_wan|1ci} 万元，占参考上界 {h1+h1td:base/R6-TD:ub_ratio|pct1}%，低于 R3，原因见"价值表的训练过程"一节。计算上，R5 一次 24 小时的运行在多任务并行时约需 {h1:base/R5:run_s|0} 秒，R3 约 {h1:base/R3:run_s|0} 秒，耗时的讨论见"规模与耗时"一节。',
  ],
  'h1-tight': [
    '<b>充电成为约束之后，阶梯上各级拉开了。</b>充电偏紧场景把桩数降到每车 0.04 个（共 240 个）、桩功率降到 60 千瓦、电池降到 45 千瓦时。占参考上界的比例从 R0 的 {h1:tight/R0:ub_ratio|pct1}% 依次升到 R2 的 {h1:tight/R2:ub_ratio|pct1}%、R3 的 {h1:tight/R3:ub_ratio|pct1}%、R4-H1 的 {h1:tight/R4-H1:ub_ratio|pct1}%、R5 的 {h1:tight/R5:ub_ratio|pct1}% 和 R6-LP 的 {h1:tight/R6-LP:ub_ratio|pct1}%。不看排队的 R0 和 R1，车到站之后平均要排 {h1:tight/R1:queue_wait_mean_s|0} 秒左右，两个多小时，完成率只有 {h1:tight/R1:service_rate|pct1}%。',
    '<b>在标称场景里没有用的三个机制，在这里都有用。</b>排队感知选站（R2 相对 R1）多 {h1:tight/R2 vs tight/R1:profit_adj_wan|1ci} 万元，完成率高 {h1:tight/R2 vs tight/R1:service_rate|pct1ci} 个百分点，平均排队降到 {h1:tight/R2:queue_wait_mean_s|0} 秒；标称场景下这一步是 {h1:base/R2 vs base/R1:profit_adj_wan|2+ci} 万元。电量感知规则一（R4-H1 相对 R3）多 {h1:tight/R4-H1 vs tight/R3:profit_adj_wan|2ci} 万元，平均排队从 {h1:tight/R3:queue_wait_mean_s|0} 秒降到 {h1:tight/R4-H1:queue_wait_mean_s|0} 秒：桩少的时候，趁有空桩提前充电能把充电需求在时间上摊开。把对偶变量作为终端价值（R6-LP 相对 R5）多 {h1:tight/R6-LP vs tight/R5:profit_adj_wan|2ci} 万元，完成率高 {h1:tight/R6-LP vs tight/R5:service_rate|pct2ci} 个百分点；标称场景下这一步是 {h1:base/R6-LP vs base/R5:profit_adj_wan|2+ci} 万元。文献基线 PK 比 R1 多 {h1:tight/PK vs tight/R1:profit_adj_wan|2ci} 万元，但比 R2 少 {h1:tight/R2 vs tight/PK:profit_adj_wan|2ci} 万元。规则二仍然是小幅的负值（{h1:tight/R4-H2 vs tight/R3:profit_adj_wan|2+ci} 万元）。',
    '<b>滚动规划仍然是最大的一步，它把充电提前到了夜间。</b>R5 相对 R3 多 {h1:tight/R5 vs tight/R3:profit_adj_wan|2ci} 万元，完成率高 {h1:tight/R5 vs tight/R3:service_rate|pct2ci} 个百分点，平均等待短 {h1:tight/R3 vs tight/R5:wait_mean_s|1ci} 秒。下面的日内曲线显示了做法上的差别：R3 的车到上午八点以后才开始充电，午后桩已接近占满，排队的车从午后一直增加到深夜；R5 在零点到六点之间就让一百多辆车充电，白天占用的桩比 R3 少，到傍晚才占满，排队集中在 18 点之后，这时需求已经回落。R5 的平均排队时长仍有 {h1:tight/R5:queue_wait_mean_s|0} 秒，R6-LP 是 {h1:tight/R6-LP:queue_wait_mean_s|0} 秒，桩数是硬约束，规划只能改变排队发生在什么时候。',
    '<b>时序差分的价值表在这个场景里比不调度还差。</b>R6-TD 在三个种子上占参考上界 {h1+h1td:tight/R6-TD:ub_ratio|pct1}%，低于 R0，比 R5 少 {h1+h1td:tight/R5 vs tight/R6-TD:profit_adj_wan|1ci} 万元；它的调度里程是 {h1+h1td:tight/R6-TD:km_rebalance_wan|1} 万公里，是 R5 的两倍多。原因的分析见"价值表的训练过程"一节。',
    '参考上界偏乐观，原理上又不是严格的上界，所以先检查有没有策略超过它。标称和充电偏紧两个场景、十个评估种子、除上界以外的全部运行里，占同种子参考上界的最大值是 {json:h1/ub-check.json:base.max_ratio|pct1}%（标称，{json:h1/ub-check.json:base.n|0} 次运行）和 {json:h1/ub-check.json:tight.max_ratio|pct1}%（充电偏紧，{json:h1/ub-check.json:tight.n|0} 次运行），没有一次超过。',
    '最好的策略与参考上界之间的差距，标称场景是 {h1:base/UB vs base/R5:profit_adj_wan|1ci} 万元（R5），充电偏紧场景是 {h1:tight/UB vs tight/R6-LP:profit_adj_wan|1ci} 万元（R6-LP）。把标称场景的差距按利润的三项拆开：车费收入只差 {h1:base/UB vs base/R5:revenue_wan|1ci} 万元，R5 的完成率已经是 {h1:base/R5:service_rate|pct1}%，这一项没有多少余地；电费差 {h1:base/R5 vs base/UB:energy_cost_wan|1ci} 万元；里程成本差 {h1:base/R5 vs base/UB:km_cost_wan|1ci} 万元，占了一半以上。里程成本这一项里有上界的乐观假设：上界把区内接驾的路程记为零，而 R5 每天实际有 {h1:base/R5:km_pickup_wan|1} 万公里的接驾里程。充电偏紧场景的差距更大，其中电费差 {h1:tight/R6-LP vs tight/UB:energy_cost_wan|1ci} 万元，上界假设桩全时可用、不计排队，在桩少的场景里这个假设离实际更远。',
    '因此“占参考上界 94%”不能读成“还有 6% 可以改进”。差距中有多少来自上界的乐观假设、多少是策略真正的损失，这组实验分不开；要分开需要一个更紧的上界（例如把区内接驾和排队计入的模型），本文没有做。',
  ],
  d1: [
    '<b>阶梯上每一级都有提升，而且在 10 个种子上都显著。</b>准时率从 D0 的 {d1:base/D0:on_time_rate|pct1}% 到 D5 的 {d1:base/D5:on_time_rate|pct1}%（上限 {d1:base/D5:on_time_rate_ideal|pct1}%）。逐级的配对差：D1 − D0 是 {d1:base/D1 vs base/D0:on_time_rate|pct1+ci} 个百分点，D2 − D1 是 {d1:base/D2 vs base/D1:on_time_rate|pct2+ci}，D3 − D2 是 {d1:base/D3 vs base/D2:on_time_rate|pct2+ci}，D4 − D3 是 {d1:base/D4 vs base/D3:on_time_rate|pct2+ci}，D5 − D4 是 {d1:base/D5 vs base/D4:on_time_rate|pct2+ci}。',
    '<b>最大的一步是"允许给手上有单的骑手加单"（D0 到 D1）。</b>D0 只派空闲骑手、一人一单，午高峰 12 点下单的订单有 {d1:base/D0:noon_late_share|pct1}% 超时，单均里程 {d1:base/D0:km_per_order|2} 公里；D1 降到 {d1:base/D1:noon_late_share|pct1}% 和 {d1:base/D1:km_per_order|2} 公里。之后各级加起来（D5 − D2）是 {d1:base/D5 vs base/D2:on_time_rate|pct2+ci} 个百分点。',
    '<b>推荐方案 D5 离上限还有 {d1:base/D5:gap_to_ideal|pct1} 个百分点，损失集中在午高峰。</b>12 点下单的订单仍有 {d1:base/D5:noon_late_share|pct1}% 超时（D2 是 {d1:base/D2:noon_late_share|pct1}%）。从 D4 到 D5 这个比例没有变化（{d1:base/D5 vs base/D4:noon_late_share|pct1+ci} 个百分点），空闲引导的收益来自午高峰以外的时段：午高峰没有空闲骑手可以引导。',
    '<b>空闲引导是拿里程换准时。</b>D5 相对 D4 单均里程多 {d1:base/D5 vs base/D4:km_per_order|3ci} 公里，准时率多 {d1:base/D5 vs base/D4:on_time_rate|pct2ci} 个百分点，配送时长均值少 {d1:base/D4 vs base/D5:duration_mean_s|0} 秒。',
  ],
  'd1-load': [
    '<b>负载越高，前瞻机制的收益越大。</b>6000 个骑手时 D5 相对 D2 的准时率多 {d1:base+delivery.riders=6000/D5 vs base+delivery.riders=6000/D2:on_time_rate|pct2ci} 个百分点，是标称场景（{d1:base/D5 vs base/D2:on_time_rate|pct2ci}）的两倍多。逐级：D3 − D2 是 {d1:base+delivery.riders=6000/D3 vs base+delivery.riders=6000/D2:on_time_rate|pct2+ci}，D4 − D3 是 {d1:base+delivery.riders=6000/D4 vs base+delivery.riders=6000/D3:on_time_rate|pct2+ci}，D5 − D4 是 {d1:base+delivery.riders=6000/D5 vs base+delivery.riders=6000/D4:on_time_rate|pct2+ci}。',
    '绝对水平仍然很低：D5 的准时率 {d1:base+delivery.riders=6000/D5:on_time_rate|pct1}%，12 点下单的订单 {d1:base+delivery.riders=6000/D5:noon_late_share|pct1}% 超时。这个负载下运力本身不够，派单算法只能减轻、不能消除。',
  ],
  d2: [
    '<b>负载越高，前瞻机制越有用。</b>前瞻机制的收益随负载升高而增大。D5 相对 D2 的准时率提升，在 6000 名骑手时是 {d2+d1:base+delivery.riders=6000/D5 vs base+delivery.riders=6000/D2:on_time_rate|pct2ci} 个百分点，7000 名时是 {d2+d1:base+delivery.riders=7000/D5 vs base+delivery.riders=7000/D2:on_time_rate|pct2ci}，8000 名时是 {d2+d1:base/D5 vs base/D2:on_time_rate|pct2ci}，9000 名时是 {d2+d1:base+delivery.riders=9000/D5 vs base+delivery.riders=9000/D2:on_time_rate|pct2ci}，10000 名时是 {d2+d1:base+delivery.riders=10000/D5 vs base+delivery.riders=10000/D2:on_time_rate|pct2ci}，五档都显著，幅度随骑手数单调下降。运力充裕时订单本来就容易准时，派单算法可以改进的余地小：10000 名骑手时 D5 的准时率是 {d2+d1:base+delivery.riders=10000/D5:on_time_rate|pct1}%，距上限只有 {d2+d1:base+delivery.riders=10000/D5:gap_to_ideal|pct1} 个百分点，D3 相对 D2 的差别（{d2+d1:base+delivery.riders=10000/D3 vs base+delivery.riders=10000/D2:on_time_rate|pct2+ci} 个百分点）已经不显著。',
    '<b>换算成运力：从 D2 换成 D5，接近于多一千名骑手。</b>把策略的差别换算成运力更直观。同一批种子上，用 D5 派 7000 名骑手，准时率比用 D2 派 8000 名骑手低 {d2+d1:base/D2 vs base+delivery.riders=7000/D5:on_time_rate|pct2ci} 个百分点；用 D5 派 8000 名比用 D2 派 9000 名低 {d2+d1:base+delivery.riders=9000/D2 vs base/D5:on_time_rate|pct2ci} 个百分点；用 D5 派 9000 名与用 D2 派 10000 名没有显著差别（{d2+d1:base+delivery.riders=9000/D5 vs base+delivery.riders=10000/D2:on_time_rate|pct2+ci} 个百分点）。也就是说，在这个负载范围内，从批量匹配换成推荐方案，效果接近于增加一千名骑手，略小于它。',
    '并单随负载变化的方向与预期一致：骑手越少，并单率越高。D3 的并单率在 6000 名骑手时是 {d2+d1:base+delivery.riders=6000/D3:bundle_rate|pct1}%，10000 名时降到 {d2+d1:base+delivery.riders=10000/D3:bundle_rate|pct1}%。空闲引导多出的里程在各档负载下相近，D5 相对 D4 的单均行驶距离在 6000 名骑手时多 {d2+d1:base+delivery.riders=6000/D5 vs base+delivery.riders=6000/D4:km_per_order|3ci} 公里，10000 名时多 {d2+d1:base+delivery.riders=10000/D5 vs base+delivery.riders=10000/D4:km_per_order|3ci} 公里。',
    '这张表各档都只用种子 1 到 5（6000 和 8000 两档取自主对比里相同的 5 个种子），所以数值与上面 10 个种子的均值略有不同。',
  ],
  h2: [
    '<b>滚动规划在每一档车队规模下都是最好的，规则类策略之间的排名在车多的两档有一处交换。</b>3600、4800 和 6000 辆时利润从低到高都是 R1、R3、R4-H1、R5。7200 和 8400 辆时 R4-H1 落到 R3 之下，利润差是 {h2+h1:base+ridehail.fleet=7200/R4-H1 vs base+ridehail.fleet=7200/R3:profit_adj_wan|2+ci} 和 {h2+h1:base+ridehail.fleet=8400/R4-H1 vs base+ridehail.fleet=8400/R3:profit_adj_wan|2+ci} 万元：车多的时候充电基本不排队（R3 的平均排队时长是 {h2+h1:base+ridehail.fleet=7200/R3:queue_wait_mean_s|1} 秒和 {h2+h1:base+ridehail.fleet=8400/R3:queue_wait_mean_s|1} 秒），规则一提前充电没有队可以避开。8400 辆时它比 R3 多充 {h2+h1:base+ridehail.fleet=8400/R4-H1 vs base+ridehail.fleet=8400/R3:charged_wan_kwh|1ci} 万千瓦时的电，这些电大部分留在了日终的电池里，折算之后不算亏；亏在多跑的去充电站的路上，里程成本多 {h2+h1:base+ridehail.fleet=8400/R4-H1 vs base+ridehail.fleet=8400/R3:km_cost_wan|2ci} 万元，乘客的平均等待还长了 {h2+h1:base+ridehail.fleet=8400/R4-H1 vs base+ridehail.fleet=8400/R3:wait_mean_s|1ci} 秒。车少的两档里规则一是正的，3600 和 4800 辆时分别是 {h2+h1:base+ridehail.fleet=3600/R4-H1 vs base+ridehail.fleet=3600/R3:profit_adj_wan|2+ci} 和 {h2+h1:base+ridehail.fleet=4800/R4-H1 vs base+ridehail.fleet=4800/R3:profit_adj_wan|2+ci} 万元，收益来自完成率，高 {h2+h1:base+ridehail.fleet=3600/R4-H1 vs base+ridehail.fleet=3600/R3:service_rate|pct2ci} 和 {h2+h1:base+ridehail.fleet=4800/R4-H1 vs base+ridehail.fleet=4800/R3:service_rate|pct2ci} 个百分点。缺口调度相对 R1 的收益在五档下都显著，从 3600 辆时的 {h2+h1:base+ridehail.fleet=3600/R3 vs base+ridehail.fleet=3600/R1:profit_adj_wan|2ci} 万元到 8400 辆时的 {h2+h1:base+ridehail.fleet=8400/R3 vs base+ridehail.fleet=8400/R1:profit_adj_wan|2ci} 万元。',
    '<b>车不够用的时候，滚动规划相对规则类策略的优势很小。</b>R5 相对 R3 的利润差，从 3600 辆到 8400 辆依次是 {h2+h1:base+ridehail.fleet=3600/R5 vs base+ridehail.fleet=3600/R3:profit_adj_wan|2+ci}、{h2+h1:base+ridehail.fleet=4800/R5 vs base+ridehail.fleet=4800/R3:profit_adj_wan|2+ci}、{h2+h1:base/R5 vs base/R3:profit_adj_wan|2+ci}、{h2+h1:base+ridehail.fleet=7200/R5 vs base+ridehail.fleet=7200/R3:profit_adj_wan|2+ci} 和 {h2+h1:base+ridehail.fleet=8400/R5 vs base+ridehail.fleet=8400/R3:profit_adj_wan|2+ci} 万元。3600 辆时 R5 的完成率只有 {h2+h1:base+ridehail.fleet=3600/R5:service_rate|pct1}%，比 R3 高 {h2+h1:base+ridehail.fleet=3600/R5 vs base+ridehail.fleet=3600/R3:service_rate|pct2ci} 个百分点；电费是 {h2+h1:base+ridehail.fleet=3600/R5:energy_cost_wan|2} 万元，与 R3 的 {h2+h1:base+ridehail.fleet=3600/R3:energy_cost_wan|2} 万元没有差别；它与 R4-H1 的利润差只有 {h2+h1:base+ridehail.fleet=3600/R5 vs base+ridehail.fleet=3600/R4-H1:profit_adj_wan|2+ci} 万元。这可以这样理解：车辆全天都不够用时，没有多余的车可以提前调往别处，也没有空档可以把充电挪到电价低的时段，规划能做的事情不多；R5 的调度里程在 3600 辆时是 {h2+h1:base+ridehail.fleet=3600/R5:km_rebalance_wan|1} 万公里，标称规模下是 {h2+h1:base/R5:km_rebalance_wan|1} 万公里。车队到 6000 辆以后，这个优势不再随规模增大。',
    '<b>多加车的收益递减，好的调度可以顶替相当数量的车。</b>R5 的利润随车队规模的变化，从 3600 辆起每加 1200 辆依次多 {h2+h1:base+ridehail.fleet=4800/R5 vs base+ridehail.fleet=3600/R5:profit_adj_wan|1ci}、{h2+h1:base/R5 vs base+ridehail.fleet=4800/R5:profit_adj_wan|1ci}、{h2+h1:base+ridehail.fleet=7200/R5 vs base/R5:profit_adj_wan|1ci} 和 {h2+h1:base+ridehail.fleet=8400/R5 vs base+ridehail.fleet=7200/R5:profit_adj_wan|1ci} 万元。本文的利润只扣电费和里程成本，没有车辆的购置和折旧，所以这组数字不能用来确定最合适的车队规模，只说明 6000 辆以后再加车，每天多挣的钱很有限。换一个读法：R5 用 4800 辆车的完成率是 {h2+h1:base+ridehail.fleet=4800/R5:service_rate|pct1}%，R3 用 8400 辆车是 {h2+h1:base+ridehail.fleet=8400/R3:service_rate|pct1}%，两者的配对差是 {h2+h1:base+ridehail.fleet=4800/R5 vs base+ridehail.fleet=8400/R3:service_rate|pct2+ci} 个百分点；R5 用 6000 辆车的利润比 R3 用 8400 辆车多 {h2+h1:base/R5 vs base+ridehail.fleet=8400/R3:profit_adj_wan|1ci} 万元。',
    '<b>这组实验的范围。</b>订单量不变，只改车队规模；充电桩总数按每车 0.1 个随车队规模变化，所以车少的几档桩也少，供需比和桩数是一起变的。策略的参数没有随车队规模重新选择。',
  ],
  h3: [
    '<b>规则类策略的结果几乎不随桩数变化。</b>每车桩数从 0.2 减到 0.03，R3 的利润依次是 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.2/R3:profit_adj_wan|1}、{h3+h1:base/R3:profit_adj_wan|1}、{h3+h1:base+ridehail.stations.ports_per_vehicle=0.05/R3:profit_adj_wan|1} 和 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.03/R3:profit_adj_wan|1} 万元，完成率从 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.2/R3:service_rate|pct1}% 变为 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.03/R3:service_rate|pct1}%。充电排队明显变长，R3 的平均排队时长在 0.2、0.05 和 0.03 三档分别是 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.2/R3:queue_wait_mean_s|0}、{h3+h1:base+ridehail.stations.ports_per_vehicle=0.05/R3:queue_wait_mean_s|0} 和 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.03/R3:queue_wait_mean_s|0} 秒，但没有反映到利润上。原因是阈值充电在一天之内用到的充电很少：标称场景下 R3 全天只有 {h3+h1:base/R3:charge_sessions|0} 次充电，不到每车一次，车队的平均电量从开始时的 {h3+h1:base/R3:soc_mean_start|pct0}% 降到日终的 {h3+h1:base/R3:soc_mean_end|pct0}%。也就是说，规则类策略的车队在这一天里主要靠初始电量运行，充电设施的紧张要到一天的后段才显现：每车 0.03 个桩时，日终还有 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.03/R3:queue_24h|0} 辆 R3 的车在站外排队，其余三档下这个数是零或接近零。利润指标按平均电价把电量的亏空折算成了电费，但没有计入把这些电补回来要占用的充电桩时间，也没有计入日终还在排队的车。因此“规则类策略对桩数不敏感”只在单日运行的意义上成立，连续多天运行时桩数的约束会更紧。',
    '<b>滚动规划的利润随桩数减少而下降，但在每一档都仍是最好的。</b>R5 相对标称桩数的利润配对差，0.03 时是 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.03/R5 vs base/R5:profit_adj_wan|2+ci} 万元，0.05 时是 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.05/R5 vs base/R5:profit_adj_wan|2+ci} 万元，0.2 时是 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.2/R5 vs base/R5:profit_adj_wan|2+ci} 万元。它相对 R3 的优势从 0.2 时的 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.2/R5 vs base+ridehail.stations.ports_per_vehicle=0.2/R3:profit_adj_wan|2ci} 万元缩小到 0.03 时的 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.03/R5 vs base+ridehail.stations.ports_per_vehicle=0.03/R3:profit_adj_wan|2ci} 万元。变化出在充电上：R5 的一部分收益来自在低价时段主动充电，这要占用充电桩。桩数从 0.2 减到 0.03，它全天的充电量从 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.2/R5:charged_wan_kwh|1} 万千瓦时减到 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.03/R5:charged_wan_kwh|1} 万千瓦时，电费相对 R3 的节省从 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.2/R3 vs base+ridehail.stations.ports_per_vehicle=0.2/R5:energy_cost_wan|2ci} 万元减到 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.03/R3 vs base+ridehail.stations.ports_per_vehicle=0.03/R5:energy_cost_wan|2ci} 万元；0.03 时平均排队 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.03/R5:queue_wait_mean_s|0} 秒，日终还有 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.03/R5:queue_24h|0} 辆车在站外排队（各种子之间相差很大）。完成率没有受影响，0.03 时仍是 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.03/R5:service_rate|pct1}%。',
    '<b>电量感知规则一在桩少的时候有用，桩多的时候没有用。</b>R4-H1 相对 R3 的利润差，每车 0.03、0.05、0.1 和 0.2 个桩时依次是 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.03/R4-H1 vs base+ridehail.stations.ports_per_vehicle=0.03/R3:profit_adj_wan|2+ci}、{h3+h1:base+ridehail.stations.ports_per_vehicle=0.05/R4-H1 vs base+ridehail.stations.ports_per_vehicle=0.05/R3:profit_adj_wan|2+ci}、{h3+h1:base/R4-H1 vs base/R3:profit_adj_wan|2+ci} 和 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.2/R4-H1 vs base+ridehail.stations.ports_per_vehicle=0.2/R3:profit_adj_wan|2+ci} 万元。规则一让电量不高的空闲车在附近有空桩时提前充电，把充电错开，0.03 时平均排队从 R3 的 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.03/R3:queue_wait_mean_s|0} 秒降到 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.03/R4-H1:queue_wait_mean_s|0} 秒。桩充裕时没有队可排，它只是多充了电，0.2 时电费比 R3 多 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.2/R4-H1 vs base+ridehail.stations.ports_per_vehicle=0.2/R3:energy_cost_wan|2ci} 万元，多出的电量留在了日终的电池里。这与主对比的结果一致：规则一在充电偏紧场景里的收益比标称场景大。',
    '<b>把桩集中到 20 个场站，结果与分布式布局几乎相同。</b>总桩数不变，场站式布局下的利润与标称布局相比，R3 的配对差是 {h3+h1:base+ridehail.stations.layout=depot,ridehail.stations.count=20/R3 vs base/R3:profit_adj_wan|2+ci} 万元，R5 是 {h3+h1:base+ridehail.stations.layout=depot,ridehail.stations.count=20/R5 vs base/R5:profit_adj_wan|2+ci} 万元；R5 相对 R3 的优势是 {h3+h1:base+ridehail.stations.layout=depot,ridehail.stations.count=20/R5 vs base+ridehail.stations.layout=depot,ridehail.stations.count=20/R3:profit_adj_wan|2ci} 万元，与标称布局下相同。集中之后每个站的桩多了，排队几乎消失（R3 的平均排队时长是 {h3+h1:base+ridehail.stations.layout=depot,ridehail.stations.count=20/R3:queue_wait_mean_s|1} 秒，R5 是 {h3+h1:base+ridehail.stations.layout=depot,ridehail.stations.count=20/R5:queue_wait_mean_s|1} 秒），代价是去充电站的路更远，R5 去充电的里程从 {h3+h1:base/R5:km_to_charger_wan|2} 万公里增加到 {h3+h1:base+ridehail.stations.layout=depot,ridehail.stations.count=20/R5:km_to_charger_wan|2} 万公里，两项大致相抵。规则一在场站式布局下没有收益（{h3+h1:base+ridehail.stations.layout=depot,ridehail.stations.count=20/R4-H1 vs base+ridehail.stations.layout=depot,ridehail.stations.count=20/R3:profit_adj_wan|2+ci} 万元），乘客的平均等待长 {h3+h1:base+ridehail.stations.layout=depot,ridehail.stations.count=20/R4-H1 vs base+ridehail.stations.layout=depot,ridehail.stations.count=20/R3:wait_mean_s|1ci} 秒，与电量感知规则的消融里场站式布局下规则一为负的结果一致。这里的场站是按最远点采样选址的，在全城分布得比较均匀；集中在城市一侧的布局没有试。',
    '<b>桩功率减半的效果与桩数减半相近。</b>桩功率为 60 千瓦的条件下，R3 的平均排队时长是 {h3+h1:base+ridehail.stations.kw=60,ridehail.vehicle.vehicle_max_kw=60/R3:queue_wait_mean_s|0} 秒；每车 0.05 个桩、功率为 120 千瓦的条件下是 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.05/R3:queue_wait_mean_s|0} 秒。R5 相对标称的利润配对差，前一种条件下是 {h3+h1:base+ridehail.stations.kw=60,ridehail.vehicle.vehicle_max_kw=60/R5 vs base/R5:profit_adj_wan|2+ci} 万元，后一种条件下是 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.05/R5 vs base/R5:profit_adj_wan|2+ci} 万元；规则一相对 R3 的收益分别是 {h3+h1:base+ridehail.stations.kw=60,ridehail.vehicle.vehicle_max_kw=60/R4-H1 vs base+ridehail.stations.kw=60,ridehail.vehicle.vehicle_max_kw=60/R3:profit_adj_wan|2+ci} 和 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.05/R4-H1 vs base+ridehail.stations.ports_per_vehicle=0.05/R3:profit_adj_wan|2+ci} 万元。两种改法都把充电设施的总供电能力减了一半，结果相近是合理的。',
    '<b>小结。</b>在试过的六种设施条件下，R5 都是利润最高的策略，R3 都显著高于 R2。R4-H1 与 R3 的先后取决于充电是否紧张：桩少或功率低时规则一为正，标称桩数下分不出，桩多或场站式布局下没有收益。充电越紧张，R5 相对规则类策略的优势越小，但在最紧的一档（每车 0.03 个桩）仍有 {h3+h1:base+ridehail.stations.ports_per_vehicle=0.03/R5 vs base+ridehail.stations.ports_per_vehicle=0.03/R4-H1:profit_adj_wan|2ci} 万元（相对 R4-H1）。主对比里充电偏紧场景下 R6-LP 好于 R5；这组实验没有包括 R6-LP，桩数减少到什么程度应当换用 R6-LP，这里回答不了。',
  ],
  h4: [
    '<b>规则一在分布式布局下略有好处，在场站式布局下是负收益。</b>规则一让电量不高的空闲车趁附近有空桩时提前充电。四种条件下它每天都多出五六千次充电（30 千瓦时分布式下多 {h4:base+ridehail.vehicle.battery_kwh=30/R4-H1 vs base+ridehail.vehicle.battery_kwh=30/R3:charge_sessions|0} 次），充电排队基本消失（45 千瓦时分布式下平均排队从 {h4:base+ridehail.vehicle.battery_kwh=45/R3:queue_wait_mean_s|1} 秒降到 {h4:base+ridehail.vehicle.battery_kwh=45/R4-H1:queue_wait_mean_s|1} 秒），平均电价每千瓦时低 0.06 到 0.13 元。代价是去充电站的里程和乘客的等待：分布式布局下去站里程每天多 {h4:base+ridehail.vehicle.battery_kwh=30/R4-H1 vs base+ridehail.vehicle.battery_kwh=30/R3:km_to_charger_wan|1} 万公里，场站式布局下多 {h4:base+ridehail.vehicle.battery_kwh=30,ridehail.stations.layout=depot,ridehail.stations.count=20/R4-H1 vs base+ridehail.vehicle.battery_kwh=30,ridehail.stations.layout=depot,ridehail.stations.count=20/R3:km_to_charger_wan|1} 万公里；乘客平均等待在分布式下长 {h4:base+ridehail.vehicle.battery_kwh=30/R4-H1 vs base+ridehail.vehicle.battery_kwh=30/R3:wait_mean_s|1ci} 秒，在场站式下长 {h4:base+ridehail.vehicle.battery_kwh=30,ridehail.stations.layout=depot,ridehail.stations.count=20/R4-H1 vs base+ridehail.vehicle.battery_kwh=30,ridehail.stations.layout=depot,ridehail.stations.count=20/R3:wait_mean_s|1ci} 秒。两边相抵，规则一相对 R3 的利润差在分布式布局下是 {h4:base+ridehail.vehicle.battery_kwh=30/R4-H1 vs base+ridehail.vehicle.battery_kwh=30/R3:profit_adj_wan|2+ci} 万元（30 千瓦时，不显著）和 {h4:base+ridehail.vehicle.battery_kwh=45/R4-H1 vs base+ridehail.vehicle.battery_kwh=45/R3:profit_adj_wan|2+ci} 万元（45 千瓦时，显著），在场站式布局下是 {h4:base+ridehail.vehicle.battery_kwh=30,ridehail.stations.layout=depot,ridehail.stations.count=20/R4-H1 vs base+ridehail.vehicle.battery_kwh=30,ridehail.stations.layout=depot,ridehail.stations.count=20/R3:profit_adj_wan|2+ci} 万元（30 千瓦时，显著为负）和 {h4:base+ridehail.vehicle.battery_kwh=45,ridehail.stations.layout=depot,ridehail.stations.count=20/R4-H1 vs base+ridehail.vehicle.battery_kwh=45,ridehail.stations.layout=depot,ridehail.stations.count=20/R3:profit_adj_wan|2+ci} 万元（45 千瓦时，不显著）。也就是说，站点离得近时提前充电大致不亏，全城只有 20 个场站时，多跑的路超过了省下的电费。',
    '<b>规则二基本没有作用。</b>规则二不把低电量的车调往离充电站远的分区。它相对 R3 的利润差依次是 {h4:base+ridehail.vehicle.battery_kwh=30/R4-H2 vs base+ridehail.vehicle.battery_kwh=30/R3:profit_adj_wan|2+ci}、{h4:base+ridehail.vehicle.battery_kwh=45/R4-H2 vs base+ridehail.vehicle.battery_kwh=45/R3:profit_adj_wan|2+ci}、{h4:base+ridehail.vehicle.battery_kwh=30,ridehail.stations.layout=depot,ridehail.stations.count=20/R4-H2 vs base+ridehail.vehicle.battery_kwh=30,ridehail.stations.layout=depot,ridehail.stations.count=20/R3:profit_adj_wan|2+ci} 和 {h4:base+ridehail.vehicle.battery_kwh=45,ridehail.stations.layout=depot,ridehail.stations.count=20/R4-H2 vs base+ridehail.vehicle.battery_kwh=45,ridehail.stations.layout=depot,ridehail.stations.count=20/R3:profit_adj_wan|2+ci} 万元（顺序同表），两个 30 千瓦时的条件下区间不含零，但幅度只有利润的千分之一左右。45 千瓦时分布式下它使充电排队变长（{h4:base+ridehail.vehicle.battery_kwh=45/R4-H2 vs base+ridehail.vehicle.battery_kwh=45/R3:queue_wait_mean_s|1+ci} 秒），原因没有进一步查。',
    '<b>两条规则合用时跟着规则一走，电量感知规则在这里带来的利润变化不超过百分之一。</b>R4 相对 R3 的利润差依次是 {h4:base+ridehail.vehicle.battery_kwh=30/R4 vs base+ridehail.vehicle.battery_kwh=30/R3:profit_adj_wan|2+ci}、{h4:base+ridehail.vehicle.battery_kwh=45/R4 vs base+ridehail.vehicle.battery_kwh=45/R3:profit_adj_wan|2+ci}、{h4:base+ridehail.vehicle.battery_kwh=30,ridehail.stations.layout=depot,ridehail.stations.count=20/R4 vs base+ridehail.vehicle.battery_kwh=30,ridehail.stations.layout=depot,ridehail.stations.count=20/R3:profit_adj_wan|2+ci} 和 {h4:base+ridehail.vehicle.battery_kwh=45,ridehail.stations.layout=depot,ridehail.stations.count=20/R4 vs base+ridehail.vehicle.battery_kwh=45,ridehail.stations.layout=depot,ridehail.stations.count=20/R3:profit_adj_wan|2+ci} 万元，方向和大小都与只用规则一时接近。四种条件下 R3 的利润在 {h4:base+ridehail.vehicle.battery_kwh=30/R3:profit_adj_wan|0} 到 {h4:base+ridehail.vehicle.battery_kwh=45,ridehail.stations.layout=depot,ridehail.stations.count=20/R3:profit_adj_wan|0} 万元之间，最好的情况（45 千瓦时分布式的规则一）多出的也只有约 0.6%。设计时的预期是电池越小、充电站越远，电量感知规则越有用；实验的结果相反，场站式布局下规则一是负收益。这里的规则用的是固定的电量门槛（0.5 和 0.4）和以到站路程代替的电量敏感度，结论只对这种实现成立，不能推到 Afèche 等（2026）的原始策略上。',
  ],
  h5: [
    '<b>四个策略的利润排名在五种需求假设下都不变。</b>利润从低到高都是 R1、R3、R4-H1、R5。R5 相对 R3 的利润差，潮汐 0.5 倍时是 {h5+h1:base+demand.patch.ridehail.tidal=0.5/R5 vs base+demand.patch.ridehail.tidal=0.5/R3:profit_adj_wan|2+ci} 万元，标称是 {h5+h1:base/R5 vs base/R3:profit_adj_wan|2+ci} 万元，潮汐 1.5 倍时是 {h5+h1:base+demand.patch.ridehail.tidal=1.5/R5 vs base+demand.patch.ridehail.tidal=1.5/R3:profit_adj_wan|2+ci} 万元，分区波动 0.15 时是 {h5+h1:base+demand.patch.ridehail.zone_noise_cv=0.15/R5 vs base+demand.patch.ridehail.zone_noise_cv=0.15/R3:profit_adj_wan|2+ci} 万元，分区波动 0.6 时是 {h5+h1:base+demand.patch.ridehail.zone_noise_cv=0.6/R5 vs base+demand.patch.ridehail.zone_noise_cv=0.6/R3:profit_adj_wan|2+ci} 万元。五个区间互相重叠，看不出前瞻的优势随这两个参数有规律地变化。R5 的完成率在五种假设下都不低于 {h5+h1:base+demand.patch.ridehail.tidal=1.5/R5:service_rate|pct1}%。',
    '<b>潮汐越强，调度的作用越大。</b>没有调度的 R1，完成率从潮汐 0.5 倍时的 {h5+h1:base+demand.patch.ridehail.tidal=0.5/R1:service_rate|pct1}% 降到 1.5 倍时的 {h5+h1:base+demand.patch.ridehail.tidal=1.5/R1:service_rate|pct1}%，平均等待从 {h5+h1:base+demand.patch.ridehail.tidal=0.5/R1:wait_mean_s|0} 秒升到 {h5+h1:base+demand.patch.ridehail.tidal=1.5/R1:wait_mean_s|0} 秒。缺口调度（R3）相对 R1 的利润差随潮汐强度增大，三档依次是 {h5+h1:base+demand.patch.ridehail.tidal=0.5/R3 vs base+demand.patch.ridehail.tidal=0.5/R1:profit_adj_wan|2+ci}、{h5+h1:base/R3 vs base/R1:profit_adj_wan|2+ci} 和 {h5+h1:base+demand.patch.ridehail.tidal=1.5/R3 vs base+demand.patch.ridehail.tidal=1.5/R1:profit_adj_wan|2+ci} 万元；它每天的调度里程也从 {h5+h1:base+demand.patch.ridehail.tidal=0.5/R3:km_rebalance_wan|1} 万公里增加到 {h5+h1:base+demand.patch.ridehail.tidal=1.5/R3:km_rebalance_wan|1} 万公里。R5 的调度里程同样随潮汐增加（{h5+h1:base+demand.patch.ridehail.tidal=0.5/R5:km_rebalance_wan|1} 到 {h5+h1:base+demand.patch.ridehail.tidal=1.5/R5:km_rebalance_wan|1} 万公里），但它相对 R3 的利润差没有跟着变大。潮汐减半时前瞻的优势并没有缩小，说明这部分优势主要不是靠潮汐得来的；这与机制消融里“只管充电”一项就占了 R5 相对 R3 的利润差的一半左右是一致的。',
    '<b>分区波动的大小对策略之间的差别没有可见的影响。</b>分区随机因子的变异系数从 0.15 加到 0.6，R3 相对 R1 的利润差是 {h5+h1:base+demand.patch.ridehail.zone_noise_cv=0.15/R3 vs base+demand.patch.ridehail.zone_noise_cv=0.15/R1:profit_adj_wan|2+ci} 和 {h5+h1:base+demand.patch.ridehail.zone_noise_cv=0.6/R3 vs base+demand.patch.ridehail.zone_noise_cv=0.6/R1:profit_adj_wan|2+ci} 万元，R5 相对 R3 的利润差见本小节第一段，都没有可以分辨的变化。波动加大后，R5 的利润在同一批种子上的配对差是 {h5+h1:base+demand.patch.ridehail.zone_noise_cv=0.6/R5 vs base+demand.patch.ridehail.zone_noise_cv=0.15/R5:profit_adj_wan|2+ci} 万元，平均等待的配对差是 {h5+h1:base+demand.patch.ridehail.zone_noise_cv=0.6/R5 vs base+demand.patch.ridehail.zone_noise_cv=0.15/R5:wait_mean_s|1+ci} 秒；没有规划的 R1 平均等待几乎不变（{h5+h1:base+demand.patch.ridehail.zone_noise_cv=0.15/R1:wait_mean_s|0} 秒和 {h5+h1:base+demand.patch.ridehail.zone_noise_cv=0.6/R1:wait_mean_s|0} 秒）。当天各分区的单量偏离历史均值越多，按历史均值做的规划越不贴合，这在 R5 上表现为等待变长，利润上的差别在 5 个种子下还分辨不出来。',
    '<b>电量感知规则一的收益在各种假设下都不到 2 万元。</b>R4-H1 相对 R3 的利润差依次是 {h5+h1:base+demand.patch.ridehail.tidal=0.5/R4-H1 vs base+demand.patch.ridehail.tidal=0.5/R3:profit_adj_wan|2+ci}、{h5+h1:base/R4-H1 vs base/R3:profit_adj_wan|2+ci}、{h5+h1:base+demand.patch.ridehail.tidal=1.5/R4-H1 vs base+demand.patch.ridehail.tidal=1.5/R3:profit_adj_wan|2+ci}、{h5+h1:base+demand.patch.ridehail.zone_noise_cv=0.15/R4-H1 vs base+demand.patch.ridehail.zone_noise_cv=0.15/R3:profit_adj_wan|2+ci} 和 {h5+h1:base+demand.patch.ridehail.zone_noise_cv=0.6/R4-H1 vs base+demand.patch.ridehail.zone_noise_cv=0.6/R3:profit_adj_wan|2+ci} 万元（顺序同上）。只有标称假设下的区间含零，那里用的是 5 个种子；主对比 10 个种子下是 {h1:base/R4-H1 vs base/R3:profit_adj_wan|2+ci} 万元。',
    '<b>这组实验的范围。</b>每种假设下，策略使用的历史样本是用同一组改过的需求参数在训练种子上生成的，所以策略拿到的预测没有系统偏差。这组实验回答的是“需求规律换一种，排名是否保持”，没有回答“预测与实际不符时会怎样”；后一个问题（预测误差）没有做实验。两个参数是一次改一个，没有同时改。',
  ],
  h6: [
    '<b>换成单一电价后，滚动规划相对 R3 的优势从十六万元降到六万元。</b>R5 相对 R3 的利润差，分时电价下是 {h6+h1:base/R5 vs base/R3:profit_adj_wan|2+ci} 万元，单一电价下是 {h6+h1:base+ridehail.vehicle.price_by_hour=[0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7]/R5 vs base+ridehail.vehicle.price_by_hour=[0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7]/R3:profit_adj_wan|2+ci} 万元。两者之差可以看作“把充电挪到电价低的时段”的贡献，占标称场景下这一优势的一多半。分时电价下 R5 买电的平均价格是每千瓦时 {h6+h1:base/R5:price_mean|2} 元，R3 是 {h6+h1:base/R3:price_mean|2} 元；单一电价下没有时段可挑，R5 的电费反而比 R3 多 {h6+h1:base+ridehail.vehicle.price_by_hour=[0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7]/R5 vs base+ridehail.vehicle.price_by_hour=[0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7]/R3:energy_cost_wan|2ci} 万元，因为它多充了 {h6+h1:base+ridehail.vehicle.price_by_hour=[0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7]/R5 vs base+ridehail.vehicle.price_by_hour=[0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7]/R3:charged_wan_kwh|1ci} 万千瓦时的电。剩下的优势来自服务水平：单一电价下 R5 的完成率仍比 R3 高 {h6+h1:base+ridehail.vehicle.price_by_hour=[0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7]/R5 vs base+ridehail.vehicle.price_by_hour=[0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7]/R3:service_rate|pct2ci} 个百分点，平均等待短 {h6+h1:base+ridehail.vehicle.price_by_hour=[0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7]/R3 vs base+ridehail.vehicle.price_by_hour=[0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7]/R5:wait_mean_s|0ci} 秒。',
    '<b>规则类策略不看电价，分时电价对它们只是成本。</b>R3 和 R4-H1 的决策里没有电价，两种电价下它们的行为逐单相同，完成率、等待和充电量都不变，变的只有电费。R3 在分时电价下的电费比单一电价下多 {h6+h1:base/R3 vs base+ridehail.vehicle.price_by_hour=[0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7]/R3:energy_cost_wan|2ci} 万元：阈值充电发生在电量降到门槛的时候，按它买电的平均价格（{h6+h1:base/R3:price_mean|2} 元，高于全天的均价 0.7 元）推算，其中一多半落在每千瓦时 1.12 元的高价时段。规则一把一部分充电提前，分时电价下平均价格降到 {h6+h1:base/R4-H1:price_mean|2} 元；单一电价下没有这项好处，它相对 R3 的利润差是 {h6+h1:base+ridehail.vehicle.price_by_hour=[0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7]/R4-H1 vs base+ridehail.vehicle.price_by_hour=[0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7]/R3:profit_adj_wan|2+ci} 万元（分时电价下是 {h6+h1:base/R4-H1 vs base/R3:profit_adj_wan|2+ci} 万元）。',
    '<b>单一电价下滚动规划自己的表现也略有变化，原因没有分析。</b>R5 在单一电价下的完成率比分时电价下低 {h6+h1:base/R5 vs base+ridehail.vehicle.price_by_hour=[0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7]/R5:service_rate|pct2ci} 个百分点，平均等待长 {h6+h1:base+ridehail.vehicle.price_by_hour=[0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7]/R5 vs base/R5:wait_mean_s|1ci} 秒，调度里程少 {h6+h1:base/R5 vs base+ridehail.vehicle.price_by_hour=[0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7]/R5:km_rebalance_wan|1ci} 万公里。R6-LP 相对 R5 的利润差在单一电价下是 {h6+h1:base+ridehail.vehicle.price_by_hour=[0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7]/R6-LP vs base+ridehail.vehicle.price_by_hour=[0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7,0.7]/R5:profit_adj_wan|2+ci} 万元，分时电价下是 {h6+h1:base/R6-LP vs base/R5:profit_adj_wan|2+ci} 万元，符号相反。电价进入线性规划的目标函数，电价一变，规划给出的调度流量和充电流量都会跟着变，上面两处差别应当由此而来；具体的机制没有做进一步的诊断。',
    '<b>这组实验的范围。</b>单一电价取 0.7 元，等于标称分时电价按小时的平均值。只试了这一种电价结构，峰谷差更大或更小时“挪充电”的贡献会相应变化。历史样本和策略参数没有变。',
  ],
  h7: [
    '<b>规则类策略的耗时随规模增加，标称规模下不到一分钟。</b>车队从 500 辆到 6000 辆，R1 模拟一天的时间依次是 {h7+h7solo:base+ridehail.fleet=500,demand.scale=0.0833,ridehail.stations.count=10/R1:run_s|0}、{h7+h7solo:base+ridehail.fleet=1500,demand.scale=0.25,ridehail.stations.count=30/R1:run_s|0}、{h7+h7solo:base+ridehail.fleet=3000,demand.scale=0.5,ridehail.stations.count=60/R1:run_s|0} 和 {h7+h7solo:base/R1:run_s|0} 秒，R3 是 {h7+h7solo:base+ridehail.fleet=500,demand.scale=0.0833,ridehail.stations.count=10/R3:run_s|0}、{h7+h7solo:base+ridehail.fleet=1500,demand.scale=0.25,ridehail.stations.count=30/R3:run_s|0}、{h7+h7solo:base+ridehail.fleet=3000,demand.scale=0.5,ridehail.stations.count=60/R3:run_s|0} 和 {h7+h7solo:base/R3:run_s|0} 秒。内核是事件驱动的，事件数和寻路的次数都随订单量增加，耗时跟着增加。',
    '<b>滚动规划的耗时主要由线性规划决定，随规模变化不大。</b>R5 在四档规模下的运行时间是 {h7+h7solo:base+ridehail.fleet=500,demand.scale=0.0833,ridehail.stations.count=10/R5:run_s|0}、{h7+h7solo:base+ridehail.fleet=1500,demand.scale=0.25,ridehail.stations.count=30/R5:run_s|0}、{h7+h7solo:base+ridehail.fleet=3000,demand.scale=0.5,ridehail.stations.count=60/R5:run_s|0} 和 {h7+h7solo:base/R5:run_s|0} 秒。线性规划每天求解的次数与规模无关（{json:h7solo/base-R5-s1/timing.json:diag.lpSolves|0} 次），模型的大小取决于粗分区数、电量档数和有订单的起讫对数，不取决于车辆数：约束从 500 辆时的 {json:h7/base-R5-s1-ridehail.fleet=500_demand.scale=0.0833_ridehail.stations.count=10/timing.json:diag.lpRows|0} 行、{json:h7/base-R5-s1-ridehail.fleet=500_demand.scale=0.0833_ridehail.stations.count=10/timing.json:diag.lpCols|0} 列增加到 6000 辆时的 {json:h7solo/base-R5-s1/timing.json:diag.lpRows|0} 行、{json:h7solo/base-R5-s1/timing.json:diag.lpCols|0} 列，规模小的时候有订单的起讫对少一些，模型也小一些。所以把车队缩小到十二分之一，R5 的运行时间只减少了不到一半。反过来看，车队再扩大，R5 的耗时也不会成比例地增加。',
    '<b>标称规模下单独运行，滚动规划用默认参数是九分钟，提速变体在五分钟以内。</b>标称场景种子 1 的 R5 单独运行时，仿真本身用了 {json:h7solo/solo-check.json:R5.solo_run_s|0} 秒；批量实验中多个进程并行时，同一次运行用了 {json:h7solo/solo-check.json:R5.sweep_run_s|0} 秒，是单独运行的 {json:h7solo/solo-check.json:R5.sweep_over_solo|1} 倍；R1 是 {json:h7solo/solo-check.json:R1.sweep_over_solo|1} 倍，R3 是 {json:h7solo/solo-check.json:R3.sweep_over_solo|1} 倍。本报告其他各表里的运行耗时都是并行负载下的数字，比单独运行时长；并行的进程数各份清单不同，倍数也不完全一样。R5 的提速变体（终点分布的截断收紧到 0.9，时域 1.5 小时）单独运行用了 {json:h7solo/solo-check.json:R5_fast.solo_run_s|0} 秒，在 5 分钟以内。',
    '<b>小规模下的服务指标不能与标称规模直接比较。</b>订单量和车队同比例缩小之后，订单和车辆在空间上都变稀，接驾的路程变长。R5 的平均等待在 500 辆时是 {h7+h7solo:base+ridehail.fleet=500,demand.scale=0.0833,ridehail.stations.count=10/R5:wait_mean_s|0} 秒，6000 辆时是 {h7+h7solo:base/R5:wait_mean_s|0} 秒；完成率分别是 {h7+h7solo:base+ridehail.fleet=500,demand.scale=0.0833,ridehail.stations.count=10/R5:service_rate|pct1}% 和 {h7+h7solo:base/R5:service_rate|pct1}%。这是规模本身的效应，不是策略的差别。文献里几十到几百辆车的算例得到的等待时间和完成率，不能直接搬到几千辆车的规模上。这组实验每档只有一个种子，不作统计比较。',
  ],
  h8: [
    '<b>匹配周期在 5 到 30 秒之间对结果的影响很小。</b>周期从 5 秒加到 30 秒，R1 的平均等待从 {h8+h1:base/R1@interval=5:wait_mean_s|1} 秒变为 {h8+h1:base/R1@interval=30:wait_mean_s|1} 秒，R3 从 {h8+h1:base/R3@interval=5:wait_mean_s|1} 秒变为 {h8+h1:base/R3@interval=30:wait_mean_s|1} 秒，同一批种子上的配对差分别是 {h8+h1:base/R1@interval=30 vs base/R1@interval=5:wait_mean_s|1+ci} 秒和 {h8+h1:base/R3@interval=30 vs base/R3@interval=5:wait_mean_s|1+ci} 秒。完成率没有可以分辨的变化（R3 在 5 秒和 30 秒两档下分别是 {h8+h1:base/R3@interval=5:service_rate|pct1}% 和 {h8+h1:base/R3@interval=30:service_rate|pct1}%）。周期变长时接驾里程略有减少，R1 的 30 秒相对标称的 10 秒每天少 {h8+h1:base/R1 vs base/R1@interval=30:km_pickup_wan|2ci} 万公里，利润相应多 {h8+h1:base/R1@interval=30 vs base/R1:profit_adj_wan|2ci} 万元，不到利润的千分之二。',
    '<b>较长的窗口换来了更好的匹配，抵消了一半左右的等待。</b>订单在窗口里平均要多等半个周期，30 秒的周期比 5 秒的周期应该多等 12.5 秒，实际只多了五秒左右。差出来的部分来自匹配质量：窗口越长，一轮里可以选择的车和订单越多，接驾路程越短。两种效应方向相反、大小接近，所以在这个范围内匹配周期不是敏感的参数，标称值 10 秒没有调整的必要。这个结论是在标称的供需水平下得到的，没有在车辆更紧缺的场景里重复。',
  ],
  habl: [
    '<b>充电和调度两项流量各自都有贡献，合在一起大于两项之和。</b>只执行规划给出的充电流量、调度沿用 R3 的规则时，利润比 R3 多 {habl+h1:base/R5@lp_moves=false vs base/R3:profit_adj_wan|2ci} 万元：完成率与 R3 相同（{habl+h1:base/R5@lp_moves=false:service_rate|pct1}%），收益全部来自电费，比 R3 少 {habl+h1:base/R3 vs base/R5@lp_moves=false:energy_cost_wan|2ci} 万元。只执行调度流量、充电沿用 R3 的规则时，完成率升到 {habl+h1:base/R5@lp_charges=false:service_rate|pct1}%，利润却只比 R3 多 {habl+h1:base/R5@lp_charges=false vs base/R3:profit_adj_wan|2ci} 万元：多跑的里程要多充电，而规则式的充电不挑时段，电费比 R3 还多 {habl+h1:base/R5@lp_charges=false vs base/R3:energy_cost_wan|2ci} 万元，充电排队也更长（平均 {habl+h1:base/R5@lp_charges=false:queue_wait_mean_s|0} 秒）。两项单独的收益之和明显小于两项一起执行的收益，后者是 {habl+h1:base/R5 vs base/R3:profit_adj_wan|2ci} 万元。调度带来的额外充电需求要靠充电规划安排到便宜的时段才划算，这正是把两项决策放进同一个模型的理由。',
    '<b>提速变体用很小的利润损失换来两倍多的速度。</b>把终点分布的截断从累计份额 0.98 收紧到 0.9、时域从 2 小时缩短到 1.5 小时，一次运行的时间从 {habl+h1:base/R5:run_s|0} 秒降到 {habl+h1:base/R5@mix_mass=0.9,lp_horizon=5400:run_s|0} 秒（并行负载下的数字；单独运行时分别是 {json:h7solo/solo-check.json:R5.solo_run_s|0} 秒和 {json:h7solo/solo-check.json:R5_fast.solo_run_s|0} 秒），利润的变化是 {habl+h1:base/R5@mix_mass=0.9,lp_horizon=5400 vs base/R5:profit_adj_wan|2+ci} 万元，占参考上界的比例从 {habl+h1:base/R5:ub_ratio|pct1}% 变为 {habl+h1:base/R5@mix_mass=0.9,lp_horizon=5400:ub_ratio|pct1}%，平均等待长 {habl+h1:base/R5@mix_mass=0.9,lp_horizon=5400 vs base/R5:wait_mean_s|1ci} 秒。三个种子下利润差的区间刚好不含零，损失不到利润的千分之四。需要大批量运行或更短规划周期的场合可以用这个变体。',
    '<b>价值表进不进匹配，对利润几乎没有影响。</b>R6-LP 把价值表从匹配边权里拿掉、只保留它作规划终端，利润的变化是 {habl+h1:base/R6-LP@value_in_matching=false vs base/R6-LP:profit_adj_wan|2+ci} 万元，平均等待反而短 {habl+h1:base/R6-LP vs base/R6-LP@value_in_matching=false:wait_mean_s|1ci} 秒。也就是说，在标称场景里按终点价值挑单没有带来收益，只是让一部分乘客多等了一会儿；R6-LP 相对 R5 的差别主要来自规划终端。这组消融只在标称场景做了，R6-LP 真正有优势的充电偏紧场景没有做同样的拆分。',
  ],
  d3: [
    '<b>雨天的准时率低得多，上限也跟着降低。</b>骑行变慢而承诺时长的算法不变，与策略无关的准时率上限从 {d3+d1:base/D5:on_time_rate_ideal|pct1}% 降到 {d3+d1:base+travel.bike_ratio=0.7,delivery.demand_scale=1.2/D5:on_time_rate_ideal|pct1}%。各策略的准时率降得更多：D2 从 {d3+d1:base/D2:on_time_rate|pct1}% 降到 {d3+d1:base+travel.bike_ratio=0.7,delivery.demand_scale=1.2/D2:on_time_rate|pct1}%，D5 从 {d3+d1:base/D5:on_time_rate|pct1}% 降到 {d3+d1:base+travel.bike_ratio=0.7,delivery.demand_scale=1.2/D5:on_time_rate|pct1}%，D5 距上限还有 {d3+d1:base+travel.bike_ratio=0.7,delivery.demand_scale=1.2/D5:gap_to_ideal|pct1} 个百分点。12 点下单的订单在雨天有七成左右或更多超时（D5 是 {d3+d1:base+travel.bike_ratio=0.7,delivery.demand_scale=1.2/D5:noon_late_share|pct1}%），平均超时从标称场景的一分多钟增加到四分钟以上（D5 是 {d3+d1:base+travel.bike_ratio=0.7,delivery.demand_scale=1.2/D5:late_mean_s|0} 秒）。订单多了两成、每一单又要骑更久，8000 名骑手在午高峰明显不够用，派单算法只能补回缺口的一小部分。',
    '<b>前瞻机制的收益在雨天更大，阶梯上每一级都显著。</b>D5 相对 D2 的准时率提升在雨天是 {d3+d1:base+travel.bike_ratio=0.7,delivery.demand_scale=1.2/D5 vs base+travel.bike_ratio=0.7,delivery.demand_scale=1.2/D2:on_time_rate|pct2ci} 个百分点，标称场景是 {d3+d1:base/D5 vs base/D2:on_time_rate|pct2ci} 个百分点。分到各级，雨天 D3 相对 D2 是 {d3+d1:base+travel.bike_ratio=0.7,delivery.demand_scale=1.2/D3 vs base+travel.bike_ratio=0.7,delivery.demand_scale=1.2/D2:on_time_rate|pct2+ci}，D4 相对 D3 是 {d3+d1:base+travel.bike_ratio=0.7,delivery.demand_scale=1.2/D4 vs base+travel.bike_ratio=0.7,delivery.demand_scale=1.2/D3:on_time_rate|pct2+ci}，D5 相对 D4 是 {d3+d1:base+travel.bike_ratio=0.7,delivery.demand_scale=1.2/D5 vs base+travel.bike_ratio=0.7,delivery.demand_scale=1.2/D4:on_time_rate|pct2+ci} 个百分点，都比标称场景下的对应数字大（依次是 {d3+d1:base/D3 vs base/D2:on_time_rate|pct2+ci}、{d3+d1:base/D4 vs base/D3:on_time_rate|pct2+ci} 和 {d3+d1:base/D5 vs base/D4:on_time_rate|pct2+ci}）。这与负载实验的结论一致：运力越紧，派单方式的差别越大。雨天的并单也明显增多，D3 的并单率从 {d3+d1:base/D3:bundle_rate|pct1}% 升到 {d3+d1:base+travel.bike_ratio=0.7,delivery.demand_scale=1.2/D3:bundle_rate|pct1}%，单均行驶距离比 D2 少 {d3+d1:base+travel.bike_ratio=0.7,delivery.demand_scale=1.2/D2 vs base+travel.bike_ratio=0.7,delivery.demand_scale=1.2/D3:km_per_order|2ci} 公里。',
    '<b>这个场景的两点局限。</b>雨天是全天的：场景文件不支持只在某个时段降低车速。另外，模型里的承诺时长和骑手在线人数都没有随下雨变化，实际运营中这两项都可能随天气调整。所以这里的准时率绝对值偏悲观，可以用的是策略之间的差别。',
  ],
  d4: [
    '<b>噪声越大，上限越低，离上限也越远。</b>出餐噪声的变异系数从 0.3 升到 0.9，与策略无关的准时率上限从 {d4+d1:base+demand.patch.delivery.prep_noise_cv=0.3/D5:on_time_rate_ideal|pct1}% 降到 {d4+d1:base+demand.patch.delivery.prep_noise_cv=0.9/D5:on_time_rate_ideal|pct1}%，D5 的准时率从 {d4+d1:base+demand.patch.delivery.prep_noise_cv=0.3/D5:on_time_rate|pct1}% 降到 {d4+d1:base+demand.patch.delivery.prep_noise_cv=0.9/D5:on_time_rate|pct1}%。准时率的下降比上限的下降更多：D5 距上限的差距在三档噪声下依次是 {d4+d1:base+demand.patch.delivery.prep_noise_cv=0.3/D5:gap_to_ideal|pct1}、{d4+d1:base/D5:gap_to_ideal|pct1} 和 {d4+d1:base+demand.patch.delivery.prep_noise_cv=0.9/D5:gap_to_ideal|pct1} 个百分点。可能的解释是，出餐不确定性除了让一部分订单注定超时以外，还使骑手在店里等餐，间接占用了运力；这里没有另做实验把两种效应分开。',
    '<b>排名不变。</b>各策略的排名在三档噪声下都保持，阶梯上每一级的差别都显著。D5 相对 D2 的准时率提升依次是 {d4+d1:base+demand.patch.delivery.prep_noise_cv=0.3/D5 vs base+demand.patch.delivery.prep_noise_cv=0.3/D2:on_time_rate|pct2ci}、{d4+d1:base/D5 vs base/D2:on_time_rate|pct2ci} 和 {d4+d1:base+demand.patch.delivery.prep_noise_cv=0.9/D5 vs base+demand.patch.delivery.prep_noise_cv=0.9/D2:on_time_rate|pct2ci} 个百分点，随噪声增大略有减小，三个区间互相重叠，不能说有差别。',
    '<b>时间缓冲的收益不随噪声增大。</b>D4 的时间缓冲原本是为出餐不确定性设计的，但它的收益并不随噪声增大：D4 相对 D3 的提升在三档下是 {d4+d1:base+demand.patch.delivery.prep_noise_cv=0.3/D4 vs base+demand.patch.delivery.prep_noise_cv=0.3/D3:on_time_rate|pct2ci}、{d4+d1:base/D4 vs base/D3:on_time_rate|pct2ci} 和 {d4+d1:base+demand.patch.delivery.prep_noise_cv=0.9/D4 vs base+demand.patch.delivery.prep_noise_cv=0.9/D3:on_time_rate|pct2ci} 个百分点，几乎相同。这与参数选择的结果一致：针对出餐估计的缓冲选定值是零，起作用的是把承诺时刻提前的缓冲，它对冲的是整条配送链路上的延误，不专门针对出餐。',
  ],
  d5: [
    '<b>批量间隔在 15 到 60 秒之间不敏感。</b>D3 的准时率在 15、30、60 秒三档下是 {d5+d1:base/D3@batch_s=15:on_time_rate|pct1}%、{d5+d1:base/D3:on_time_rate|pct1}% 和 {d5+d1:base/D3@batch_s=60:on_time_rate|pct1}%，相对标称的 30 秒，15 秒是 {d5+d1:base/D3@batch_s=15 vs base/D3:on_time_rate|pct2+ci} 个百分点，60 秒是 {d5+d1:base/D3@batch_s=60 vs base/D3:on_time_rate|pct2+ci} 个百分点，差别在零点几个百分点以内。D5 把间隔从 30 秒改为 60 秒，准时率的变化是 {d5+d1:base/D5@batch_s=60 vs base/D5:on_time_rate|pct2+ci} 个百分点，不显著。间隔加长并没有带来更多的并单：三档下 D3 的并单率是 {d5+d1:base/D3@batch_s=15:bundle_rate|pct1}%、{d5+d1:base/D3:bundle_rate|pct1}% 和 {d5+d1:base/D3@batch_s=60:bundle_rate|pct1}%。小节开头的预期（间隔越长，凑成束的订单越多）在这个范围内没有出现。',
    '<b>间隔 120 秒时准时率大幅下降，原因是实现的每批处理能力，不是间隔本身。</b>间隔取 120 秒时 D3 的准时率降到 {d5+d1:base/D3@batch_s=120:on_time_rate|pct1}%，比标称低 {d5+d1:base/D3 vs base/D3@batch_s=120:on_time_rate|pct1ci} 个百分点，12 点下单的订单有 {d5+d1:base/D3@batch_s=120:noon_late_share|pct0}% 超时。订单等待指派的时间平均只多了 45 秒，不足以解释这么大的降幅。查时序文件，12 点到 13 点之间平均有 {json:d5/diagnose.json:batch_120.noon_open_orders|0} 张订单没有派出，同时有 {json:d5/diagnose.json:batch_120.noon_idle|0} 名骑手空闲；30 秒间隔下这两个数是 {json:d5/diagnose.json:batch_30.noon_open_orders|0} 和 {json:d5/diagnose.json:batch_30.noon_idle|0}。也就是说订单和骑手都有，只是没有配上。策略每一批最多处理 600 张订单、最多做三轮匹配、每张订单只看附近有限的候选骑手（手上有单的最多 8 名，空闲的最多 4 名，另加邻店候选），这些上限是按 30 秒的间隔定的；间隔拉长到四倍，每小时的批数只剩四分之一，积压一旦出现就越积越多。三个上限中哪一个先饱和没有进一步定位。所以表中 120 秒这一行反映的是这个实现的吞吐上限，不能读成批量间隔本身的效果；要公平地比较 120 秒，这几个上限需要随间隔一起放大，本轮没有做。',
    '<b>一束最多 2 单与最多 3 单的结果完全相同。</b>把一束的订单数上限从 3 降到 2，五个种子的指标文件逐字节相同：标称场景下三单的束没有改变过任何一次派单。这与机制消融里成束没有可见贡献的结果一致（见"外卖：机制消融"一节）。',
  ],
  d7: [
    '<b>两个参数在所试的范围内都不改变排名。</b>五种需求假设下 D2、D3、D5 的排名都相同，D3 相对 D2、D5 相对 D3 的配对差全部显著。D5 相对 D2 的准时率提升，门店集中度 0.8 时是 {d7+d1:base+demand.patch.delivery.popularity_cv=0.8/D5 vs base+demand.patch.delivery.popularity_cv=0.8/D2:on_time_rate|pct2ci} 个百分点，标称时是 {d7+d1:base/D5 vs base/D2:on_time_rate|pct2ci}，集中度 2.4 时是 {d7+d1:base+demand.patch.delivery.popularity_cv=2.4/D5 vs base+demand.patch.delivery.popularity_cv=2.4/D2:on_time_rate|pct2ci}；分区波动为 0 时是 {d7+d1:base+demand.patch.delivery.zone_noise_cv=0/D5 vs base+demand.patch.delivery.zone_noise_cv=0/D2:on_time_rate|pct2ci}，0.6 时是 {d7+d1:base+demand.patch.delivery.zone_noise_cv=0.6/D5 vs base+demand.patch.delivery.zone_noise_cv=0.6/D2:on_time_rate|pct2ci}。五个区间互相重叠，前瞻机制的收益对这两个参数不敏感。',
    '<b>需求越集中、越不均匀，准时率略低。</b>D5 的准时率在门店集中度 0.8、标称、2.4 三档下是 {d7+d1:base+demand.patch.delivery.popularity_cv=0.8/D5:on_time_rate|pct1}%、{d7+d1:base/D5:on_time_rate|pct1}% 和 {d7+d1:base+demand.patch.delivery.popularity_cv=2.4/D5:on_time_rate|pct1}%，在分区波动 0、标称、0.6 三档下是 {d7+d1:base+demand.patch.delivery.zone_noise_cv=0/D5:on_time_rate|pct1}%、{d7+d1:base/D5:on_time_rate|pct1}% 和 {d7+d1:base+demand.patch.delivery.zone_noise_cv=0.6/D5:on_time_rate|pct1}%。方向符合预期，幅度不到两个百分点，小于各档自身在种子之间的波动（区间半宽 2 到 4 个百分点），所以只能说趋势如此，不能说差别显著。并单率随集中度升高：D3 的并单率从 {d7+d1:base+demand.patch.delivery.popularity_cv=0.8/D3:bundle_rate|pct1}% 升到 {d7+d1:base+demand.patch.delivery.popularity_cv=2.4/D3:bundle_rate|pct1}%，订单集中在热门门店时更容易同店取餐。与策略无关的准时率上限在五种假设下都是 93.7% 左右，它只取决于出餐噪声。',
    '<b>这组实验的范围。</b>这里只动了两个参数，各取两个偏离值。需求模型里还有其他只有量级依据的参数（顾客位置的距离衰减、各品类的日内曲线、骑手的在线曲线）没有逐一扰动；出餐噪声和单量水平的影响分别见前面的出餐不确定性和负载两组实验。',
  ],
  dabl: [
    '<b>起作用的有四个机制。</b>关掉之后准时率显著下降的是：D3 的邻店候选（{dabl+d1:base/D3@store_candidates=false vs base/D3:on_time_rate|pct2+ci} 个百分点）、D4 的承诺缓冲（{dabl+d1:base/D4@due_buffer_s=0 vs base/D4:on_time_rate|pct2+ci}）、D3 的骑手时间计价（{dabl+d1:base/D3@lambda_max=0 vs base/D3:on_time_rate|pct2+ci}）和 D5 的空闲引导（{dabl+d1:base/D5@guide=false vs base/D5:on_time_rate|pct2+ci}）。邻店候选是其中最大的一项：它让计划里本来就要去附近门店取餐的骑手也成为候选，关掉之后并单率从 {dabl+d1:base/D3:bundle_rate|pct1}% 降到 {dabl+d1:base/D3@store_candidates=false:bundle_rate|pct1}%，单均行驶距离多 {dabl+d1:base/D3@store_candidates=false vs base/D3:km_per_order|3ci} 公里。空闲引导的效果最稳定（区间最窄），代价是单均行驶距离多 {dabl+d1:base/D5 vs base/D5@guide=false:km_per_order|3ci} 公里。',
    '<b>成束、多轮匹配、顺序重排和延迟承诺没有可见的贡献。</b>D3 关掉成束，准时率的变化是 {dabl+d1:base/D3@bundles=false vs base/D3:on_time_rate|pct2+ci} 个百分点；只做一轮匹配是 {dabl+d1:base/D3@match_rounds=1 vs base/D3:on_time_rate|pct2+ci}；不重排顺序是 {dabl+d1:base/D3@resequence=false vs base/D3:on_time_rate|pct2+ci}；D4 不推迟承诺是 {dabl+d1:base/D4@commit=false vs base/D4:on_time_rate|pct2+ci}。四个区间都包含零，幅度都在零点一个百分点左右或更小。关掉成束之后并单率几乎不变（{dabl+d1:base/D3@bundles=false:bundle_rate|pct1}% 对 {dabl+d1:base/D3:bundle_rate|pct1}%）：骑手一趟带几单，是把新订单插进已有计划的结果，不需要先把等待中的订单凑成束。不推迟承诺时配送时长的均值反而短 {dabl+d1:base/D4 vs base/D4@commit=false:duration_mean_s|1ci} 秒。',
    '<b>分区定价略微为负。</b>D5 关掉分区定价之后准时率是 {dabl+d1:base/D5@zone_price=false:on_time_rate|pct1}%，比完整的 D5 高 {dabl+d1:base/D5@zone_price=false vs base/D5:on_time_rate|pct2ci} 个百分点，区间刚好不含零。也就是说 D5 相对 D4 的提升全部来自空闲引导，按分区的稀缺度给骑手时间定价在标称场景里没有帮助。D5 的默认开关是在训练种子上定的，这里不根据评估种子的结果去改它，只把这一点记下来；要不要关掉分区定价，应当在另外的种子和负载下再确认。',
    '<b>这组消融的范围。</b>消融只在标称场景做了。高负载和雨天下并单率高得多（6000 名骑手时约两成），成束和多轮匹配在那里是否仍然没有作用，没有检验。',
  ],
};
