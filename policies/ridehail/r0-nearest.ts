// R0：就近即时派单 + 固定阈值充电。对照阶梯的基准。
// 订单一到就派给接驾最快的可用车；没有可用车就等着，之后哪辆车空出来就接离它最近的等待订单。
// 出处：Chen 2016、Bauer 2018 等仿真研究里的规则策略。
import type { RidePolicy, RideSim, Vehicle, Req } from '../../sim-core/ridehail.ts';
import { VehicleIndex, chargeIfLow, DEFAULT_DISPATCH, DEFAULT_CHARGE, type DispatchOpts, type ChargeOpts, type Cand, type ReqCand } from './common.ts';

export function r0Nearest(dispatch: Partial<DispatchOpts> = {}, charge: Partial<ChargeOpts> = {}): RidePolicy {
  const d = { ...DEFAULT_DISPATCH, ...dispatch, candidates: 1 }, c = { ...DEFAULT_CHARGE, ...charge };
  // 空车找单时多看几个最近的订单，第一个电量不可行时还有后备
  const d5 = { ...d, candidates: 5 };
  let index: VehicleIndex;
  const buf: Cand[] = [];
  const rbuf: ReqCand[] = [];
  return {
    name: 'R0', matchInterval: 0, planInterval: 0,
    init(sim) { index = new VehicleIndex(sim); },
    onRequest(sim: RideSim, q: Req) {
      index.build();
      const cands = index.candidates(q, d, buf);
      if (cands.length) sim.assign(cands[0].v, q);
    },
    onIdle(sim: RideSim, v: Vehicle) {
      if (chargeIfLow(sim, v, c)) return;
      if (sim.waiting.length === 0) return;
      // 从车的位置做有界搜索，接最近的一个电量可行的等待订单
      const reqs = sim.waiting;
      index.buildRequests(reqs);
      const near = index.requestsNear(v, reqs, d5, rbuf);
      const best = near.length ? reqs[near[0].qi] : null;
      if (best) sim.assign(v, best);
    },
  };
}
