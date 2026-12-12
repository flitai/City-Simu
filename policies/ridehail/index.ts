// 网约车策略注册表：名字 → 构造函数。实验脚本和实时入口按名字取策略。
import type { RidePolicy } from '../../sim-core/ridehail.ts';
import { r0Nearest } from './r0-nearest.ts';
import { r1Batch } from './r1-batch.ts';
import { r2Queue, type R2Opts } from './r2-queue.ts';
import { pkPowerOfK } from './pk-powerofk.ts';
import { r3Rebalance, type R3Opts } from './r3-rebalance.ts';
import { r4SocAware, type R4Opts } from './r4-socaware.ts';
import { r5Lp, type R5Opts } from './r5-lp.ts';
import type { RideEnv } from './env.ts';

export const RIDE_POLICIES: Record<string, (opts: Record<string, unknown> | undefined, env: RideEnv) => RidePolicy> = {
  R0: () => r0Nearest(),
  R1: (o) => r1Batch((o?.interval as number) ?? 10),
  R2: (o) => r2Queue(o as Partial<R2Opts>),
  PK: (o) => pkPowerOfK((o?.k as number) ?? 4, (o?.interval as number) ?? 10),
  R3: (o, env) => r3Rebalance(env, o as Partial<R3Opts>),
  'R4-H1': (o, env) => r4SocAware(env, { ...(o as Partial<R4Opts>), variant: 'H1' }),
  'R4-H2': (o, env) => r4SocAware(env, { ...(o as Partial<R4Opts>), variant: 'H2' }),
  R4: (o, env) => r4SocAware(env, { ...(o as Partial<R4Opts>), variant: 'H+' }),
  R5: (o, env) => r5Lp(env, { ...(o as Partial<R5Opts>), value: 'none' }),
  'R6-LP': (o, env) => r5Lp(env, { ...(o as Partial<R5Opts>), value: 'lp' }),
  'R6-TD': (o, env) => r5Lp(env, { ...(o as Partial<R5Opts>), value: 'table' }),
};
/** 需要线性规划求解器和历史样本的策略。实验脚本据此决定要不要加载它们 */
export const NEEDS_LP = new Set(['R5', 'R6-LP', 'R6-TD']);
export function makeRidePolicy(name: string, opts: Record<string, unknown> | undefined, env: RideEnv): RidePolicy {
  const f = RIDE_POLICIES[name];
  if (!f) throw new Error(`未知的网约车策略 ${name}，可选：${Object.keys(RIDE_POLICIES).join('、')}`);
  return f(opts, env);
}
