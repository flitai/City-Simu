// D4 的延迟承诺：不急的先不派。模型见 docs/dispatch/30-delivery-design.md 第 3.6 节。
import { PICK, type Order, type Stop } from '../../sim-core/delivery.ts';
import { estReady, planTimes, type CostCtx } from './common.ts';

export interface CommitOpts {
  /** 骑手会比出餐估计早到超过"一个批量周期 + commit_slack_s"时不派 */
  commit_slack_s: number;
  /** 订单等过这么久就不再推迟 */
  commit_max_wait_s: number;
}

const arr: number[] = [], lv: number[] = [], ff: number[] = [];
/**
 * 把订单 o 按计划 stops 派给骑手，现在算不算急。t0 是到达计划第一站的时刻。
 * 返回 0 表示急（现在就派）；否则返回"到什么时刻再看"。
 */
export function holdUntil(o: Order, stops: Stop[], t0: number, c: CostCtx, batch_s: number, opts: CommitOpts): number {
  if (c.now - o.t >= opts.commit_max_wait_s) return 0;
  ff.length = 0;
  for (const s of stops) ff.push(s.ff ?? 0);
  planTimes(stops, ff, t0, c, arr, lv);
  const i = stops.findIndex((s) => s.o === o && s.kind === PICK);
  const early = estReady(o, c) - (arr[i] + batch_s + opts.commit_slack_s);
  if (early <= 0) return 0;
  // 骑手到店所需的时间不变的话，再过 early 秒就变急；同时不超过等待上限
  return Math.min(c.now + early, o.t + opts.commit_max_wait_s);
}
