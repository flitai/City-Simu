// R5、R6：用流体线性规划决定远距离调度和主动充电；R6 再把价值表放进匹配边权和滚动规划的终端。
// 设计见 docs/dispatch/20-ridehail-design.md 第 3.5 到 3.7 节。
//
//   R5    = R3 + 滚动规划（粗分区 × 电量档，每 15 分钟一次，看 2 小时），终端只认电量值钱
//   R6-LP = R5 + 价值表（全日规划的对偶变量）
//   R6-TD = R5 + 价值表（外部给定，由 experiments/train-value.ts 用时序差分训练得到）
//
// 规划分区上的缺口调度（R3 的 Rebalancer）和"电量低于阈值就去充电"的安全规则照旧保留。
import { CAR } from '../../sim-core/routing.ts';
import { tripDist, tripEnd, tripStart } from '../../sim-core/motion.ts';
import { VS, type RidePolicy, type RideSim, type Vehicle } from '../../sim-core/ridehail.ts';
import { VehicleIndex, batchMatch, chargeQueueAware, queueWaitEstimate, DEFAULT_DISPATCH, DEFAULT_CHARGE, type DispatchOpts, type ChargeOpts } from './common.ts';
import { R2_DEFAULT, type R2Opts } from './r2-queue.ts';
import { Rebalancer, REBALANCE_DEFAULT, type RebalanceOpts } from './rebalance.ts';
import { forecastWindow, type RideEnv } from './env.ts';
import { fluidDataFromSim, solveFluid, addBySoc, type FluidData, type FluidRun, type FluidResult } from './fluid.ts';
import { ValueTable } from './value.ts';

export interface R5Opts extends R2Opts, RebalanceOpts {
  /** 滚动规划的间隔（也是线性规划的时段长）和往前看的时长，秒。间隔应是 plan_interval 的整数倍 */
  lp_interval: number;
  lp_horizon: number;
  /** 电量档数 */
  K: number;
  /** 线性规划里的保留电量 */
  smin: number;
  /** 区内接驾的自由流时间（秒）和路程（米） */
  pick_s: number;
  pick_m: number;
  /** 桩的可用时间比例 */
  eta: number;
  /** 终点分布保留的累计份额 */
  mix_mass: number;
  /** 价值表的来源：none 不用（R5）；lp 全日规划的对偶变量；table 外部给定（env.valueTable） */
  value: 'none' | 'lp' | 'table';
  /** 价值表是否进匹配边权。关掉后价值表只用作滚动规划的终端（消融用） */
  value_in_matching: boolean;
  /** 乘客多等一秒的折价，元 */
  wait_cost_per_s: number;
  /** 允许价值为负的配对空着不配。默认不允许：先配满对数 */
  allow_skip: boolean;
  /** 是否保留规划分区上的缺口调度 */
  local_rebalance: boolean;
  /** 是否执行线性规划给出的调度、充电流量（消融用） */
  lp_moves: boolean;
  lp_charges: boolean;
  /** 全日规划覆盖的时长和它的时段长，秒。时段比滚动规划的粗：15 分钟时段的全日模型在 WebAssembly 里内存不够 */
  day_s: number;
  day_dt: number;
  /** 时序差分学习：是否更新价值表，以及两层的步长 */
  learn: boolean;
  alpha_g: number;
  alpha_h: number;
}
export const R5_DEFAULT: R5Opts = {
  ...R2_DEFAULT, ...REBALANCE_DEFAULT,
  lp_interval: 900, lp_horizon: 7200, K: 6, smin: 0.1, pick_s: 230, pick_m: 1470, eta: 0.9, mix_mass: 0.98,
  value: 'none', value_in_matching: true, wait_cost_per_s: 0.5 / 60, allow_skip: false,
  local_rebalance: true, lp_moves: true, lp_charges: true, day_s: 86400, day_dt: 1800,
  learn: false, alpha_g: 0.02, alpha_h: 0.1,
};

/** 运行中的统计，供实验脚本读取。不进 metrics.json 的守恒检查 */
export interface R5Diag {
  lpSolves: number; lpFailed: number;
  lpRows: number; lpCols: number;
  /** 线性规划要求的和实际派出的调度、充电车次 */
  movesAsked: number; movesDone: number;
  chargesAsked: number; chargesDone: number;
  /** 全日规划的结果（value 为 lp 时） */
  day: FluidResult | null;
  /** 时序差分：片段数和误差绝对值之和 */
  tdSegments: number; tdAbsErr: number;
}
export type R5Policy = RidePolicy & { diag: R5Diag; valueTable(): ValueTable | null; fluidData(): FluidData };

export function r5Lp(env: RideEnv, opts: Partial<R5Opts> = {}, dispatch: Partial<DispatchOpts> = {}, charge: Partial<ChargeOpts> = {}): R5Policy {
  const o = { ...R5_DEFAULT, ...opts }, d = { ...DEFAULT_DISPATCH, ...dispatch }, c = { ...DEFAULT_CHARGE, ...charge };
  if (!env.lp) throw new Error('R5、R6 需要线性规划求解器（env.lp）');
  if (!env.history) throw new Error('R5、R6 需要历史样本（env.history）');
  if (o.value === 'table' && !env.valueTable) throw new Error('value=table 需要外部给定的价值表（env.valueTable）');
  if (o.learn && o.value === 'none') throw new Error('时序差分学习需要价值表（value 取 lp 或 table）');
  if (o.lp_interval % o.plan_interval !== 0) throw new Error('lp_interval 应是 plan_interval 的整数倍');
  const lp = env.lp, K = o.K, dt = o.lp_interval;
  const sOf = (k: number) => k / (K - 1);
  const name = o.value === 'none' ? 'R5' : o.value === 'lp' ? 'R6-LP' : 'R6-TD';

  let index: VehicleIndex;
  let data: FluidData;
  let V: ValueTable | null = null;
  let nz = 0, C = 0, pbar = 0, tStart = 0;
  let planTick = 0;
  const reb = new Rebalancer(env, { ...o, min_soc_after: Math.max(o.min_soc_after, c.threshold) });
  const diag: R5Diag = { lpSolves: 0, lpFailed: 0, lpRows: 0, lpCols: 0, movesAsked: 0, movesDone: 0, chargesAsked: 0, chargesDone: 0, day: null, tdSegments: 0, tdAbsErr: 0 };
  // 流量取整留下的余数，键是 "m:i:j:k" 或 "c:i:k:k2"
  const carry = new Map<string, number>();
  let planBuf: Float64Array, needP: Float64Array;
  let plansIn: number[][] = [];

  // ---------- 时序差分的片段记录（每辆车一个进行中的片段） ----------
  let segT: Float64Array, segS: Float64Array, segR: Float64Array, segE: Float64Array, segD: Float64Array;
  let segZ: Int32Array;
  const zoneOfVeh = (sim: RideSim, v: Vehicle) => sim.w.zones.coarse.ofNode[sim.availNode(v)];
  const openSeg = (sim: RideSim, v: Vehicle) => {
    segT[v.id] = sim.eng.now; segZ[v.id] = zoneOfVeh(sim, v); segS[v.id] = sim.soc(v); segR[v.id] = 0; segE[v.id] = NaN; segD[v.id] = 0;
  };
  const closeSeg = (sim: RideSim, v: Vehicle) => {
    if (!V || !(segT[v.id] >= 0)) return;
    const now = sim.eng.now;
    let r = segR[v.id];
    if (!Number.isNaN(segE[v.id])) {
      // 这个片段里充过电：充入电量 = 现有电量 − 出发时电量 + 去站路上的耗电，电价取片段中点所在钟点
      const bought = Math.max(0, sim.energy(v) - segE[v.id] + (segD[v.id] * sim.p.kwh_per_km) / 1000);
      const mid = (segT[v.id] + now) / 2;
      r -= bought * sim.p.price_by_hour[Math.floor((((mid % 86400) + 86400) % 86400) / 3600)];
    }
    const err = r + V.get(zoneOfVeh(sim, v), sim.soc(v), now) - V.get(segZ[v.id], segS[v.id], segT[v.id]);
    V.update(segZ[v.id], segS[v.id], segT[v.id], err, o.alpha_g, o.alpha_h);
    diag.tdSegments++; diag.tdAbsErr += Math.abs(err);
  };
  const cpm = () => data.cost_per_km / 1000;

  /** 派一辆车去充电，目标电量 target。成功返回真 */
  const doCharge = (sim: RideSim, v: Vehicle, target: number): boolean => {
    const e0 = sim.energy(v);
    if (!chargeQueueAware(sim, v, { threshold: Math.min(sim.soc(v), target), target }, o.station_k)) return false;
    if (o.learn) { const dist = v.trip ? tripDist(v.trip) : 0; segE[v.id] = e0; segD[v.id] = dist; segR[v.id] -= cpm() * dist; }
    return true;
  };

  // ---------- 全日规划 ----------
  const lambdaWindow = (t0: number, T: number, step: number): Float64Array => {
    const p2c = simRef.w.zones.planToCoarse;
    const lam = new Float64Array(T * nz);
    for (let t = 0; t < T; t++) {
      forecastWindow(env, t0 + t * step, step, planBuf);
      for (let pz = 0; pz < planBuf.length; pz++) lam[t * nz + p2c[pz]] += planBuf[pz];
    }
    return lam;
  };
  let simRef!: RideSim;
  const dayPlan = (sim: RideSim): FluidResult => {
    const T = Math.round(o.day_s / o.day_dt);
    const run: FluidRun = {
      t0: tStart, T, lambda: lambdaWindow(tStart, T, o.day_dt), inflow: new Float64Array(T * nz * K), portUsed: new Float64Array(T * nz),
      terminal: (_i, k) => sOf(k) * C * pbar, pick_s: o.pick_s, pick_m: o.pick_m, eta: o.eta, smin: o.smin,
    };
    const zc = sim.w.zones.coarse;
    for (const v of sim.vehicles) addBySoc(run.inflow, zc.ofNode[v.node] * K, K, sim.soc(v));
    return solveFluid(lp, { ...data, dt: o.day_dt }, run);
  };

  // ---------- 滚动规划 ----------
  const lpStep = (sim: RideSim) => {
    const now = sim.eng.now, p = sim.p;
    const zc = sim.w.zones.coarse, zp = sim.w.zones.plan;
    const T = Math.round(o.lp_horizon / dt);
    const run: FluidRun = {
      t0: now, T, lambda: lambdaWindow(now, T, dt), inflow: new Float64Array(T * nz * K), portUsed: new Float64Array(T * nz),
      terminal: V ? (i, k, tAbs) => V!.get(i, sOf(k), tAbs) : (_i, k) => sOf(k) * C * pbar,
      pick_s: o.pick_s, pick_m: o.pick_m, eta: o.eta, smin: o.smin,
    };
    for (const q of sim.waiting) run.lambda[zc.ofNode[q.o]] += 1;
    /** 一辆车预计在 tEnd 时刻以电量 soc 出现在 z 区：按到达时刻拆到相邻两个时段 */
    const arrive = (z: number, soc: number, tEnd: number) => {
      const x = Math.max(0, (tEnd - now) / dt);
      const fx = Math.floor(x), ft = x - fx;
      if (fx < T) addBySoc(run.inflow, (fx * nz + z) * K, K, soc, 1 - ft);
      if (ft > 0 && fx + 1 < T) addBySoc(run.inflow, ((fx + 1) * nz + z) * K, K, soc, ft);
    };
    /** z 区的一个桩在 [tA, tB) 内被占用 */
    const occupy = (z: number, tA: number, tB: number) => {
      const a = Math.max(0, tA - now), b = tB - now;
      for (let m = Math.floor(a / dt); m < T && m * dt < b; m++) {
        const ov = Math.min(b, (m + 1) * dt) - Math.max(a, m * dt);
        if (ov > 0) run.portUsed[m * nz + z] += ov / dt;
      }
    };
    const idle: Vehicle[][] = Array.from({ length: nz }, () => []);
    for (const v of sim.vehicles) {
      switch (v.state) {
        case VS.IDLE: {
          const z = zc.ofNode[v.node];
          addBySoc(run.inflow, z * K, K, sim.soc(v));
          idle[z].push(v);
          if (o.learn) { closeSeg(sim, v); openSeg(sim, v); }
          break;
        }
        case VS.REBALANCING: case VS.OCCUPIED: {
          const tr = v.trip!;
          const tEnd = tripEnd(tr) + (v.state === VS.OCCUPIED ? p.alight_s : 0);
          const e = v.tripE0 - (p.kwh_per_km * tripDist(tr)) / 1000 - (p.aux_kw * (tripEnd(tr) - tripStart(tr))) / 3600;
          arrive(zc.ofNode[tr.nodes[tr.nodes.length - 1]], e / C, tEnd);
          break;
        }
        case VS.TO_PICKUP: {
          const tr = v.trip!, q = v.req!;
          const tPick = tripEnd(tr);
          const ride = q.tripTime * sim.travel.expected(tPick, CAR);
          const e = v.tripE0 - (p.kwh_per_km * (tripDist(tr) + q.tripDist)) / 1000 - (p.aux_kw * (tPick - tripStart(tr) + ride)) / 3600;
          arrive(zc.ofNode[q.d], e / C, tPick + p.board_s + ride + p.alight_s);
          break;
        }
        case VS.CHARGING: case VS.QUEUING: case VS.TO_CHARGER: {
          const st = sim.stations[v.station], z = zc.ofNode[st.node];
          const kw = Math.min(st.kw, p.vehicle_max_kw);
          let tBegin: number, s0: number;
          if (v.state === VS.CHARGING) { tBegin = v.tE; s0 = v.chargeSoc0; }
          else {
            // 还没充上的车：按"排在前面的车每隔一次典型充电时长放出一辆"估计开始时刻
            const session = sim.chargeTime(c.threshold, c.target, kw);
            if (v.state === VS.QUEUING) {
              const pos = Math.max(0, st.queue.indexOf(v.id));
              tBegin = now + ((pos + 1) * session) / st.ports; s0 = sim.soc(v);
            } else {
              const tr = v.trip!;
              tBegin = tripEnd(tr) + queueWaitEstimate(sim, v.station, session);
              s0 = (v.tripE0 - (p.kwh_per_km * tripDist(tr)) / 1000) / C;
            }
          }
          const tEnd = tBegin + sim.chargeTime(Math.max(0, s0), v.targetSoc, kw);
          occupy(z, tBegin, tEnd);
          arrive(z, Math.max(s0, v.targetSoc), tEnd);
          break;
        }
      }
    }
    const res = solveFluid(lp, data, run);
    diag.lpSolves++; diag.lpRows = res.rows; diag.lpCols = res.cols;
    if (!res.optimal) { diag.lpFailed++; return; }

    /** 流量加上次的余数后向下取整，余数留到下次 */
    const whole = (key: string, n: number): number => {
      const total = n + (carry.get(key) ?? 0);
      const cnt = Math.floor(total + 1e-9);
      carry.set(key, total - cnt);
      return cnt;
    };
    /** 在 i 区的空闲车里取电量离第 k 档最近的 cnt 辆；用过的不再取 */
    const pick = (i: number, k: number, cnt: number, ok: (v: Vehicle) => boolean): Vehicle[] => {
      const s = sOf(k);
      const cand = idle[i].filter((v) => v.state === VS.IDLE && ok(v));
      cand.sort((a, b) => Math.abs(sim.soc(a) - s) - Math.abs(sim.soc(b) - s) || a.id - b.id);
      return cand.slice(0, cnt);
    };
    // 充电
    if (o.lp_charges) for (const f of res.charges0) {
      const cnt = whole(`c:${f.i}:${f.k}:${f.k2}`, f.n);
      if (cnt === 0) continue;
      diag.chargesAsked += cnt;
      const target = sOf(f.k2);
      // 电量已经接近目标的车不派（挑车按"离第 k 档最近"，可能挑到电量更高的）
      for (const v of pick(f.i, f.k, cnt, (x) => sim.soc(x) < target - 0.5 / (K - 1))) if (doCharge(sim, v, target)) diag.chargesDone++;
    }
    // 调度：目的地取目的区内"未来半小时预测需求 − 本轮已派来的车"最大的规划分区
    if (o.lp_moves && res.moves0.length > 0) {
      forecastWindow(env, now, 1800, needP);
      const reserve = Math.max(o.min_soc_after, c.threshold) * C;
      for (const f of res.moves0) {
        const cnt = whole(`m:${f.i}:${f.j}:${f.k}`, f.n);
        if (cnt === 0) continue;
        diag.movesAsked += cnt;
        for (const v of pick(f.i, f.k, cnt, () => true)) {
          let best = -1;
          for (const pz of plansIn[f.j]) if (best < 0 || needP[pz] > needP[best]) best = pz;
          if (best < 0) continue;
          const from = zp.ofNode[v.node], node = zp.rep[best];
          if (node === v.node) continue;
          if (sim.energy(v) - sim.energyFor(reb.dist(from, best), reb.time(from, best)) < reserve) continue;
          if (!sim.rebalance(v, node)) continue;
          needP[best] -= 1; diag.movesDone++;
          if (o.learn && v.trip) segR[v.id] -= cpm() * tripDist(v.trip);
        }
      }
    }
  };

  const BIG_S = 10 * d.max_pickup_s + o.soc_weight;
  const BIG_V = 2e4;
  const policy: R5Policy = {
    name, matchInterval: o.interval, planInterval: o.plan_interval, diag,
    valueTable: () => V,
    fluidData: () => data,
    init(sim) {
      simRef = sim;
      index = new VehicleIndex(sim); reb.init(sim);
      const zc = sim.w.zones.coarse, zp = sim.w.zones.plan, p2c = sim.w.zones.planToCoarse;
      nz = zc.count; C = sim.p.battery_kwh; tStart = sim.eng.now;
      pbar = sim.p.price_by_hour.reduce((a, b) => a + b, 0) / sim.p.price_by_hour.length;
      planBuf = new Float64Array(zp.count); needP = new Float64Array(zp.count);
      plansIn = Array.from({ length: nz }, () => []);
      for (let pz = 0; pz < zp.count; pz++) plansIn[p2c[pz]].push(pz);
      data = fluidDataFromSim(sim, env.history!, K, dt, o.mix_mass);
      if (o.value === 'lp') {
        const day = dayPlan(sim);
        diag.day = day;
        if (!day.optimal) throw new Error(`全日规划没有解到最优（状态 ${day.status}）`);
        V = ValueTable.fromDuals(day.dual, nz, K, Math.round(o.day_s / o.day_dt), o.day_dt, tStart, C * pbar);
      } else if (o.value === 'table') {
        V = ValueTable.fromData(env.valueTable!);
        if (V.nz !== nz) throw new Error(`价值表的分区数 ${V.nz} 与当前的粗分区数 ${nz} 不一致`);
      }
      const n = sim.vehicles.length;
      segT = new Float64Array(n).fill(-1); segS = new Float64Array(n); segR = new Float64Array(n); segE = new Float64Array(n).fill(NaN); segD = new Float64Array(n);
      segZ = new Int32Array(n);
      if (o.learn) for (const v of sim.vehicles) openSeg(sim, v);
      reb.onMove = o.learn ? (s, v) => { if (v.trip) segR[v.id] -= cpm() * tripDist(v.trip); } : undefined;
    },
    onBatch(sim) {
      if (!V || !o.value_in_matching) {
        batchMatch(sim, index, d, (_q, cand) => BIG_S - cand.eta + o.soc_weight * sim.soc(cand.v));
        return;
      }
      const zc = sim.w.zones.coarse, now = sim.eng.now, table = V;
      const scale = sim.travel.expected(now, CAR);
      batchMatch(sim, index, d, (q, cand) => {
        const v = cand.v, s = sim.soc(v);
        const tEnd = now + cand.eta + sim.p.board_s + q.tripTime * scale + sim.p.alight_s;
        const s2 = s - sim.energyFor(cand.dist + q.tripDist, cand.ff + q.tripTime) / C;
        const gain = sim.fareOf(q) - cpm() * (cand.dist + q.tripDist)
          + table.get(zc.ofNode[q.d], s2, tEnd) - table.get(zc.ofNode[sim.availNode(v)], s, now) - o.wait_cost_per_s * cand.eta;
        if (o.allow_skip && gain < 0) return null;
        return BIG_V + gain;
      }, o.learn ? (q, cand) => { segR[cand.v.id] += sim.fareOf(q) - cpm() * (cand.dist + q.tripDist); } : undefined);
    },
    onPlan(sim) {
      if ((planTick++ * o.plan_interval) % o.lp_interval === 0) lpStep(sim);
      if (o.local_rebalance) reb.plan(sim);
    },
    onIdle(sim, v) {
      if (o.learn) { closeSeg(sim, v); openSeg(sim, v); }
      if (sim.soc(v) < c.threshold) doCharge(sim, v, c.target);
    },
  };
  return policy;
}
