// 策略能用到的外部信息：需求预测。由实验脚本在搭建时提供。
// 预测与真实需求分开：策略只能看到这里给的量，看不到当天实际会来的订单。
import type { LpSolver } from '../solvers/lp.ts';
import type { TripStats } from './history.ts';
import type { ValueTableData } from './value.ts';

export interface RideEnv {
  /**
   * 规划分区（H3 分辨率 7）在第 bin 个 15 分钟时段的预测下单数，按起点计。
   * bin 从场景首日 00:00 起数，可以超过 96（第二天）。
   */
  originForecast(bin: number): Float64Array;
  /** 线性规划求解器。只有用到线性规划的策略（R5、R6）需要，由实验脚本加载后提供 */
  lp?: LpSolver;
  /** 历史样本：训练种子生成的若干天订单在粗分区上的统计（终点分布、行程时间、车费） */
  history?: TripStats;
  /** 事先训练好的价值表。不给时，需要价值表的策略用全日规划的对偶变量 */
  valueTable?: ValueTableData;
}

/** 时间窗 [t, t + horizon) 内各规划分区的预测下单数：按时段重叠的比例把 15 分钟预测拼起来 */
export function forecastWindow(env: RideEnv, t: number, horizon: number, out: Float64Array): Float64Array {
  out.fill(0);
  const BIN = 900;
  for (let b = Math.floor(t / BIN); b * BIN < t + horizon; b++) {
    const overlap = Math.min(t + horizon, (b + 1) * BIN) - Math.max(t, b * BIN);
    if (overlap <= 0) continue;
    const f = env.originForecast(b), k = overlap / BIN;
    for (let z = 0; z < out.length; z++) out[z] += f[z] * k;
  }
  return out;
}
