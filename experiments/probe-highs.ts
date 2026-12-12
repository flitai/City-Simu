// HiGHS（WebAssembly 版）规模探针：确定流体线性规划能做多大。
// 模型结构仿照计划中的"区域 × 电量档 × 时段"时间展开网络流，数据是随机的，只用来测耗时。
// 用法：npx tsx experiments/probe-highs.ts
//
// 变量（每个状态 (区域 i, 电量档 k, 时段 t)）：
//   服务 s：按起点的终点分布送到 D 个终点区，电量降一到两档，用时一到两个时段
//   调度 r：去 6 个相邻区之一，下一时段到达，电量不变
//   充电 c：留在原区，下一时段电量升一档
//   停留 w：留在原区，电量不变
// 约束：每个状态的流量守恒；每个 (区域, 时段) 的服务量不超过需求、充电量不超过桩数。
// 首尾相接（周期边界），总车数由一条约束固定。
import highsLoader from 'highs';
import { Rng } from '../sim-core/rng';

interface Case { Z: number; K: number; T: number; D: number; solver: string }

function build(c: Case, rng: Rng) {
  const { Z, K, T, D } = c;
  const side = Math.ceil(Math.sqrt(Z));
  const nState = Z * K * T;
  const sid = (i: number, k: number, t: number) => ((t % T + T) % T) * Z * K + i * K + k;
  // 行：0..nState-1 守恒；之后 Z*T 条需求；Z*T 条充电容量；最后 1 条总车数
  const rowDemand = (i: number, t: number) => nState + t * Z + i;
  const rowCap = (i: number, t: number) => nState + Z * T + t * Z + i;
  const rowFleet = nState + 2 * Z * T;
  const numRows = rowFleet + 1;

  const starts: number[] = [0];
  const indices: number[] = [];
  const values: number[] = [];
  const cost: number[] = [];
  const upper: number[] = [];
  const acc = new Map<number, number>();
  const put = (row: number, v: number) => acc.set(row, (acc.get(row) ?? 0) + v);
  const endCol = (c0: number) => {
    const rows = [...acc.keys()].sort((a, b) => a - b);
    for (const r of rows) { const v = acc.get(r)!; if (v !== 0) { indices.push(r); values.push(v); } }
    acc.clear();
    starts.push(indices.length); cost.push(c0); upper.push(Infinity);
  };

  // 每个起点的终点分布：D 个随机终点，权重归一
  const dest: number[][] = [], prob: number[][] = [];
  for (let i = 0; i < Z; i++) {
    const ds = new Set<number>();
    while (ds.size < Math.min(D, Z)) ds.add(rng.int(Z));
    const d = [...ds]; const w = d.map(() => 0.2 + rng.next());
    const sum = w.reduce((a, b) => a + b, 0);
    dest.push(d); prob.push(w.map(x => x / sum));
  }
  const nbr = (i: number): number[] => {
    const x = i % side, y = Math.floor(i / side), out: number[] = [];
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1]]) {
      const nx = x + dx, ny = y + dy, j = ny * side + nx;
      if (nx >= 0 && ny >= 0 && nx < side && j < Z) out.push(j);
    }
    return out;
  };

  for (let t = 0; t < T; t++) for (let i = 0; i < Z; i++) for (let k = 0; k < K; k++) {
    const me = sid(i, k, t);
    // 服务（最低档不能接单）
    if (k >= 1) {
      put(me, -1);
      for (let q = 0; q < dest[i].length; q++) {
        const j = dest[i][q], far = (i + j) % 3 === 0;
        const k2 = Math.max(0, k - (far && k >= 2 ? 2 : 1));
        put(sid(j, k2, t + (far ? 2 : 1)), prob[i][q]);
      }
      put(rowDemand(i, t), 1);
      endCol(20 + 10 * rng.next());
    }
    // 调度
    if (k >= 1) for (const j of nbr(i)) {
      put(me, -1); put(sid(j, k, t + 1), 1);
      endCol(-2);
    }
    // 充电
    if (k < K - 1) {
      put(me, -1); put(sid(i, k + 1, t + 1), 1); put(rowCap(i, t), 1);
      endCol(-(0.5 + (t % 24 >= 10 && t % 24 < 20 ? 1 : 0)));
    }
    // 停留
    put(me, -1); put(sid(i, k, t + 1), 1); put(rowFleet, t === 0 ? 1 : 0);
    endCol(0);
  }
  const numCols = cost.length;
  // 服务和调度的在途车辆不在"停留"里，车数约束只对 t=0 的停留量设上限，够用来防止无界
  const rowLower = new Float64Array(numRows), rowUpper = new Float64Array(numRows);
  for (let t = 0; t < T; t++) for (let i = 0; i < Z; i++) {
    rowLower[rowDemand(i, t)] = -Infinity; rowUpper[rowDemand(i, t)] = 5 + 40 * rng.next() * (1 + Math.sin(t / T * 6.283));
    rowLower[rowCap(i, t)] = -Infinity; rowUpper[rowCap(i, t)] = i % 4 === 0 ? 20 : 0;
  }
  rowLower[rowFleet] = -Infinity; rowUpper[rowFleet] = Z * 12;
  return {
    numCols, numRows, nnz: indices.length,
    colCost: Float64Array.from(cost), colLower: new Float64Array(numCols), colUpper: Float64Array.from(upper),
    rowLower, rowUpper,
    matrix: { format: 'csc' as const, numRows, numCols, starts: Int32Array.from(starts), indices: Int32Array.from(indices), values: Float64Array.from(values) },
  };
}

const highs = await highsLoader();
const cases: Case[] = [
  { Z: 20, K: 5, T: 12, D: 8, solver: 'simplex' },
  { Z: 20, K: 5, T: 12, D: 8, solver: 'ipm' },
  { Z: 81, K: 5, T: 12, D: 20, solver: 'simplex' },
  { Z: 81, K: 5, T: 12, D: 20, solver: 'ipm' },
  { Z: 81, K: 5, T: 12, D: 20, solver: 'pdlp' },
  { Z: 81, K: 5, T: 48, D: 20, solver: 'simplex' },
  { Z: 81, K: 5, T: 48, D: 20, solver: 'ipm' },
  { Z: 81, K: 5, T: 96, D: 20, solver: 'ipm' },
  { Z: 81, K: 8, T: 96, D: 40, solver: 'ipm' },
  { Z: 471, K: 5, T: 6, D: 30, solver: 'simplex' },
  { Z: 471, K: 5, T: 6, D: 30, solver: 'ipm' },
  { Z: 471, K: 5, T: 48, D: 30, solver: 'ipm' },
];
const only = process.argv[2] ? process.argv[2].split(',').map(Number) : null;
console.log('编号 区域 电量档 时段 终点数 求解器 | 行 列 非零 | 建模秒 求解秒 状态 目标值 对偶非零数');
for (let n = 0; n < cases.length; n++) {
  if (only && !only.includes(n)) continue;
  const c = cases[n];
  const t0 = performance.now();
  const m = build(c, new Rng(7));
  const t1 = performance.now();
  const model = highs.createModel({ ...m, sense: highs.constants.objectiveSense.maximize });
  model.options.set('solver', c.solver);
  model.options.set('output_flag', false);
  model.options.set('time_limit', Number(process.env.LIMIT ?? 60));
  if (process.env.CROSSOVER) model.options.set('run_crossover', process.env.CROSSOVER);
  process.stdout.write(`${n} ${c.Z} ${c.K} ${c.T} ${c.D} ${c.solver} | ${m.numRows} ${m.numCols} ${m.nnz} | ${((t1 - t0) / 1000).toFixed(2)} `);
  let status = '', obj = NaN, nd = 0;
  try {
    const res = model.run();
    status = String(res.modelStatus);
    obj = model.getObjectiveValue();
    const sol = model.getSolution();
    for (let i = 0; i < c.Z * c.K * c.T; i++) if (Math.abs(sol.rowDual[i]) > 1e-9) nd++;
  } catch (e) { status = '异常 ' + (e as Error).message.slice(0, 80); }
  const t2 = performance.now();
  console.log(`${((t2 - t1) / 1000).toFixed(2)} ${status} ${obj.toFixed(1)} ${nd}`);
  (model as unknown as { [Symbol.dispose]?: () => void })[Symbol.dispose]?.();
}
