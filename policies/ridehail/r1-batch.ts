// R1：批量匹配（最小接驾时间）+ 固定阈值充电。
// 每隔一个批量窗口，把等待中的订单和可用车辆做一次二部匹配：先尽量多配，再让总接驾时间最短。
// 出处：Yi 2021 的单阶段集中优化；批量窗口的取法见 Yang 等 2020。
import type { RidePolicy } from '../../sim-core/ridehail.ts';
import { VehicleIndex, batchMatch, chargeIfLow, DEFAULT_DISPATCH, DEFAULT_CHARGE, type DispatchOpts, type ChargeOpts } from './common.ts';

export function r1Batch(interval = 10, dispatch: Partial<DispatchOpts> = {}, charge: Partial<ChargeOpts> = {}): RidePolicy {
  const d = { ...DEFAULT_DISPATCH, ...dispatch }, c = { ...DEFAULT_CHARGE, ...charge };
  let index: VehicleIndex;
  // 每配上一对先得一个大常数，再减去接驾时间：匹配数优先，其次总接驾时间最短
  const BIG = 10 * d.max_pickup_s;
  return {
    name: 'R1', matchInterval: interval, planInterval: 0,
    init(sim) { index = new VehicleIndex(sim); },
    onBatch(sim) { batchMatch(sim, index, d, (_q, cand) => BIG - cand.eta); },
    onIdle(sim, v) { chargeIfLow(sim, v, c); },
  };
}
