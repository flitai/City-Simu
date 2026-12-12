// D2：批量二部匹配。每隔一个周期，把等着的订单和门店附近的骑手放在一起做最大权匹配：
// 边权 = 大常数 − 插入代价增量，所以先保证配上的订单尽量多，再让总代价最小。每一轮一个骑手最多新接一单，
// 没配上的订单留到下一轮。与 D1 的差别只在"攒一批一起配"，代价的定义相同。
import type { Search } from '../../sim-core/routing.ts';
import type { DeliveryPolicy, Rider, Stop } from '../../sim-core/delivery.ts';
import { maxWeightMatching, type Edge } from '../solvers/assignment.ts';
import { D_DEFAULT, RiderIndex, type DOpts, type Insertion } from './common.ts';
import { cheapest } from './d1-insert.ts';

/** 匹配边权里的大常数。插入代价增量超过它的九成时截断，保证边权为正 */
const BIG = 1e6;

export function d2Batch(opts: Partial<DOpts> & { batch_s?: number } = {}): DeliveryPolicy {
  const o: DOpts = { ...D_DEFAULT, ...opts };
  let index!: RiderIndex, A!: Search, B!: Search;
  const cands: Rider[] = [], buf = { ff: [] as number[], seq: [] as Stop[] };
  return {
    name: 'D2', batchInterval: opts.batch_s ?? 30,
    init(sim) { index = new RiderIndex(sim); A = sim.w.router.newSearch(); B = sim.w.router.newSearch(); },
    onBatch(sim) {
      if (sim.open.length === 0) return;
      index.build();
      const orders = sim.open.slice(0, o.batch_max);
      const edges: Edge[] = [], ins: Insertion[] = [];
      const col = new Map<number, number>();   // 骑手编号 → 匹配图右侧的下标
      const all: Insertion[] = [];
      orders.forEach((q, l) => {
        all.length = 0;
        cheapest(sim, index, q, o, A, B, cands, buf, all);
        for (const x of all) {
          let r = col.get(x.rider.id);
          if (r === undefined) { r = col.size; col.set(x.rider.id, r); }
          edges.push({ l, r, w: BIG - Math.min(x.cost, 0.9 * BIG) });
          ins.push(x);
        }
      });
      if (edges.length === 0) return;
      const match = maxWeightMatching(orders.length, col.size, edges);
      for (let k = 0; k < edges.length; k++) {
        const e = edges[k];
        if (match[e.l] === e.r) { sim.setPlan(ins[k].rider, ins[k].stops); match[e.l] = -1; }
      }
    },
  };
}
