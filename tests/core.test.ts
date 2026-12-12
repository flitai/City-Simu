import test from 'node:test';
import assert from 'node:assert/strict';
import { Rng, cumulative } from '../sim-core/rng.ts';
import { Engine } from '../sim-core/engine.ts';
import { CAR, BIKE, routeTime, routeDist } from '../sim-core/routing.ts';
import { Zones } from '../sim-core/zones.ts';
import { gridGraph, gridRouter, naiveDijkstra } from './helpers.ts';
import { Router } from '../sim-core/routing.ts';
import { RoadGraph } from '../shared/roads.ts';
import { LocalProjection } from '../shared/geo.ts';

test('随机数：同种子同序列，不同标签的子流不同', () => {
  const a = new Rng(42), b = new Rng(42);
  for (let i = 0; i < 100; i++) assert.equal(a.u32(), b.u32());
  const d1 = new Rng(42).derive('demand'), d2 = new Rng(42).derive('demand'), d3 = new Rng(42).derive('policy');
  const s1 = Array.from({ length: 8 }, () => d1.u32()), s2 = Array.from({ length: 8 }, () => d2.u32()), s3 = Array.from({ length: 8 }, () => d3.u32());
  assert.deepEqual(s1, s2);
  assert.notDeepEqual(s1, s3);
});

test('随机数：各分布的样本均值接近理论值', () => {
  const r = new Rng(7);
  const mean = (f: () => number, n = 200000) => { let s = 0; for (let i = 0; i < n; i++) s += f(); return s / n; };
  assert.ok(Math.abs(mean(() => r.next()) - 0.5) < 0.005);
  assert.ok(Math.abs(mean(() => r.normal())) < 0.01);
  assert.ok(Math.abs(mean(() => r.exp(3)) - 3) < 0.05);
  assert.ok(Math.abs(mean(() => r.poisson(4.2)) - 4.2) < 0.03);
  assert.ok(Math.abs(mean(() => r.poisson(80)) - 80) < 0.2);
  assert.ok(Math.abs(mean(() => r.gamma(2.5, 2)) - 5) < 0.05);
  assert.ok(Math.abs(mean(() => r.gamma(0.5, 2)) - 1) < 0.03);
  assert.ok(Math.abs(mean(() => r.lognormalMeanCv(10, 0.5)) - 10) < 0.1);
  const cum = cumulative([1, 0, 3]);
  const cnt = [0, 0, 0];
  for (let i = 0; i < 40000; i++) cnt[r.pickCum(cum)]++;
  assert.equal(cnt[1], 0);
  assert.ok(Math.abs(cnt[2] / cnt[0] - 3) < 0.15);
});

test('事件队列：按时间执行，同时刻按加入顺序', () => {
  const e = new Engine();
  const log: string[] = [];
  e.at(5, () => log.push('b1'));
  e.at(1, () => { log.push('a'); e.after(4, () => log.push('b3')); });
  e.at(5, () => log.push('b2'));
  e.at(9, () => log.push('c'));
  e.runUntil(5);
  assert.deepEqual(log, ['a', 'b1', 'b2', 'b3']);
  assert.equal(e.now, 5);
  e.runUntil(100);
  assert.deepEqual(log, ['a', 'b1', 'b2', 'b3', 'c']);
  assert.equal(e.now, 100);
});

test('事件队列：周期事件', () => {
  const e = new Engine();
  let n = 0;
  e.every(10, 0, () => n++);
  e.runUntil(95);
  assert.equal(n, 10); // 0,10,...,90
});

test('寻路：A* 与朴素 Dijkstra 一致（汽车和电动自行车）', () => {
  const r = gridRouter();
  const rng = new Rng(1);
  for (const cls of [CAR, BIKE] as const) {
    for (let t = 0; t < 40; t++) {
      const s = rng.int(r.n), g = rng.int(r.n);
      const truth = naiveDijkstra(r, s, cls)[g];
      const route = r.route(s, g, cls)!;
      assert.ok(Math.abs(routeTime(route) - truth) < 1e-6 * Math.max(1, truth), `类别 ${cls} ${s}->${g}`);
      // 路径首尾正确，累计量单调，相邻节点确有路段相连
      assert.equal(route.nodes[0], s); assert.equal(route.nodes[route.nodes.length - 1], g);
      for (let i = 1; i < route.nodes.length; i++) {
        assert.ok(route.cumT[i] > route.cumT[i - 1]); assert.ok(route.cumD[i] > route.cumD[i - 1]);
        let linked = false;
        for (let e = r.off[route.nodes[i - 1]]; e < r.off[route.nodes[i - 1] + 1]; e++) if (r.to[e] === route.nodes[i]) linked = true;
        assert.ok(linked);
      }
    }
  }
});

test('寻路：有界 Dijkstra 的结果与朴素 Dijkstra 一致，且不越界', () => {
  const r = gridRouter();
  const s = r.newSearch();
  const src = 37, maxT = 150;
  const truth = naiveDijkstra(r, src, CAR);
  const cnt = s.reach(src, CAR, maxT);
  let expected = 0;
  for (let i = 0; i < r.n; i++) {
    if (truth[i] <= maxT) { expected++; assert.ok(Math.abs(s.timeTo(i) - truth[i]) < 1e-6); }
    else assert.equal(s.timeTo(i), Infinity);
  }
  assert.equal(cnt, expected);
  for (let i = 1; i < cnt; i++) assert.ok(s.timeTo(s.reached[i]) >= s.timeTo(s.reached[i - 1]));
});

test('寻路：电动自行车在所有路段同速，最短时间路径等于最短距离路径', () => {
  const r = gridRouter();
  const route = r.route(0, r.n - 1, BIKE)!;
  assert.ok(Math.abs(routeDist(route) - 11 * 500 * 2) < 1);
  assert.ok(Math.abs(routeTime(route) - routeDist(route) / 5.5) < 1e-3);
});

test('寻路（应失败对照）：不连通的两点返回 null，nearestMain 只返回主分量节点', () => {
  // 两个互不相连的方格：左边 3×3，右边远处一条孤立路段
  const proj = new LocalProjection(116.4, 39.9);
  const nodes: [number, number][] = [];
  for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) nodes.push(proj.toLonLat(i * 300, j * 300));
  nodes.push(proj.toLonLat(5000, 0), proj.toLonLat(5300, 0));
  const edges: [number, number, number][] = [];
  for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) {
    if (i < 2) edges.push([j * 3 + i, j * 3 + i + 1, 30]);
    if (j < 2) edges.push([j * 3 + i, (j + 1) * 3 + i, 30]);
  }
  edges.push([9, 10, 30]);
  const r = new Router(new RoadGraph(proj, { version: 1, nodes, edges }, 't'));
  assert.equal(r.mainSize, 9);
  assert.equal(r.route(0, 10, CAR), null);
  assert.ok(r.inMain(r.nearestMain(5100, 0)));
  assert.equal(r.nearestMain(5100, 0), 2); // 主分量里离它最近的是 (600, 0)
});

test('分区：三层 H3 严格嵌套，每个主分量节点都有分区', () => {
  const g = gridGraph(30, 30, 400);
  const r = new Router(g);
  const z = new Zones(r, g.lon, g.lat);
  assert.ok(z.demand.count > z.plan.count && z.plan.count >= z.coarse.count);
  for (let i = 0; i < r.n; i++) {
    assert.ok(z.demand.ofNode[i] >= 0);
    assert.equal(z.plan.ofNode[i], z.demandToPlan[z.demand.ofNode[i]]);
    assert.equal(z.coarse.ofNode[i], z.planToCoarse[z.plan.ofNode[i]]);
  }
  for (let c = 0; c < z.demand.count; c++) assert.equal(z.demand.ofNode[z.demand.rep[c]], c);
  assert.ok(z.demand.ring(0, 1).includes(0));
});
