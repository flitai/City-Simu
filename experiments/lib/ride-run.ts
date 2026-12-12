// 网约车实验的一次运行：按场景搭好世界、需求、充电站和车队，跑完后给出指标。
// 离线实验（experiments/run.ts）、批量实验和实时演示入口共用这里的搭建过程。
import { loadStations } from '../../shared/config.ts';
import { loadWorld, type World } from '../../sim-core/world.ts';
import { Rng, cumulative } from '../../sim-core/rng.ts';
import { Engine } from '../../sim-core/engine.ts';
import { TravelModel } from '../../sim-core/motion.ts';
import { RideSim, RS, VS, VS_COUNT, type RidePolicy, type StationCfg } from '../../sim-core/ridehail.ts';
import { tripDistAt, tripStart } from '../../sim-core/motion.ts';
import { buildFeatures, loadLanduse, type LanduseFile, type ZoneFeatures } from '../../demand/features.ts';
import { loadDemandParams, mergeParams, type DemandParams } from '../../demand/params.ts';
import { RideDemandModel, type RideRequest } from '../../demand/ridehail.ts';
import type { Scenario, StationRule } from './scenario.ts';
import type { RideEnv } from '../../policies/ridehail/env.ts';

/** 一个城市的只读数据。加载一次，多次运行共用 */
export interface CityContext { w: World; lu: LanduseFile; base: DemandParams }
const cache = new Map<string, CityContext>();
export function cityContext(cityId: string): CityContext {
  let c = cache.get(cityId);
  if (!c) { c = { w: loadWorld(cityId), lu: loadLanduse(cityId), base: loadDemandParams(cityId) }; cache.set(cityId, c); }
  return c;
}

/** 按场景的规则从城市的充电站清单生成本次实验的充电网络 */
export function buildStations(w: World, rule: StationRule, fleet: number): StationCfg[] {
  if (!w.city) throw new Error('需要城市配置才能读充电站清单');
  const src = loadStations(w.city).map((s) => {
    const [x, y] = w.graph.proj.toXY(s.lon, s.lat);
    return { id: s.id, node: w.router.nearestMain(x, y), ports: s.ports, x, y };
  });
  const total = Math.round(rule.ports_per_vehicle * fleet);
  if (total <= 0 || rule.count <= 0 || src.length === 0) return [];
  const count = Math.min(rule.count, src.length, total);
  const rng = new Rng(rule.layout_seed).derive('stations');
  let chosen: typeof src;
  let weights: number[];
  if (rule.layout === 'depot') {
    // 最远点采样：第一个取离城市中心最近的站，之后每次取离已选站最远的站
    const picked = [src.reduce((a, b) => (Math.hypot(a.x, a.y) <= Math.hypot(b.x, b.y) ? a : b))];
    while (picked.length < count) {
      let best = src[0], bd = -1;
      for (const s of src) {
        let d = Infinity;
        for (const q of picked) d = Math.min(d, Math.hypot(s.x - q.x, s.y - q.y));
        if (d > bd) { bd = d; best = s; }
      }
      picked.push(best);
    }
    chosen = picked; weights = picked.map(() => 1);
  } else {
    // 洗牌后取前 count 个
    const idx = src.map((_, i) => i);
    for (let i = idx.length - 1; i > 0; i--) { const j = rng.int(i + 1); [idx[i], idx[j]] = [idx[j], idx[i]]; }
    chosen = idx.slice(0, count).sort((a, b) => a - b).map((i) => src[i]);
    weights = chosen.map((s) => s.ports);
  }
  // 每站先给 1 个桩，其余按权重用最大余数法分配
  const rest = total - count, wsum = weights.reduce((a, b) => a + b, 0);
  const quota = weights.map((x) => (rest * x) / wsum);
  const ports = quota.map((q) => 1 + Math.floor(q));
  let left = total - ports.reduce((a, b) => a + b, 0);
  const order = quota.map((q, i) => [q - Math.floor(q), i] as [number, number]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let k = 0; left > 0; k++, left--) ports[order[k % order.length][1]]++;
  return chosen.map((s, i) => ({ id: s.id, node: s.node, ports: ports[i], kw: rule.kw }));
}

export interface RideSetup {
  w: World; eng: Engine; sim: RideSim; requests: RideRequest[]; stations: StationCfg[];
  features: ZoneFeatures; demand: RideDemandModel;
}

/** 搭建一次运行。不同策略在同一场景、同一种子下得到完全相同的订单、行程时间噪声序列起点和初始车队 */
/** 按场景建需求模型。同一场景的各次运行（包括生成历史样本）用的是同一个模型，只是种子不同 */
export function buildDemand(ctx: CityContext, sc: Scenario): { features: ZoneFeatures; demand: RideDemandModel } {
  const params = mergeParams(ctx.base, sc.demand.patch);
  const features = buildFeatures(ctx.w, ctx.lu, params.features);
  const dp = { ...params.ridehail, orders_per_day: params.ridehail.orders_per_day * sc.demand.scale };
  return { features, demand: new RideDemandModel(ctx.w, features, dp) };
}

export function setupRide(ctx: CityContext, sc: Scenario, makePolicy: (env: RideEnv) => RidePolicy, seed: number, extras: Partial<RideEnv> = {}): RideSetup {
  const { w } = ctx;
  const { features, demand } = buildDemand(ctx, sc);
  const root = new Rng(seed);
  const requests = demand.generate(sc.horizon.start_s, sc.horizon.end_s, root.derive('demand:ride'));
  const travel = new TravelModel(sc.travel.car_ratio_by_hour, sc.travel.bike_ratio, sc.travel.noise_cv, root.derive('travel'));
  const stations = buildStations(w, sc.ridehail.stations, sc.ridehail.fleet);
  const eng = new Engine();
  eng.now = sc.horizon.start_s;
  // 策略拿到的预测是需求模型的期望强度（不含当天的随机因子），不是当天实际生成的订单
  const env: RideEnv = { ...extras, originForecast: (bin) => demand.expectedOrigins(bin) };
  const sim = new RideSim(w, eng, travel, sc.ridehail.vehicle, stations, requests, makePolicy(env));
  // 初始车队
  const init = root.derive('init');
  const zd = w.zones.demand;
  const cum = cumulative(demand.weights('A'));
  const [s0, s1] = sc.ridehail.vehicle.init_soc;
  for (let i = 0; i < sc.ridehail.fleet; i++) {
    let node: number;
    if (sc.ridehail.init_positions === 'uniform') node = init.int(w.router.n);
    else { const nodes = zd.nodes[init.pickCum(cum)]; node = nodes[init.int(nodes.length)]; }
    sim.addVehicle(node, init.uniform(s0, s1));
  }
  return { w, eng, sim, requests, stations, features, demand };
}

/** 守恒检查。返回不成立的条目，空数组表示全部成立 */
export function checkRide(sim: RideSim): string[] {
  const bad: string[] = [];
  const m = sim.m, p = sim.p, now = sim.eng.now;
  // 1. 每个订单恰有一个状态，计数与指标一致
  const cnt = [0, 0, 0, 0, 0, 0];
  for (const q of sim.reqs) cnt[q.state]++;
  if (cnt[RS.DONE] !== m.served) bad.push(`已送达订单数不一致：订单表 ${cnt[RS.DONE]}，指标 ${m.served}`);
  if (cnt[RS.ABANDONED] !== m.abandoned) bad.push(`放弃订单数不一致：订单表 ${cnt[RS.ABANDONED]}，指标 ${m.abandoned}`);
  if (sim.reqs.length !== m.requests) bad.push(`订单总数不一致：${sim.reqs.length} 对 ${m.requests}`);
  if (cnt[RS.WAITING] !== sim.waiting.length) bad.push(`等待队列长度不一致：${cnt[RS.WAITING]} 对 ${sim.waiting.length}`);
  for (const q of sim.reqs) {
    if (q.state === RS.DONE && !(q.t <= q.tAssign && q.tAssign <= q.tPickup && q.tPickup < q.tDropoff)) { bad.push(`订单 ${q.id} 的时刻顺序不对`); break; }
  }
  // 2. 在途订单与车辆一一对应
  let carrying = 0;
  for (const v of sim.vehicles) {
    if (v.state === VS.TO_PICKUP || v.state === VS.OCCUPIED) {
      carrying++;
      if (!v.req || v.req.veh !== v.id) { bad.push(`车辆 ${v.id} 的在途订单对不上`); break; }
    } else if (v.req) { bad.push(`车辆 ${v.id} 不在接送状态却挂着订单`); break; }
  }
  if (carrying !== cnt[RS.ASSIGNED] + cnt[RS.ONBOARD]) bad.push(`在途订单数 ${cnt[RS.ASSIGNED] + cnt[RS.ONBOARD]} 与接送中的车辆数 ${carrying} 不一致`);
  // 3. 充电站：占用不超过桩数，占用数等于充电中的车辆数
  const busy = new Array(sim.stations.length).fill(0), queued = new Array(sim.stations.length).fill(0);
  for (const v of sim.vehicles) { if (v.state === VS.CHARGING) busy[v.station]++; if (v.state === VS.QUEUING) queued[v.station]++; }
  for (let i = 0; i < sim.stations.length; i++) {
    if (sim.stations[i].ports - sim.stationFree(i) !== busy[i]) bad.push(`充电站 ${i} 的占用数对不上`);
    if (busy[i] > sim.stations[i].ports) bad.push(`充电站 ${i} 的占用超过桩数`);
    if (sim.stationQueue(i) !== queued[i]) bad.push(`充电站 ${i} 的排队数对不上`);
    if (queued[i] > 0 && busy[i] < sim.stations[i].ports) bad.push(`充电站 ${i} 有空桩却有车排队`);
  }
  // 4. 电量账（只在没有附加功耗、没有抛锚时逐项可核）：初始 + 已充入 − 行驶消耗 = 现有
  if (p.aux_kw === 0 && m.strandings === 0) {
    let e0 = 0, e1 = 0, distRun = 0, gain = 0;
    for (const v of sim.vehicles) {
      e1 += sim.energy(v);
      if (v.trip && now >= tripStart(v.trip)) distRun += tripDistAt(v.trip, now);
      if (v.state === VS.CHARGING) gain += sim.energy(v) - v.chargeSoc0 * p.battery_kwh;
    }
    const s = sim.summary();
    e0 = s.soc_mean_start * p.battery_kwh * sim.vehicles.length;
    const used = (p.kwh_per_km * (m.dist.reduce((a, b) => a + b, 0) + distRun)) / 1000;
    const diff = e0 + m.chargedKwh + gain - used - e1;
    // soc_mean_start 保留 4 位小数，容差按它的舍入误差给
    const tol = 1e-6 * Math.max(1, used) + 0.5e-4 * p.battery_kwh * sim.vehicles.length;
    if (Math.abs(diff) > tol) bad.push(`电量账不平：差 ${diff.toFixed(4)} 千瓦时`);
  }
  for (const v of sim.vehicles) if (sim.energy(v) < -1e-9 || sim.soc(v) > 1 + 1e-9) { bad.push(`车辆 ${v.id} 的电量越界 ${sim.soc(v)}`); break; }
  return bad;
}

/** 分时序列，每 15 分钟一行 */
export function timeseriesCsv(sim: RideSim): string {
  const head = ['t_s', 'requests', 'served', 'abandoned', 'wait_mean_s', 'idle', 'to_pickup', 'occupied', 'rebalancing', 'to_charger', 'queuing', 'charging', 'soc_mean', 'queued', 'waiting_requests'];
  const rows = [head.join(',')];
  sim.m.bins.forEach((b, i) => {
    const st = b.states.length === VS_COUNT ? b.states : new Array(VS_COUNT).fill(0);
    rows.push([i * 900, b.requests, b.served, b.abandoned, b.picked ? (b.waitSum / b.picked).toFixed(1) : '', ...st, b.socMean.toFixed(4), b.queued, b.waitingReqs].join(','));
  });
  return rows.join('\n') + '\n';
}

/** 给策略的回调计时。计时只在实验脚本里做，内核和策略里不调用时钟 */
export function timed(policy: RidePolicy): { policy: RidePolicy; report(): Record<string, { calls: number; total_ms: number; mean_ms: number; p50_ms: number; p95_ms: number; max_ms: number }> } {
  const rec: Record<string, number[]> = { onRequest: [], onBatch: [], onPlan: [], onIdle: [] };
  const wrap = <A extends unknown[]>(name: string, f: ((...a: A) => void) | undefined) => f && ((...a: A) => { const t = performance.now(); f(...a); rec[name].push(performance.now() - t); });
  const p: RidePolicy = {
    name: policy.name, matchInterval: policy.matchInterval, planInterval: policy.planInterval,
    init: policy.init?.bind(policy),
    onRequest: wrap('onRequest', policy.onRequest?.bind(policy)),
    onBatch: wrap('onBatch', policy.onBatch?.bind(policy)),
    onPlan: wrap('onPlan', policy.onPlan?.bind(policy)),
    onIdle: wrap('onIdle', policy.onIdle?.bind(policy)),
  };
  return {
    policy: p,
    report() {
      const out: ReturnType<ReturnType<typeof timed>['report']> = {};
      for (const [k, a] of Object.entries(rec)) {
        if (!a.length) continue;
        const s = [...a].sort((x, y) => x - y), tot = a.reduce((x, y) => x + y, 0);
        const r = (v: number) => Math.round(v * 1000) / 1000;
        out[k] = { calls: a.length, total_ms: r(tot), mean_ms: r(tot / a.length), p50_ms: r(s[s.length >> 1]), p95_ms: r(s[Math.floor(s.length * 0.95)]), max_ms: r(s[s.length - 1]) };
      }
      return out;
    },
  };
}
