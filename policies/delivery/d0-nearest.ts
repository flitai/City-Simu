// D0：基准。新订单到达时交给离门店最近的空闲骑手；没有空闲骑手就等着。
// 骑手空闲下来时，接附近等得最久的那个订单。一个骑手一次只送一单，不并单。
import { BIKE, type Search } from '../../sim-core/routing.ts';
import { PICK, DROP, type DeliveryPolicy, type DeliverySim, type Order, type Rider } from '../../sim-core/delivery.ts';
import { D_DEFAULT, RiderIndex, type DOpts } from './common.ts';

export function d0Nearest(opts: Partial<DOpts> = {}): DeliveryPolicy {
  const o: DOpts = { ...D_DEFAULT, ...opts };
  let index!: RiderIndex, A!: Search;
  const out: Rider[] = [];
  let idle = 0;
  const tryOrder = (sim: DeliverySim, q: Order): boolean => {
    if (idle <= 0) return false;
    index.refresh(o.index_refresh_s, true);
    A.reach(q.o, BIKE, o.idle_radius_s);
    const r = index.near(A, 0, 0, o.idle_radius_s, 1, (x) => sim.canTake(x), out)[0];
    if (!r) return false;
    const ta = A.timeTo(sim.posNode(r));
    if (ta === Infinity) return false;
    idle--;
    return sim.setPlan(r, [{ o: q, kind: PICK, ff: ta }, { o: q, kind: DROP, ff: q.directT }]);
  };
  /** 骑手 r 接附近等得最久的订单。未指派列表按下单顺序排，第一个在骑行范围内的就是 */
  const takeOldest = (sim: DeliverySim, r: Rider): boolean => {
    if (sim.open.length === 0) return false;
    const node = sim.posNode(r);
    A.reach(node, BIKE, o.idle_radius_s);
    for (const q of sim.open) {
      const ta = A.timeTo(q.o);
      if (ta === Infinity) continue;
      idle--;
      return sim.setPlan(r, [{ o: q, kind: PICK, ff: ta }, { o: q, kind: DROP, ff: q.directT }]);
    }
    return false;
  };
  return {
    name: 'D0', batchInterval: 30,
    init(sim) { index = new RiderIndex(sim); A = sim.w.router.newSearch(); },
    onOrder(sim, q) { tryOrder(sim, q); },
    onRiderIdle(sim, r) { idle++; takeOldest(sim, r); },
    onBatch(sim) {
      // 重新数一遍空闲骑手（上下线会改变它）。骑手少就从骑手一侧找单，订单少就从订单一侧找骑手，搜索次数取小的一边
      const free: Rider[] = [];
      for (const r of sim.riders) if (sim.canTake(r) && r.plan.length === 0) free.push(r);
      idle = free.length;
      if (idle === 0 || sim.open.length === 0) return;
      if (idle <= sim.open.length) { for (const r of free) { if (sim.open.length === 0) break; takeOldest(sim, r); } return; }
      index.build(true);
      for (const q of [...sim.open]) { if (idle <= 0) break; tryOrder(sim, q); }
    },
  };
}
