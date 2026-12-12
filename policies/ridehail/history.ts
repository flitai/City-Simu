// 历史样本：把若干天的订单按粗分区汇总成流体模型要用的统计量。
// 设计见 docs/dispatch/20-ridehail-design.md 第 3.2 节。
//
// 策略用的历史样本由训练种子生成（与评估种子不重叠）；事后上界用评估当天的订单本身。
// 两者走同一个汇总函数，区别只在喂进来的是哪几天的订单。
import { CAR, routeDist, routeTime, type Search } from '../../sim-core/routing.ts';

export const HOURS = 24;
export const BINS = 96;
export const BIN_S = 900;

/** 可以直接写成 JSON 的汇总结果。下标约定：钟点 h、起点 i、终点 j，nz 是分区数 */
export interface TripStats {
  nz: number;
  /** 汇总了几天 */
  days: number;
  /** [h·nz + i]：订单数（各天之和） */
  count: number[];
  /** [h·nz + i]：车费之和（元）、载客路程之和（米） */
  fareSum: number[];
  distSum: number[];
  /** [h·nz + i]：该钟点该起点的终点、到各终点的订单数和车费之和（元），按终点下标升序 */
  destJ: number[][];
  destN: number[][];
  destFare: number[][];
  /** [i·nz + j]：订单数、自由流行程时间之和（秒）、路程之和（米），不分钟点 */
  odCount: number[];
  odTime: number[];
  odDist: number[];
  /** [b·nz + i]：一天里第 b 个 15 分钟时段的订单数（各天之和） */
  binCount: number[];
  /** 寻不到路的订单数（不计入上面各项） */
  unroutable: number;
}

export function emptyStats(nz: number): TripStats {
  const z = (n: number) => new Array<number>(n).fill(0);
  return {
    nz, days: 0, count: z(HOURS * nz), fareSum: z(HOURS * nz), distSum: z(HOURS * nz),
    destJ: Array.from({ length: HOURS * nz }, () => []), destN: Array.from({ length: HOURS * nz }, () => []), destFare: Array.from({ length: HOURS * nz }, () => []),
    odCount: z(nz * nz), odTime: z(nz * nz), odDist: z(nz * nz), binCount: z(BINS * nz), unroutable: 0,
  };
}

/**
 * 把一天的订单加进统计。
 * zoneOf：节点 → 分区下标；fare(路程米, 自由流秒, 下单时刻)：这一单的车费估计。
 * 每单做一次寻路，13 万单约十几秒。
 */
export function addDay(
  st: TripStats, reqs: readonly { t: number; o: number; d: number }[], search: Search,
  zoneOf: ArrayLike<number>, fare: (distM: number, ffS: number, t: number) => number,
): void {
  const nz = st.nz;
  const dest = new Map<number, number>(), destF = new Map<number, number>();
  for (const r of reqs) {
    const route = search.route(r.o, r.d, CAR);
    if (!route) { st.unroutable++; continue; }
    const ff = routeTime(route), dist = routeDist(route);
    const i = zoneOf[r.o], j = zoneOf[r.d];
    const sod = (((r.t % 86400) + 86400) % 86400);
    const h = Math.floor(sod / 3600), b = Math.floor(sod / BIN_S);
    const hi = h * nz + i;
    const f = fare(dist, ff, r.t);
    st.count[hi]++; st.fareSum[hi] += f; st.distSum[hi] += dist;
    dest.set(hi * nz + j, (dest.get(hi * nz + j) ?? 0) + 1);
    destF.set(hi * nz + j, (destF.get(hi * nz + j) ?? 0) + f);
    st.odCount[i * nz + j]++; st.odTime[i * nz + j] += ff; st.odDist[i * nz + j] += dist;
    st.binCount[b * nz + i]++;
  }
  // 并入稀疏的终点表
  const keys = [...dest.keys()].sort((a, b) => a - b);
  for (const key of keys) {
    const hi = Math.floor(key / nz), j = key % nz, n = dest.get(key)!;
    const js = st.destJ[hi], ns = st.destN[hi], fs = st.destFare[hi];
    let p = js.indexOf(j);
    if (p < 0) {
      p = js.length;
      while (p > 0 && js[p - 1] > j) p--;
      js.splice(p, 0, j); ns.splice(p, 0, 0); fs.splice(p, 0, 0);
    }
    ns[p] += n; fs[p] += destF.get(key)!;
  }
  st.days++;
}

/**
 * 起点 i、钟点 h 的终点分布：按订单数从多到少取到累计份额达到 mass 为止，再归一。同时给出到各终点的平均车费。
 * 订单数相同时终点下标小的在前，保证结果确定。没有样本时返回空。
 */
export function destMix(st: TripStats, h: number, i: number, mass: number): { j: number[]; p: number[]; fare: number[] } {
  const js = st.destJ[h * st.nz + i], ns = st.destN[h * st.nz + i], fs = st.destFare[h * st.nz + i];
  const total = ns.reduce((a, b) => a + b, 0);
  if (total <= 0) return { j: [], p: [], fare: [] };
  const order = js.map((_, k) => k).sort((a, b) => ns[b] - ns[a] || js[a] - js[b]);
  const pick: number[] = [];
  let acc = 0;
  for (const k of order) { pick.push(k); acc += ns[k]; if (acc >= mass * total) break; }
  pick.sort((a, b) => js[a] - js[b]);
  return { j: pick.map((k) => js[k]), p: pick.map((k) => ns[k] / acc), fare: pick.map((k) => fs[k] / ns[k]) };
}
