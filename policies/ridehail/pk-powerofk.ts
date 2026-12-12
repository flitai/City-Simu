// PK：Dai 等 2025 的 power-of-k 派单，按原文的做法实现，作为文献基线。
// 每个批量窗口：订单按车费从高到低排；对每个订单，在接驾最快的 k 辆可用车里选电量最高的一辆。
// 充电用排队感知选站（同 R2）。它是贪心逐单指派，不解匹配。
// 候选车在批量开始时一次取好；前面的订单用掉的车从后面订单的候选里剔除，不为后面的订单另找替补。
import type { RidePolicy, Vehicle } from '../../sim-core/ridehail.ts';
import { VehicleIndex, collectCandidates, chargeQueueAware, DEFAULT_DISPATCH, DEFAULT_CHARGE, type DispatchOpts, type ChargeOpts } from './common.ts';

export function pkPowerOfK(k = 4, interval = 10, dispatch: Partial<DispatchOpts> = {}, charge: Partial<ChargeOpts> = {}): RidePolicy {
  const d = { ...DEFAULT_DISPATCH, ...dispatch, candidates: k }, c = { ...DEFAULT_CHARGE, ...charge };
  let index: VehicleIndex;
  return {
    name: 'PK', matchInterval: interval, planInterval: 0,
    init(sim) { index = new VehicleIndex(sim); },
    onBatch(sim) {
      if (sim.waiting.length === 0) return;
      const { reqs, cands } = collectCandidates(sim, index, d);
      const order = reqs.map((_, l) => l).sort((a, b) => sim.fareOf(reqs[b]) - sim.fareOf(reqs[a]) || reqs[a].id - reqs[b].id);
      const used = new Set<number>();
      for (const l of order) {
        let best: Vehicle | null = null, bs = -1;
        for (const cand of cands[l]) {
          if (used.has(cand.v.id)) continue;
          const s = sim.soc(cand.v);
          if (s > bs) { bs = s; best = cand.v; }
        }
        if (best && sim.assign(best, reqs[l])) used.add(best.id);
      }
    },
    onIdle(sim, v) { if (sim.soc(v) < c.threshold) chargeQueueAware(sim, v, c, 5); },
  };
}
