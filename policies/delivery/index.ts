// 外卖策略的登记表。阶梯的含义见 docs/dispatch/plan.md 第四节。
import type { DeliveryPolicy } from '../../sim-core/delivery.ts';
import type { DeliveryEnv } from './env.ts';
import { d0Nearest } from './d0-nearest.ts';
import { d1Insert } from './d1-insert.ts';
import { d2Batch } from './d2-batch.ts';
import { D3_DEFAULT, D4_DEFAULT, D5_DEFAULT, dAdvanced } from './d3-bundle.ts';

const TABLE: Record<string, (opts: Record<string, unknown>, env: DeliveryEnv) => DeliveryPolicy> = {
  D0: (o) => d0Nearest(o),
  D1: (o) => d1Insert(o),
  D2: (o) => d2Batch(o),
  D3: (o, env) => dAdvanced('D3', D3_DEFAULT, o, env),
  D4: (o, env) => dAdvanced('D4', D4_DEFAULT, o, env),
  D5: (o, env) => dAdvanced('D5', D5_DEFAULT, o, env),
};
export const DELIVERY_POLICIES = Object.keys(TABLE);
export function makeDeliveryPolicy(name: string, opts: Record<string, unknown>, env: DeliveryEnv): DeliveryPolicy {
  const f = TABLE[name];
  if (!f) throw new Error(`没有名为 ${name} 的外卖策略，可选：${DELIVERY_POLICIES.join('、')}`);
  return f(opts, env);
}
