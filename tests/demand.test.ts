// 网约车需求生成器的单测（M2 的遗留项）。方格小城市 + 人工的用地分布：居住在西，就业在东，休闲在中间。
import test from 'node:test';
import assert from 'node:assert/strict';
import { gridGraph } from './helpers.ts';
import { makeWorld } from '../sim-core/world.ts';
import { Rng } from '../sim-core/rng.ts';
import { RideDemandModel, profileBins, type RideDemandParams } from '../demand/ridehail.ts';
import type { ZoneFeatures } from '../demand/features.ts';

// 20 × 20 个节点、间距 1 公里的方格，约 19 公里见方
const world = makeWorld(gridGraph(20, 20, 1000));
const zd = world.zones.demand;
const xOf = (node: number) => world.router.x[node];
const cx = Float64Array.from(zd.nodes, (a) => a.reduce((s, n) => s + xOf(n), 0) / a.length);
const norm = (a: Float64Array) => { const s = a.reduce((x, y) => x + y, 0); return a.map((v) => v / s); };
const FEATURES: ZoneFeatures = {
  resid: norm(Float64Array.from(cx, (x) => (x < -2000 ? 1 : 0.02))),
  work: norm(Float64Array.from(cx, (x) => (x > 2000 ? 1 : 0.02))),
  leisure: norm(Float64Array.from(cx, (x) => (Math.abs(x) <= 2000 ? 1 : 0.05))),
  raw: { resid_m2: new Float64Array(zd.count), commercial_m2: new Float64Array(zd.count), store_pois: new Float64Array(zd.count) },
};
const BASE: RideDemandParams = {
  orders_per_day: 6000,
  purposes: [
    { name: '通勤去程', share: 0.4, from: 'H', to: 'W', profile: [[8, 0.9, 1]] },
    { name: '通勤回程', share: 0.4, from: 'W', to: 'H', profile: [[18, 1.2, 1]] },
    { name: '其他', share: 0.2, from: 'A', to: 'A', profile: [[13, 4, 1]] },
  ],
  hubs: [],
  deterrence: { d0_m: 6000, d_min_m: 1000, planar: true },
  tidal: 1, day_level_cv: 0, zone_noise_cv: 0, zone_noise_rho: 0.7, patience_mean_s: 300, patience_cv: 0.6,
};
const gen = (p: Partial<RideDemandParams>, seed: number, days = 1) =>
  new RideDemandModel(world, FEATURES, { ...BASE, ...p }).generate(0, days * 86400, new Rng(seed).derive('demand:ride'));
const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;

test('需求生成：同种子逐项相同，换种子不同；订单按时间排序，编号连续，起讫点不同，耐心为正', () => {
  const a = gen({}, 1), b = gen({}, 1), c = gen({}, 2);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a.slice(0, 50), c.slice(0, 50));
  assert.ok(Math.abs(a.length - 6000) < 5 * Math.sqrt(6000), `一天 ${a.length} 单，应接近 6000`);
  for (let i = 0; i < a.length; i++) {
    assert.equal(a[i].id, i);
    assert.ok(a[i].t >= 0 && a[i].t < 86400);
    if (i > 0) assert.ok(a[i].t >= a[i - 1].t);
    assert.notEqual(a[i].o, a[i].d);
    assert.ok(a[i].patience > 0);
  }
});

test('日内曲线：离散到 96 个时段后总和为 1，峰在给定的钟点', () => {
  const p = profileBins([[8, 0.9, 1]]);
  assert.ok(Math.abs(p.reduce((x, y) => x + y, 0) - 1) < 1e-12);
  const peak = p.indexOf(Math.max(...p));
  assert.ok(peak === 31 || peak === 32, `峰在第 ${peak} 个时段，应在 8 点（第 31 或 32 个）`);
  // 跨午夜的分量要回绕：中心在 23.5 点的曲线，0 点到 1 点应当有量
  const q = profileBins([[23.5, 1, 1]]);
  assert.ok(q[0] + q[1] + q[2] + q[3] > 0.2);
});

test('潮汐：强度为 1 时早高峰通勤由西向东、晚高峰反向；对照（强度为 0）时没有方向性', () => {
  const shift = (tidal: number, purpose: number) => {
    const r = gen({ tidal }, 5, 3).filter((q) => q.purpose === purpose);
    return mean(r.map((q) => xOf(q.d) - xOf(q.o)));
  };
  const am = shift(1, 0), pm = shift(1, 1);
  assert.ok(am > 4000, `早高峰通勤平均东移 ${am.toFixed(0)} 米，应明显为正`);
  assert.ok(pm < -4000, `晚高峰通勤平均东移 ${pm.toFixed(0)} 米，应明显为负`);
  // 对照：两端都用居住和就业的平均，方向性应消失（三天约 7000 单，均值的标准误约 100 米）
  const am0 = shift(0, 0);
  assert.ok(Math.abs(am0) < 500, `潮汐为 0 时早高峰通勤平均东移 ${am0.toFixed(0)} 米，应接近 0`);
});

test('到达过程：关掉两个随机因子时逐日计数的方差约等于均值；打开后明显过度离散', () => {
  const dispersion = (p: Partial<RideDemandParams>) => {
    // 30 天，统计每天 8 点到 9 点的订单数
    const r = gen({ ...p, orders_per_day: 3000 }, 9, 30);
    const counts = new Array(30).fill(0);
    for (const q of r) { const d = Math.floor(q.t / 86400), h = (q.t % 86400) / 3600; if (h >= 8 && h < 9) counts[d]++; }
    const m = mean(counts);
    return { m, ratio: counts.reduce((s, c) => s + (c - m) ** 2, 0) / 29 / m };
  };
  const off = dispersion({});
  assert.ok(off.m > 200, `样本太少：每天 ${off.m} 单`);
  // 30 个样本的方差估计自身有约 26% 的相对误差，容差放到 0.4 到 1.9
  assert.ok(off.ratio > 0.4 && off.ratio < 1.9, `泊松情形的方差均值比 ${off.ratio.toFixed(2)}，应在 1 附近`);
  const on = dispersion({ day_level_cv: 0.15, zone_noise_cv: 0.35 });
  assert.ok(on.ratio > 3, `打开随机因子后方差均值比 ${on.ratio.toFixed(2)}，应明显大于 1`);
});

test('距离衰减：除以距离的核（planar）使行程更短；d0 越大行程越长', () => {
  const dist = (p: Partial<RideDemandParams>) => mean(gen({ tidal: 0, ...p }, 4).map((q) => Math.hypot(xOf(q.d) - xOf(q.o), world.router.y[q.d] - world.router.y[q.o])));
  const planar = dist({}), flat = dist({ deterrence: { ...BASE.deterrence, planar: false } });
  assert.ok(planar < flat - 300, `planar ${planar.toFixed(0)} 米应明显短于非 planar ${flat.toFixed(0)} 米`);
  const far = dist({ deterrence: { ...BASE.deterrence, d0_m: 12000 } });
  assert.ok(far > planar + 300, `d0 加倍后 ${far.toFixed(0)} 米应明显长于 ${planar.toFixed(0)} 米`);
});

test('预测口径：expectedOrigins 对规划分区求和等于该时段的期望订单数，且不含随机因子', () => {
  const m = new RideDemandModel(world, FEATURES, { ...BASE, day_level_cv: 0.2, zone_noise_cv: 0.5 });
  let day = 0;
  for (let b = 0; b < 96; b++) {
    const f = m.expectedOrigins(b);
    let s = 0; for (const v of f) s += v;
    let e = 0; for (let k = 0; k < BASE.purposes.length; k++) e += m.expectedCount(b, k);
    assert.ok(Math.abs(s - e) < 1e-9);
    day += s;
  }
  assert.ok(Math.abs(day - 6000) < 1e-6);
  // 第二天同一时段的预测与第一天相同
  assert.deepEqual(m.expectedOrigins(96 + 32), m.expectedOrigins(32));
});
