// R4：R3 + 两条电量感知规则，取自 Afèche 等 2026 的启发式结构。
//
//   规则一（提前充电，原文的 RTD 启发式）：空闲的车如果所在分区供给有富余、电量不高于 κ1，
//     并且附近有不用排队的桩，就现在去充，不等电量降到阈值。把充电挪到车反正闲着的时候做。
//   规则二（调度筛选，原文的再平衡启发式）：电量低于 κ2 的车不调往"电量敏感度"高于 δ 的分区。
//
// 三种变体：H1 只用规则一，H2 只用规则二，H+ 两条都用。
//
// 电量敏感度：原文用流体线性规划的对偶变量之差（相邻电量档的价值差）。线性规划要到 M5 才有，
// 这里先用一个替代量：分区代表节点到最近充电站的路程（公里）。离站越远，电量越金贵。
// 原文的结论之一正是"阈值结构随到站距离变化"，所以这个替代量在方向上是对的；
// M5 用对偶变量替换它，并比较两者的差别。
import type { RidePolicy } from '../../sim-core/ridehail.ts';
import { VS } from '../../sim-core/ridehail.ts';
import { VehicleIndex, batchMatch, chargeQueueAware, DEFAULT_DISPATCH, DEFAULT_CHARGE, type DispatchOpts, type ChargeOpts } from './common.ts';
import { R2_DEFAULT, type R2Opts } from './r2-queue.ts';
import { Rebalancer, REBALANCE_DEFAULT, type RebalanceOpts, type RebalanceFilter } from './rebalance.ts';
import type { RideEnv } from './env.ts';

export interface R4Opts extends R2Opts, RebalanceOpts {
  variant: 'H1' | 'H2' | 'H+';
  /** 规则一：电量不高于它的空闲富余车提前去充 */
  kappa1: number;
  /** 规则一：只去预计排队不超过这么久的站，秒 */
  early_max_wait_s: number;
  /** 规则二：电量低于它的车不调往高敏感度分区 */
  kappa2: number;
  /** 规则二：敏感度阈值，公里（到最近充电站的路程） */
  delta_km: number;
}
export const R4_DEFAULT: R4Opts = { ...R2_DEFAULT, ...REBALANCE_DEFAULT, variant: 'H+', kappa1: 0.5, early_max_wait_s: 0, kappa2: 0.4, delta_km: 3 };

export function r4SocAware(env: RideEnv, opts: Partial<R4Opts> = {}, dispatch: Partial<DispatchOpts> = {}, charge: Partial<ChargeOpts> = {}): RidePolicy {
  const o = { ...R4_DEFAULT, ...opts }, d = { ...DEFAULT_DISPATCH, ...dispatch }, c = { ...DEFAULT_CHARGE, ...charge };
  const useH1 = o.variant !== 'H2', useH2 = o.variant !== 'H1';
  let index: VehicleIndex;
  let sens: Float64Array;
  const filter: RebalanceFilter | undefined = useH2
    ? (sim, v, dz) => !(sim.soc(v) < o.kappa2 && sens[dz] > o.delta_km)
    : undefined;
  const reb = new Rebalancer(env, { ...o, min_soc_after: Math.max(o.min_soc_after, c.threshold) }, filter);
  const BIG = 10 * d.max_pickup_s + o.soc_weight;
  return {
    name: `R4-${o.variant}`, matchInterval: o.interval, planInterval: o.plan_interval,
    init(sim) {
      index = new VehicleIndex(sim); reb.init(sim);
      const zp = sim.w.zones.plan;
      sens = Float64Array.from(zp.rep, (n) => sim.distToStation[n] / 1000);
    },
    onBatch(sim) { batchMatch(sim, index, d, (_q, cand) => BIG - cand.eta + o.soc_weight * sim.soc(cand.v)); },
    onPlan(sim) {
      reb.plan(sim);
      if (!useH1) return;
      // 规则一：调度之后仍然空闲、所在分区仍有富余的车，电量不高就去充
      const zp = sim.w.zones.plan, gap = reb.gap;
      for (const v of sim.vehicles) {
        if (v.state !== VS.IDLE || sim.soc(v) > o.kappa1) continue;
        const z = zp.ofNode[v.node];
        if (gap[z] > -1) continue;
        if (chargeQueueAware(sim, v, c, o.station_k, o.early_max_wait_s)) gap[z]++;
      }
    },
    onIdle(sim, v) { if (sim.soc(v) < c.threshold) chargeQueueAware(sim, v, c, o.station_k); },
  };
}
