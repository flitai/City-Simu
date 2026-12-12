// 报告用的统计：均值、标准差、t 分布的 95% 区间、同种子配对差。
// 各策略在同一场景、同一种子下面对的是同一组订单（公共随机数），所以比较两个策略时对"同种子的差"做统计，
// 区间比各自独立统计窄得多。

/** t 分布 0.975 分位数，自由度 1 到 30；更大的自由度用正态近似 1.96 */
const T975 = [NaN, 12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131,
  2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042];
export function t975(df: number): number { return df < 1 ? NaN : df <= 30 ? T975[df] : 1.96; }

export interface Summary {
  n: number;
  mean: number;
  /** 样本标准差（除以 n − 1）。n < 2 时为 NaN */
  sd: number;
  /** 均值的 95% 置信区间半宽。n < 2 时为 NaN */
  half: number;
}

export function summarize(xs: number[]): Summary {
  const n = xs.length;
  if (!n) return { n: 0, mean: NaN, sd: NaN, half: NaN };
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  if (n < 2) return { n, mean, sd: NaN, half: NaN };
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (n - 1));
  return { n, mean, sd, half: (t975(n - 1) * sd) / Math.sqrt(n) };
}

/** 配对差 b − a：只取两边都有的种子。返回差的汇总和用到的种子 */
export function paired(a: Map<number, number>, b: Map<number, number>): Summary & { seeds: number[] } {
  const seeds = [...a.keys()].filter((s) => b.has(s)).sort((x, y) => x - y);
  return { ...summarize(seeds.map((s) => b.get(s)! - a.get(s)!)), seeds };
}

/** 区间是否不含 0（差异在 95% 水平上显著） */
export const significant = (s: Summary) => Number.isFinite(s.half) && Math.abs(s.mean) > s.half;
