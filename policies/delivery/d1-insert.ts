// D1：即时最小插入代价。新订单到达时，在门店附近的骑手里（含手上有单的）找把它插进计划后代价增量最小的一个，
// 立即指派。没有找到（附近没人，或都已排满）就隔一段时间再试。代价的定义见 common.ts。
import { BIKE, type Search } from '../../sim-core/routing.ts';
import type { DeliveryPolicy, DeliverySim, Order, Rider, Stop } from '../../sim-core/delivery.ts';
import { D_DEFAULT, RiderIndex, bestInsertion, costCtx, type DOpts, type Insertion } from './common.ts';

/** 给订单 q 找代价增量最小的插入。A、B 会被这次调用覆盖 */
export function cheapest(sim: DeliverySim, index: RiderIndex, q: Order, o: DOpts, A: Search, B: Search, cands: Rider[], buf: { ff: number[]; seq: Stop[] }, all?: Insertion[]): Insertion | null {
  A.reach(q.o, BIKE, o.reach_s);
  index.near(A, o.radius_s, o.candidates, o.idle_radius_s, o.idle_candidates, (r) => sim.canTake(r), cands);
  if (cands.length === 0) return null;
  B.reach(q.d, BIKE, o.reach_s);
  const c = costCtx(sim, o);
  let best: Insertion | null = null;
  for (const r of cands) {
    const ins = bestInsertion(sim, r, q, A, B, c, o.plan_max, buf);
    if (!ins) continue;
    all?.push(ins);
    if (!best || ins.cost < best.cost || (ins.cost === best.cost && r.id < best.rider.id)) best = ins;
  }
  return best;
}

export function d1Insert(opts: Partial<DOpts> = {}): DeliveryPolicy {
  const o: DOpts = { ...D_DEFAULT, ...opts };
  let index!: RiderIndex, A!: Search, B!: Search;
  const cands: Rider[] = [], buf = { ff: [] as number[], seq: [] as Stop[] };
  /** 各订单下次可以再试的时刻，按订单编号 */
  let nextTry = new Float64Array(1024);
  const tryOrder = (sim: DeliverySim, q: Order) => {
    index.refresh(o.index_refresh_s);
    const ins = cheapest(sim, index, q, o, A, B, cands, buf);
    if (ins && sim.setPlan(ins.rider, ins.stops)) return;
    if (q.id >= nextTry.length) { const n = new Float64Array(Math.max(2 * nextTry.length, q.id + 1)); n.set(nextTry); nextTry = n; }
    nextTry[q.id] = sim.eng.now + o.retry_s;
  };
  return {
    name: 'D1', batchInterval: 30,
    init(sim) { index = new RiderIndex(sim); A = sim.w.router.newSearch(); B = sim.w.router.newSearch(); },
    onOrder(sim, q) { tryOrder(sim, q); },
    onBatch(sim) {
      const now = sim.eng.now;
      for (const q of [...sim.open]) if (!(q.id < nextTry.length && nextTry[q.id] > now)) tryOrder(sim, q);
    },
  };
}
