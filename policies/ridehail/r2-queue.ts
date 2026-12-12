// R2：R1 + 排队感知选站 + 匹配时照顾电量。
// 相对 R1 的两处变化：
//   1. 去充电时不再一律去最近的站，而是在最近的几个站里选"行驶 + 预计排队"最短的；
//   2. 匹配边权里加一项电量奖励：接驾时间相近时优先派电量高的车，
//      让电量低的车留在原地、少跑接驾里程，推迟它去充电的时刻。
// 第 2 条是 Dai 等 2025 的 power-of-k（在接驾最快的 k 辆车里选电量最高的）在批量匹配里的对应写法：
// 候选限定为接驾最快的 k 辆，soc_weight 是"电量每高 1（即 100%）相当于接驾快多少秒"。soc_weight 取 0 就退回 R1 的派单。
import type { RidePolicy } from '../../sim-core/ridehail.ts';
import { VehicleIndex, batchMatch, chargeQueueAware, DEFAULT_DISPATCH, DEFAULT_CHARGE, type DispatchOpts, type ChargeOpts } from './common.ts';

export interface R2Opts { interval: number; soc_weight: number; station_k: number }
export const R2_DEFAULT: R2Opts = { interval: 10, soc_weight: 120, station_k: 5 };

export function r2Queue(opts: Partial<R2Opts> = {}, dispatch: Partial<DispatchOpts> = {}, charge: Partial<ChargeOpts> = {}): RidePolicy {
  const o = { ...R2_DEFAULT, ...opts }, d = { ...DEFAULT_DISPATCH, ...dispatch }, c = { ...DEFAULT_CHARGE, ...charge };
  let index: VehicleIndex;
  const BIG = 10 * d.max_pickup_s + o.soc_weight;
  return {
    name: 'R2', matchInterval: o.interval, planInterval: 0,
    init(sim) { index = new VehicleIndex(sim); },
    onBatch(sim) { batchMatch(sim, index, d, (_q, cand) => BIG - cand.eta + o.soc_weight * sim.soc(cand.v)); },
    onIdle(sim, v) { if (sim.soc(v) < c.threshold) chargeQueueAware(sim, v, c, o.station_k); },
  };
}
