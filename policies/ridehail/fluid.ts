// 流体模型：在"粗分区 × 电量档 × 时段"上的时间展开网络流线性规划。
// 模型的定义见 docs/dispatch/20-ridehail-design.md 第 3.1 节。与该稿有一处不同（已记入决策日志的修正）：
// 服务变量按起讫对建，每个 (时段, 起点, 终点) 一条需求约束，而不是按起点建、按终点分布分摊。
// 原因：按起点建的变量每列有几十个非零元，HiGHS 内点法构造起始基时矩阵分解的填充会把 WebAssembly 的内存用尽。
//
// 三种用法共用 solveFluid：事后上界（experiments/ub.ts）、全日规划（取对偶变量作价值表）、滚动规划（R5、R6）。
// 区别只在 FluidRun 里给的数据和参数。
import { CAR } from '../../sim-core/routing.ts';
import type { RideSim } from '../../sim-core/ridehail.ts';
import { LpBuilder, type LpSolver } from '../solvers/lp.ts';
import { destMix, HOURS, type TripStats } from './history.ts';

/** 与当前车队状态无关的数据：路网、充电站、需求的统计结构、车辆参数 */
export interface FluidData {
  nz: number;
  /** 电量档数；第 k 档的电量状态是 k/(K−1) */
  K: number;
  /** 时段长，秒 */
  dt: number;
  /** 每个区可以调往的相邻区 */
  nbr: number[][];
  /** [i·nz + j] 区域代表节点之间的自由流时间（秒）和路程（米） */
  moveTime: Float64Array;
  moveDist: Float64Array;
  /** i 区的车去哪个区充电（有桩的区是它自己，没桩的区是离它最近的站所在的区；全城没有桩时为 −1） */
  chargeZone: Int32Array;
  /** 各区的桩数和充电功率（千瓦，已取桩和车端的较小值） */
  ports: Float64Array;
  kw: Float64Array;
  /** i 区内各节点到最近充电站的平均自由流时间（秒）和路程（米） */
  accTime: Float64Array;
  accDist: Float64Array;
  /** [h·nz + i] 该钟点该起点的终点、各终点的份额（已截断并归一）、到各终点的平均车费（元） */
  mixJ: number[][];
  mixP: number[][];
  mixFare: number[][];
  /** [i·nz + j] 订单的平均自由流行程时间（秒）和路程（米）；没有样本的起讫对为 0，也不会出现在终点分布里 */
  odTime: Float64Array;
  odDist: Float64Array;
  battery_kwh: number;
  kwh_per_km: number;
  aux_kw: number;
  cost_per_km: number;
  board_s: number;
  alight_s: number;
  price_by_hour: number[];
  /** 24 个钟点各自的期望行驶时间倍数 */
  scale_by_hour: number[];
  /** 从电量状态 s0 充到 s1 要多少秒 */
  chargeTime(s0: number, s1: number, kw: number): number;
}

export interface FluidRun {
  /** 时域起点的绝对时刻，秒 */
  t0: number;
  /** 时段数 */
  T: number;
  /** [t·nz + i] 时段 t 内起点在 i 的订单数 */
  lambda: Float64Array;
  /** [(t·nz + i)·K + k] 外来的车流 */
  inflow: Float64Array;
  /** [t·nz + i] 已经被占用的桩时间，以"桩·时段"为单位 */
  portUsed: Float64Array;
  /** 时域末端一辆车的价值。tAbs 是它到达的绝对时刻 */
  terminal(i: number, k: number, tAbs: number): number;
  /** 区内接驾的时间（自由流秒）和路程（米） */
  pick_s: number;
  pick_m: number;
  /** 桩的可用时间比例 */
  eta: number;
  /** 保留电量 */
  smin: number;
}

export interface FluidResult {
  optimal: boolean;
  status: number;
  objective: number;
  rows: number; cols: number; nonzeros: number;
  /** 服务的订单总数，以及按时段的分解 */
  served: number;
  servedByT: Float64Array;
  /** 调度的车次、充电的车次、充入的电量（千瓦时）、电费（元） */
  moves: number;
  charges: number;
  chargedKwh: number;
  energyCost: number;
  /** 车费收入、里程成本（元） */
  revenue: number;
  kmCost: number;
  /** 进入终端的车辆数和终端价值。车辆数应等于外来车流之和 */
  terminalMass: number;
  terminalValue: number;
  /** [(t·nz + i)·K + k] 守恒约束的对偶变量：该状态多一辆车，目标值增加多少 */
  dual: Float64Array;
  /** 第一个时段的调度和充电流量（车辆数，可以是小数），只列大于 1e−6 的 */
  moves0: { i: number; j: number; k: number; n: number }[];
  charges0: { i: number; k: number; k2: number; n: number }[];
  /** [i·K + k] 全时域内从 i 区第 k 档出发去充电的车次 */
  chargeFrom: Float64Array;
  /** [t] 各时段开始充电的车次、被占用的桩时间（桩·时段） */
  chargeStartsByT: Float64Array;
}

const SERVE = 0, MOVE = 1, CHARGE = 2, WAIT = 3;
const EPS = 1e-9;

export function solveFluid(lp: LpSolver, d: FluidData, r: FluidRun): FluidResult {
  const { nz, K, dt } = d, T = r.T;
  const C = d.battery_kwh;
  const nS = T * nz * K;
  const cons = (i: number, k: number, t: number) => (t * nz + i) * K + k;
  const hourOf = (t: number) => Math.floor(((((r.t0 + t * dt) % 86400) + 86400) % 86400) / 3600);
  // 需求约束：每个 (时段, 起点, 终点) 一条。demOff[t·nz + i] 是该时段该起点的第一条的行号
  const demOff = new Int32Array(T * nz + 1);
  for (let t = 0; t < T; t++) {
    const h = hourOf(t);
    for (let i = 0; i < nz; i++) demOff[t * nz + i + 1] = demOff[t * nz + i] + (r.lambda[t * nz + i] > 0 ? d.mixJ[h * nz + i].length : 0);
  }
  const nD = demOff[T * nz];
  const rowDem = (i: number, t: number, q: number) => nS + demOff[t * nz + i] + q;
  const capIdx = new Int32Array(nz).fill(-1);
  let nc = 0;
  for (let i = 0; i < nz; i++) if (d.ports[i] > 0) capIdx[i] = nc++;
  const rowCap = (i: number, t: number) => nS + nD + t * nc + capIdx[i];
  const numRows = nS + nD + T * nc;
  const sOf = (k: number) => k / (K - 1);

  const b = new LpBuilder();
  // 每列的说明：种类、起点区、电量档、时段、附加量（调度的目的区或充电的目标档）
  const kind: number[] = [], ci: number[] = [], ck: number[] = [], ct: number[] = [], ca: number[] = [];
  // 每列的收益分解，读解时用
  const cRev: number[] = [], cKm: number[] = [], cEnergy: number[] = [], cKwh: number[] = [], cTermV: number[] = [], cTermM: number[] = [];
  let termV = 0, termM = 0;

  /** 当前列有 w 份流量在历时 D 秒后以电量 sAfter 到达 j 区：按比例拆到相邻两个时段、两个电量档 */
  const arrive = (j: number, sAfter: number, t: number, D: number, w: number) => {
    const x = D / dt;
    let fx = Math.floor(x), ft = x - fx;
    if (ft < EPS) ft = 0; else if (ft > 1 - EPS) { fx++; ft = 0; }
    const y = Math.min(1, Math.max(0, sAfter)) * (K - 1);
    let k1 = Math.floor(y), fk = y - k1;
    if (fk < EPS) fk = 0; else if (fk > 1 - EPS) { k1++; fk = 0; }
    if (k1 >= K - 1) { k1 = K - 1; fk = 0; }
    for (let a = 0; a < 2; a++) {
      const wt = a === 0 ? 1 - ft : ft;
      if (wt <= 0) continue;
      const tt = t + fx + a;
      for (let c = 0; c < 2; c++) {
        const wk = c === 0 ? 1 - fk : fk;
        if (wk <= 0) continue;
        const ww = w * wt * wk, kk = k1 + c;
        if (tt < T) b.put(cons(j, kk, tt), -ww);
        else { termV += ww * r.terminal(j, kk, r.t0 + tt * dt); termM += ww; }
      }
    }
  };
  const end = (kd: number, i: number, k: number, t: number, a: number, rev: number, km: number, energy: number, kwh: number) => {
    b.endCol(rev - km - energy + termV);
    kind.push(kd); ci.push(i); ck.push(k); ct.push(t); ca.push(a);
    cRev.push(rev); cKm.push(km); cEnergy.push(energy); cKwh.push(kwh); cTermV.push(termV); cTermM.push(termM);
    termV = 0; termM = 0;
  };

  const perKm = d.kwh_per_km / 1000, cpm = d.cost_per_km / 1000;
  for (let t = 0; t < T; t++) {
    const h = hourOf(t);
    const sc = d.scale_by_hour[h], price = d.price_by_hour[h];
    for (let i = 0; i < nz; i++) {
      const lam = r.lambda[t * nz + i];
      const mj = d.mixJ[h * nz + i], mf = d.mixFare[h * nz + i];
      const cz = d.chargeZone[i];
      for (let k = 0; k < K; k++) {
        const me = cons(i, k, t), s = sOf(k);
        // 服务：每个终点一个变量
        if (k >= 1 && lam > 0) for (let q = 0; q < mj.length; q++) {
          const j = mj[q], dist = r.pick_m + d.odDist[i * nz + j];
          const D = r.pick_s * sc + d.board_s + d.odTime[i * nz + j] * sc + d.alight_s;
          const e = (dist * perKm + (d.aux_kw * D) / 3600) / C;
          if (s - e < r.smin - EPS) continue;
          b.put(me, 1);
          arrive(j, s - e, t, D, 1);
          b.put(rowDem(i, t, q), 1);
          end(SERVE, i, k, t, j, mf[q], cpm * dist, 0, 0);
        }
        // 调度
        if (k >= 1) for (const j of d.nbr[i]) {
          const D = d.moveTime[i * nz + j] * sc, dist = d.moveDist[i * nz + j];
          if (!Number.isFinite(D)) continue;
          const e = (dist * perKm + (d.aux_kw * D) / 3600) / C;
          if (s - e < r.smin - EPS) continue;
          b.put(me, 1);
          arrive(j, s - e, t, D, 1);
          end(MOVE, i, k, t, j, 0, cpm * dist, 0, 0);
        }
        // 充电
        if (cz >= 0) for (let k2 = k + 1; k2 < K; k2++) {
          // 最低档的车按"已经在站边"处理，否则它哪里也去不了
          const aT = k === 0 ? 0 : d.accTime[i] * sc, aD = k === 0 ? 0 : d.accDist[i];
          const s0 = s - (aD * perKm + (d.aux_kw * aT) / 3600) / C;
          if (s0 < 0) continue;
          const dur = d.chargeTime(s0, sOf(k2), d.kw[cz]);
          if (!Number.isFinite(dur) || dur <= 0) continue;
          b.put(me, 1);
          arrive(cz, sOf(k2), t, aT + dur, 1);
          for (let m = 0; t + m < T; m++) {
            const lo = Math.max(aT, m * dt), hi = Math.min(aT + dur, (m + 1) * dt);
            if (m * dt >= aT + dur) break;
            if (hi > lo) b.put(rowCap(cz, t + m), (hi - lo) / dt);
          }
          const kwh = (sOf(k2) - s0) * C;
          end(CHARGE, i, k, t, k2, 0, cpm * aD, price * kwh, kwh);
        }
        // 原地等一个时段
        b.put(me, 1);
        arrive(i, s, t, dt, 1);
        end(WAIT, i, k, t, -1, 0, 0, 0, 0);
      }
    }
  }

  const rowLower = new Float64Array(numRows), rowUpper = new Float64Array(numRows);
  for (let n = 0; n < nS; n++) { rowLower[n] = r.inflow[n]; rowUpper[n] = r.inflow[n]; }
  for (let t = 0; t < T; t++) for (let i = 0; i < nz; i++) {
    const lam = r.lambda[t * nz + i];
    if (lam > 0) {
      const mp = d.mixP[hourOf(t) * nz + i];
      for (let q = 0; q < mp.length; q++) { rowLower[rowDem(i, t, q)] = -Infinity; rowUpper[rowDem(i, t, q)] = lam * mp[q]; }
    }
    if (capIdx[i] >= 0) {
      rowLower[rowCap(i, t)] = -Infinity;
      rowUpper[rowCap(i, t)] = Math.max(0, r.eta * d.ports[i] - r.portUsed[t * nz + i]);
    }
  }
  const prob = b.build(true, rowLower, rowUpper);
  const sol = lp.solve(prob);

  const out: FluidResult = {
    optimal: sol.optimal, status: sol.status, objective: sol.objective,
    rows: numRows, cols: prob.numCols, nonzeros: prob.index.length,
    served: 0, servedByT: new Float64Array(T), moves: 0, charges: 0, chargedKwh: 0, energyCost: 0, revenue: 0, kmCost: 0,
    terminalMass: 0, terminalValue: 0,
    dual: sol.rowDual.slice(0, nS),
    moves0: [], charges0: [], chargeFrom: new Float64Array(nz * K), chargeStartsByT: new Float64Array(T),
  };
  for (let c = 0; c < prob.numCols; c++) {
    const x = sol.x[c];
    if (!(x > 0)) continue;
    out.revenue += x * cRev[c]; out.kmCost += x * cKm[c]; out.energyCost += x * cEnergy[c]; out.chargedKwh += x * cKwh[c];
    out.terminalMass += x * cTermM[c]; out.terminalValue += x * cTermV[c];
    if (kind[c] === SERVE) { out.served += x; out.servedByT[ct[c]] += x; }
    else if (kind[c] === MOVE) { out.moves += x; if (ct[c] === 0 && x > 1e-6) out.moves0.push({ i: ci[c], j: ca[c], k: ck[c], n: x }); }
    else if (kind[c] === CHARGE) {
      out.charges += x; out.chargeFrom[ci[c] * K + ck[c]] += x; out.chargeStartsByT[ct[c]] += x;
      if (ct[c] === 0 && x > 1e-6) out.charges0.push({ i: ci[c], k: ck[c], k2: ca[c], n: x });
    }
  }
  return out;
}

/** 把一辆电量状态为 soc 的车按比例拆到相邻两档，加到 arr[base + k] 上。w 是这辆车的份数 */
export function addBySoc(arr: Float64Array, base: number, K: number, soc: number, w = 1): void {
  const y = Math.min(1, Math.max(0, soc)) * (K - 1);
  let k = Math.floor(y), f = y - k;
  if (k >= K - 1) { k = K - 1; f = 0; }
  arr[base + k] += w * (1 - f);
  if (f > 0) arr[base + k + 1] += w * f;
}

/**
 * 从仿真对象和历史样本构造 FluidData。分区取粗分区（H3 分辨率 6）。
 * 只在策略初始化时调用一次：要对每个粗分区的代表节点做一次全图搜索。
 */
export function fluidDataFromSim(sim: RideSim, st: TripStats, K: number, dt: number, mixMass: number): FluidData {
  const zc = sim.w.zones.coarse, nz = zc.count, p = sim.p;
  if (st.nz !== nz) throw new Error(`历史样本的分区数 ${st.nz} 与粗分区数 ${nz} 不一致`);
  const m = sim.w.router.matrix(zc.rep, CAR);
  const nbr = Array.from({ length: nz }, (_, i) => zc.ring(i, 1).filter((j) => j !== i).sort((a, b) => a - b));
  // 充电站按区汇总
  const ports = new Float64Array(nz), kwSum = new Float64Array(nz);
  for (const s of sim.stations) {
    if (s.ports <= 0) continue;
    const z = zc.ofNode[s.node];
    ports[z] += s.ports; kwSum[z] += s.ports * Math.min(s.kw, p.vehicle_max_kw);
  }
  const kw = Float64Array.from(ports, (n, i) => (n > 0 ? kwSum[i] / n : 0));
  // 区内各节点到最近站的平均时间和路程；没桩的区的"充电区"取代表节点最近的站所在的区
  const accTime = new Float64Array(nz), accDist = new Float64Array(nz), cnt = new Float64Array(nz);
  const chargeZone = new Int32Array(nz).fill(-1);
  const buf: { si: number; ff: number; dist: number }[] = [];
  for (let z = 0; z < nz; z++) {
    for (const node of zc.nodes[z]) {
      const near = sim.nearStations(node, 1, buf);
      if (near.length === 0) continue;
      accTime[z] += near[0].ff; accDist[z] += near[0].dist; cnt[z]++;
    }
    if (cnt[z] > 0) { accTime[z] /= cnt[z]; accDist[z] /= cnt[z]; }
    if (ports[z] > 0) chargeZone[z] = z;
    else {
      const near = sim.nearStations(zc.rep[z], 1, buf);
      if (near.length > 0) chargeZone[z] = zc.ofNode[sim.stations[near[0].si].node];
    }
  }
  const odTime = new Float64Array(nz * nz), odDist = new Float64Array(nz * nz);
  for (let n = 0; n < nz * nz; n++) if (st.odCount[n] > 0) { odTime[n] = st.odTime[n] / st.odCount[n]; odDist[n] = st.odDist[n] / st.odCount[n]; }
  const mixJ: number[][] = [], mixP: number[][] = [], mixFare: number[][] = [];
  for (let h = 0; h < HOURS; h++) for (let i = 0; i < nz; i++) {
    const mx = destMix(st, h, i, mixMass);
    mixJ.push(mx.j); mixP.push(mx.p); mixFare.push(mx.fare);
  }
  return {
    nz, K, dt, nbr, moveTime: m.time, moveDist: m.dist, chargeZone, ports, kw, accTime, accDist,
    mixJ, mixP, mixFare, odTime, odDist,
    battery_kwh: p.battery_kwh, kwh_per_km: p.kwh_per_km, aux_kw: p.aux_kw, cost_per_km: p.cost_per_km,
    board_s: p.board_s, alight_s: p.alight_s, price_by_hour: p.price_by_hour,
    scale_by_hour: Array.from({ length: HOURS }, (_, h) => sim.travel.expected(h * 3600, CAR)),
    chargeTime: (s0, s1, kwv) => sim.chargeTime(s0, s1, kwv),
  };
}
