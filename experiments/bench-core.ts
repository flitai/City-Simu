// 内核基座在真实路网上的量化验收：连通性、寻路正确性与耗时、分区规模。
// 用法：npx tsx experiments/bench-core.ts [城市]
import { loadCity } from '../shared/config.ts';
import { loadRoadGraph } from '../shared/roads.ts';
import { Router, CAR, BIKE, routeTime, routeDist } from '../sim-core/routing.ts';
import { Zones } from '../sim-core/zones.ts';
import { Rng } from '../sim-core/rng.ts';

const city = loadCity(process.argv[2] ?? 'beijing');
let t0 = performance.now();
const graph = loadRoadGraph(city);
console.log(`加载路网 ${graph.n} 节点，${(performance.now() - t0).toFixed(0)} ms`);
t0 = performance.now();
const router = new Router(graph);
console.log(`建 Router ${(performance.now() - t0).toFixed(0)} ms；有向边 ${router.to.length}；最大连通分量 ${router.mainSize} 节点（${(router.mainSize / router.n * 100).toFixed(2)}%）；分量数 ${new Set(router.comp).size}`);
let iso = 0; for (let i = 0; i < router.n; i++) if (router.off[i + 1] === router.off[i]) iso++;
console.log(`孤立节点 ${iso}`);
t0 = performance.now();
const zones = new Zones(router, graph.lon, graph.lat);
console.log(`分区 ${(performance.now() - t0).toFixed(0)} ms；分辨率 8: ${zones.demand.count}，7: ${zones.plan.count}，6: ${zones.coarse.count}`);

const rng = new Rng(20261212);
const main: number[] = []; for (let i = 0; i < router.n; i++) if (router.inMain(i)) main.push(i);
const pairs: [number, number][] = Array.from({ length: 2000 }, () => [main[rng.int(main.length)], main[rng.int(main.length)]]);

// 正确性：新 A* 与全图 Dijkstra（reach 到无穷）对照
const s = router.newSearch();
let maxErr = 0;
for (let i = 0; i < 50; i++) {
  const [a, b] = pairs[i];
  s.reach(a, CAR, Infinity);
  const truth = s.timeTo(b);
  const r = router.route(a, b, CAR)!;
  maxErr = Math.max(maxErr, Math.abs(routeTime(r) - truth) / truth);
}
console.log(`A* 对全图 Dijkstra 的最大相对误差 ${maxErr.toExponential(2)}（50 对）`);

for (const [name, cls] of [['汽车', CAR], ['电动自行车', BIKE]] as const) {
  t0 = performance.now();
  let sumT = 0, sumD = 0, sumN = 0;
  for (const [a, b] of pairs) { const r = router.route(a, b, cls)!; sumT += routeTime(r); sumD += routeDist(r); sumN += r.nodes.length; }
  const ms = (performance.now() - t0) / pairs.length;
  console.log(`${name} A*：${ms.toFixed(3)} ms/次（随机点对 ${pairs.length} 个，平均 ${(sumD / pairs.length / 1000).toFixed(1)} km、${(sumT / pairs.length / 60).toFixed(1)} 分钟自由流、${(sumN / pairs.length).toFixed(0)} 个节点，平均速度 ${(sumD / sumT * 3.6).toFixed(1)} km/h）`);
}
// 旧实现对照
t0 = performance.now();
for (let i = 0; i < 200; i++) graph.route(pairs[i][0], pairs[i][1], 22.3);
console.log(`旧 RoadGraph.route：${((performance.now() - t0) / 200).toFixed(3)} ms/次（200 对）`);

// 短途（典型订单 3 到 10 公里）
const short: [number, number][] = [];
while (short.length < 2000) { const a = main[rng.int(main.length)]; const b = graph.randomNear(a, 3000, 10000); if (router.inMain(b)) short.push([a, b]); }
t0 = performance.now();
let sd = 0; for (const [a, b] of short) sd += routeDist(router.route(a, b, CAR)!);
console.log(`汽车 A*（3 到 10 公里直线距离）：${((performance.now() - t0) / short.length).toFixed(3)} ms/次，平均路程 ${(sd / short.length / 1000).toFixed(1)} km`);

for (const maxT of [300, 600, 900]) {
  t0 = performance.now(); let cnt = 0;
  for (let i = 0; i < 500; i++) cnt += s.reach(pairs[i][0], CAR, maxT);
  console.log(`有界 Dijkstra（${maxT} 秒）：${((performance.now() - t0) / 500).toFixed(3)} ms/次，平均定标 ${(cnt / 500).toFixed(0)} 个节点`);
}
t0 = performance.now();
for (let i = 0; i < 20; i++) s.reach(pairs[i][0], CAR, Infinity);
console.log(`全图 Dijkstra：${((performance.now() - t0) / 20).toFixed(1)} ms/次`);
t0 = performance.now();
const m = router.matrix(zones.plan.rep, CAR);
let inf = 0; for (const v of m.time) if (!Number.isFinite(v)) inf++;
console.log(`规划分区行程时间矩阵 ${m.k}×${m.k}：${(performance.now() - t0).toFixed(0)} ms，不可达 ${inf} 项`);
