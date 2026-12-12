// 外卖实验的一次运行：按场景搭好门店、订单和骑手，跑完后给出指标。
import { Rng, cumulative } from '../../sim-core/rng.ts';
import { Engine } from '../../sim-core/engine.ts';
import { TravelModel } from '../../sim-core/motion.ts';
import { DeliverySim, CS, CS_COUNT, OS, PICK, type DeliveryPolicy } from '../../sim-core/delivery.ts';
import { buildFeatures } from '../../demand/features.ts';
import { mergeParams } from '../../demand/params.ts';
import { DeliveryDemandModel, buildStores, type DeliveryOrder, type Store } from '../../demand/delivery.ts';
import type { Scenario } from './scenario.ts';
import type { CityContext } from './ride-run.ts';
import type { DeliveryEnv } from '../../policies/delivery/env.ts';

/** 由各钟点的在线人数得到第 i 个骑手的上下线时刻表：他在某个钟点在线，当且仅当 i < 该钟点的在线人数 */
export function shiftsOf(i: number, onlineByHour: number[], tStart: number, tEnd: number): [number, number][] {
  const out: [number, number][] = [];
  const h0 = Math.floor(tStart / 3600), h1 = Math.ceil(tEnd / 3600);
  for (let h = h0; h < h1; h++) {
    if (i >= onlineByHour[((h % 24) + 24) % 24]) continue;
    const last = out[out.length - 1];
    if (last && last[1] === h * 3600) last[1] = (h + 1) * 3600;
    else out.push([h * 3600, (h + 1) * 3600]);
  }
  return out;
}

export interface DeliverySetup { eng: Engine; sim: DeliverySim; orders: DeliveryOrder[]; stores: Store[] }

/** 搭建一次运行。不同策略在同一场景、同一种子下得到完全相同的门店、订单、骑手和行程时间噪声序列起点 */
export function setupDelivery(ctx: CityContext, sc: Scenario, makePolicy: (env: DeliveryEnv) => DeliveryPolicy, seed: number): DeliverySetup {
  const dc = sc.delivery;
  if (!dc) throw new Error(`场景 ${sc.name} 没有 delivery 部分`);
  if (dc.online_share_by_hour.length !== 24) throw new Error('online_share_by_hour 必须有 24 项');
  const { w } = ctx;
  const params = mergeParams(ctx.base, sc.demand.patch);
  const features = buildFeatures(w, ctx.lu, params.features);
  const dp = { ...params.delivery, orders_per_day: params.delivery.orders_per_day * dc.demand_scale };
  const stores = buildStores(w, ctx.lu, features, dp, new Rng(dc.store_seed).derive('stores'));
  const model = new DeliveryDemandModel(w, features, stores, dp);
  const root = new Rng(seed);
  const orders = model.generate(sc.horizon.start_s, sc.horizon.end_s, root.derive('demand:delivery'));
  const travel = new TravelModel(sc.travel.car_ratio_by_hour, sc.travel.bike_ratio, sc.travel.noise_cv, root.derive('travel:delivery'));
  const eng = new Engine();
  eng.now = sc.horizon.start_s;
  // 给策略的外部信息：需求模型的期望强度（不是当天实际的订单），以及各规划分区里单量权重最大的门店
  const hotNode = new Int32Array(w.zones.plan.count).fill(-1), hotW = new Float64Array(w.zones.plan.count);
  for (const s of stores) { const z = w.zones.plan.ofNode[s.node]; if (s.weight > hotW[z]) { hotW[z] = s.weight; hotNode[z] = s.node; } }
  const env: DeliveryEnv = { storeForecast: (bin) => model.expectedByZone(bin), hotNode };
  const sim = new DeliverySim(w, eng, travel, dc.rider, orders, makePolicy(env));
  // 骑手的初始位置：按门店的单量权重抽一家店，站在店门口（骑手归属商圈）
  const init = root.derive('init:delivery');
  const cum = cumulative(stores.map((s) => s.weight));
  const online = dc.online_share_by_hour.map((s) => Math.round(s * dc.riders));
  for (let i = 0; i < dc.riders; i++) {
    const node = stores[init.pickCum(cum)].node;
    sim.addRider(node, shiftsOf(i, online, sc.horizon.start_s, sc.horizon.end_s + sc.horizon.drain_s));
  }
  return { eng, sim, orders, stores };
}

/** 守恒检查。返回不成立的条目，空数组表示全部成立 */
export function checkDelivery(sim: DeliverySim): string[] {
  const bad: string[] = [];
  const m = sim.m;
  // 1. 每个订单恰有一个状态，计数与指标一致
  const cnt = [0, 0, 0, 0, 0, 0];
  for (const o of sim.orders) cnt[o.state]++;
  if (sim.orders.length !== m.orders) bad.push(`订单总数不一致：${sim.orders.length} 对 ${m.orders}`);
  if (cnt[OS.DONE] !== m.delivered) bad.push(`已送达订单数不一致：订单表 ${cnt[OS.DONE]}，指标 ${m.delivered}`);
  if (cnt[OS.VOID] !== m.voided) bad.push(`无路可达的订单数不一致：${cnt[OS.VOID]} 对 ${m.voided}`);
  if (cnt[OS.OPEN] !== sim.open.length) bad.push(`未指派列表长度不一致：${cnt[OS.OPEN]} 对 ${sim.open.length}`);
  // 2. 已送达订单的时刻顺序：下单 ≤ 指派 ≤ 到店 ≤ 取走 < 送达，且取走不早于实际出餐
  for (const o of sim.orders) {
    if (o.state !== OS.DONE) continue;
    if (!(o.t <= o.tAssign && o.tAssign <= o.tAtStore && o.tAtStore <= o.tPick && o.tPick < o.tDeliver)) { bad.push(`订单 ${o.id} 的时刻顺序不对`); break; }
    if (o.tPick < o.ready + sim.p.pickup_s - 1e-6) { bad.push(`订单 ${o.id} 在出餐之前就被取走`); break; }
  }
  // 3. 载量从未超限
  if (m.maxLoad > sim.p.capacity) bad.push(`骑手身上的订单数到过 ${m.maxLoad}，超过上限 ${sim.p.capacity}`);
  // 4. 骑手的计划与订单状态对得上：已指派和已取餐的订单各在且只在自己骑手的计划里，身上的订单数等于计划里待送的已取餐订单数
  let inPlan = 0;
  for (const r of sim.riders) {
    let carried = 0;
    for (const s of r.plan) {
      if (s.o.rider !== r.id) { bad.push(`骑手 ${r.id} 的计划里有不属于他的订单 ${s.o.id}`); break; }
      if (s.kind === PICK) { if (s.o.state !== OS.ASSIGNED) { bad.push(`骑手 ${r.id} 计划里待取的订单 ${s.o.id} 状态不对`); break; } inPlan++; }
      else if (s.o.state === OS.PICKED) { carried++; inPlan++; }
    }
    if (carried !== r.load) bad.push(`骑手 ${r.id} 身上的订单数 ${r.load} 与计划 ${carried} 不一致`);
    if (r.state === CS.OFFLINE && r.plan.length > 0) bad.push(`骑手 ${r.id} 已离线却还有计划`);
    if (r.state === CS.IDLE && (r.plan.length > 0 || r.trip)) bad.push(`骑手 ${r.id} 空闲却还有计划或行程`);
    if (bad.length > 8) break;
  }
  if (inPlan !== cnt[OS.ASSIGNED] + cnt[OS.PICKED]) bad.push(`在途订单数 ${cnt[OS.ASSIGNED] + cnt[OS.PICKED]} 与各骑手计划里的订单数 ${inPlan} 不一致`);
  return bad;
}

/** 分时序列，每 15 分钟一行。订单数、送达数、超时数、平均配送时长按下单时刻归到所在的时段 */
export function deliveryTimeseriesCsv(sim: DeliverySim): string {
  const head = ['t_s', 'orders', 'delivered', 'late', 'duration_mean_s', 'offline', 'idle', 'to_store', 'at_store', 'to_customer', 'at_customer', 'reposition', 'online', 'open_orders', 'assigned_orders'];
  const rows = [head.join(',')];
  sim.m.bins.forEach((b, i) => {
    const st = b.states.length === CS_COUNT ? b.states : new Array(CS_COUNT).fill(0);
    rows.push([i * 900, b.orders, b.delivered, b.late, b.delivered ? (b.durSum / b.delivered).toFixed(1) : '', ...st, b.online, b.open, b.assigned].join(','));
  });
  return rows.join('\n') + '\n';
}

/** 给策略的回调计时。计时只在实验脚本里做 */
export function timedDelivery(policy: DeliveryPolicy): { policy: DeliveryPolicy; report(): Record<string, { calls: number; total_ms: number; mean_ms: number; p95_ms: number; max_ms: number }> } {
  const rec: Record<string, number[]> = { onOrder: [], onBatch: [], onRiderIdle: [] };
  const wrap = <A extends unknown[]>(name: string, f: ((...a: A) => void) | undefined) => f && ((...a: A) => { const t = performance.now(); f(...a); rec[name].push(performance.now() - t); });
  const p: DeliveryPolicy = {
    name: policy.name, batchInterval: policy.batchInterval,
    init: policy.init?.bind(policy),
    onOrder: wrap('onOrder', policy.onOrder?.bind(policy)),
    onBatch: wrap('onBatch', policy.onBatch?.bind(policy)),
    onRiderIdle: wrap('onRiderIdle', policy.onRiderIdle?.bind(policy)),
  };
  return {
    policy: p,
    report() {
      const out: ReturnType<ReturnType<typeof timedDelivery>['report']> = {};
      for (const [k, a] of Object.entries(rec)) {
        if (!a.length) continue;
        const s = [...a].sort((x, y) => x - y), tot = a.reduce((x, y) => x + y, 0);
        const r = (v: number) => Math.round(v * 1000) / 1000;
        out[k] = { calls: a.length, total_ms: r(tot), mean_ms: r(tot / a.length), p95_ms: r(s[Math.floor(s.length * 0.95)]), max_ms: r(s[s.length - 1]) };
      }
      return out;
    },
  };
}
