// 线性规划求解器的封装。底层是 HiGHS 的 WebAssembly 版（npm 包 highs）。
//
// HiGHS 的加载是异步的，内核和策略的回调是同步的，所以由实验脚本先 await loadLpSolver()，
// 再把得到的 LpSolver 交给策略。策略文件里不出现异步代码。
//
// 约定：
//   - 矩阵按列压缩（CSC）给出：第 j 列的非零元在 index/value 的 [start[j], start[j+1]) 里，index 是行号。
//   - 约束写成 rowLower ≤ A x ≤ rowUpper，变量 colLower ≤ x ≤ colUpper；无界用 Infinity。
//   - rowDual[i] 是"第 i 行的右端增加 1，最优目标值增加多少"，最大化和最小化问题都是这个含义。
//     这是对 HiGHS 实测的结果（2026-12-12，三个手算小例子），由 tests/fluid.test.ts 的 T1 固定下来。
//   - 退化的问题对偶解不唯一，内点法和单纯形法可能给出不同的对偶解。
import highsLoader from 'highs';

export interface LpProblem {
  numCols: number;
  numRows: number;
  /** 真为最大化 */
  maximize: boolean;
  colCost: Float64Array;
  colLower: Float64Array;
  colUpper: Float64Array;
  rowLower: Float64Array;
  rowUpper: Float64Array;
  start: Int32Array;
  index: Int32Array;
  value: Float64Array;
}

export interface LpSolution {
  /** 是否解到最优 */
  optimal: boolean;
  /** 求解器返回的状态码，调试用 */
  status: number;
  objective: number;
  x: Float64Array;
  rowDual: Float64Array;
}

export interface LpSolver {
  solve(p: LpProblem): LpSolution;
}

/** 按列逐个追加的建模辅助：同一列里重复的行号会合并 */
export class LpBuilder {
  private cost: number[] = [];
  private lower: number[] = [];
  private upper: number[] = [];
  private start: number[] = [0];
  private index: number[] = [];
  private value: number[] = [];
  private rows: number[] = [];
  private vals: number[] = [];

  /** 给当前正在建的列加一个系数 */
  put(row: number, v: number): void {
    if (v === 0) return;
    this.rows.push(row); this.vals.push(v);
  }
  /** 结束当前列，返回它的列号 */
  endCol(cost: number, lower = 0, upper = Infinity): number {
    const n = this.rows.length;
    if (n > 0) {
      // 按行号排序并合并重复项。一列通常只有几个到几十个非零元
      const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => this.rows[a] - this.rows[b]);
      let lastRow = -1;
      for (const i of order) {
        if (this.rows[i] === lastRow) this.value[this.value.length - 1] += this.vals[i];
        else { this.index.push(this.rows[i]); this.value.push(this.vals[i]); lastRow = this.rows[i]; }
      }
      this.rows.length = 0; this.vals.length = 0;
    }
    this.start.push(this.index.length);
    this.cost.push(cost); this.lower.push(lower); this.upper.push(upper);
    return this.cost.length - 1;
  }
  get numCols(): number { return this.cost.length; }
  get nonzeros(): number { return this.index.length; }

  build(maximize: boolean, rowLower: Float64Array, rowUpper: Float64Array): LpProblem {
    if (this.rows.length > 0) throw new Error('还有一列没有结束');
    return {
      numCols: this.cost.length, numRows: rowLower.length, maximize,
      colCost: Float64Array.from(this.cost), colLower: Float64Array.from(this.lower), colUpper: Float64Array.from(this.upper),
      rowLower, rowUpper,
      start: Int32Array.from(this.start), index: Int32Array.from(this.index), value: Float64Array.from(this.value),
    };
  }
}

export interface LpLoadOpts {
  /**
   * 真：内点法之后做交叉，得到顶点解，容差取求解器默认值（1e-7）。只适合小模型（单测、手算对照）。
   * 假（默认）：不做交叉，内点法的相对间隙到 1e-4 即停。大模型必须这样：
   *   - 交叉和默认容差下，全日模型（7 万行）在 WebAssembly 里内存不够或停滞在 1e-5 附近（2026-12-12 实测）；
   *   - 1e-4 的相对间隙对"上界"和"价值表"都足够，远小于模型本身的近似误差。
   */
  exact?: boolean;
  /** 打印求解器自己的日志（调试用） */
  log?: boolean;
  /** 直接传给 HiGHS 的选项，覆盖上面的设置 */
  extra?: Record<string, string | number | boolean>;
}

/** 加载 HiGHS。每个进程调用一次，得到的求解器可以反复使用 */
export async function loadLpSolver(o: LpLoadOpts = {}): Promise<LpSolver> {
  const log = o.log ?? false;
  const highs = await highsLoader(log ? { print: (m) => console.error(`[highs] ${m}`), printErr: (m) => console.error(`[highs] ${m}`) } : {});
  const settings: Record<string, string | number | boolean> = {
    solver: 'ipm',
    ...(o.exact ? {} : { run_crossover: 'off', ipm_optimality_tolerance: 1e-4, optimality_tolerance: 1e-4 }),
    ...o.extra,
  };
  const OPTIMAL = highs.constants.modelStatus.optimal as number;
  const create = (p: LpProblem) => highs.createModel({
    numCols: p.numCols, numRows: p.numRows,
    sense: p.maximize ? highs.constants.objectiveSense.maximize : highs.constants.objectiveSense.minimize,
    colCost: p.colCost, colLower: p.colLower, colUpper: p.colUpper, rowLower: p.rowLower, rowUpper: p.rowUpper,
    matrix: { format: 'csc', numRows: p.numRows, numCols: p.numCols, starts: p.start, indices: p.index, values: p.value },
  });
  return {
    solve(p: LpProblem): LpSolution {
      const size = `${p.numRows} 行 ${p.numCols} 列 ${p.index.length} 非零`;
      let model: ReturnType<typeof highs.createModel>;
      try {
        model = create(p);
      } catch (e) {
        throw new Error(`HiGHS 建模失败（${size}）：${(e as Error).message}`);
      }
      try {
        model.options.set('output_flag', log);
        if (log) model.options.set('log_to_console', true);
        for (const [k, v] of Object.entries(settings)) model.options.set(k, v);
        const res = model.run();
        const sol = model.getSolution();
        const status = res.modelStatus as number;
        return { optimal: status === OPTIMAL, status, objective: model.getObjectiveValue(), x: Float64Array.from(sol.colValue), rowDual: Float64Array.from(sol.rowDual) };
      } catch (e) {
        // WebAssembly 版内存用尽时会直接中止，之后这个求解器实例不能再用
        throw new Error(`HiGHS 求解时异常中止（${size}）：${(e as Error).message}`);
      } finally {
        try { (model as unknown as { [Symbol.dispose]?: () => void })[Symbol.dispose]?.(); } catch { /* 中止之后释放也会失败，忽略 */ }
      }
    },
  };
}
