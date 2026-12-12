// R3：R2 + 缺口驱动的空车调度。调度不看电量（只保证调过去之后电量不低于充电阈值）。
import type { RidePolicy } from '../../sim-core/ridehail.ts';
import { VehicleIndex, batchMatch, chargeQueueAware, DEFAULT_DISPATCH, DEFAULT_CHARGE, type DispatchOpts, type ChargeOpts } from './common.ts';
import { R2_DEFAULT, type R2Opts } from './r2-queue.ts';
import { Rebalancer, REBALANCE_DEFAULT, type RebalanceOpts } from './rebalance.ts';
import type { RideEnv } from './env.ts';

export type R3Opts = R2Opts & RebalanceOpts;

export function r3Rebalance(env: RideEnv, opts: Partial<R3Opts> = {}, dispatch: Partial<DispatchOpts> = {}, charge: Partial<ChargeOpts> = {}): RidePolicy {
  const o = { ...R2_DEFAULT, ...REBALANCE_DEFAULT, ...opts }, d = { ...DEFAULT_DISPATCH, ...dispatch }, c = { ...DEFAULT_CHARGE, ...charge };
  let index: VehicleIndex;
  const reb = new Rebalancer(env, { ...o, min_soc_after: Math.max(o.min_soc_after, c.threshold) });
  const BIG = 10 * d.max_pickup_s + o.soc_weight;
  return {
    name: 'R3', matchInterval: o.interval, planInterval: o.plan_interval,
    init(sim) { index = new VehicleIndex(sim); reb.init(sim); },
    onBatch(sim) { batchMatch(sim, index, d, (_q, cand) => BIG - cand.eta + o.soc_weight * sim.soc(cand.v)); },
    onPlan(sim) { reb.plan(sim); },
    onIdle(sim, v) { if (sim.soc(v) < c.threshold) chargeQueueAware(sim, v, c, o.station_k); },
  };
}
