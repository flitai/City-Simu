// 外卖需求生成器的单测（预测接口的一项在 delivery-d3.test.ts 的 T14）。方格小城市，只用于单测。
import test from 'node:test';
import assert from 'node:assert/strict';
import { gridGraph } from './helpers.ts';
import { makeWorld } from '../sim-core/world.ts';
import { Rng } from '../sim-core/rng.ts';
import { DeliveryDemandModel, type DeliveryDemandParams, type Store } from '../demand/delivery.ts';
import type { ZoneFeatures } from '../demand/features.ts';

const w = makeWorld(gridGraph(20, 20, 1000));
const zd = w.zones.demand;
const X = w.router.x, Y = w.router.y;
const uni = new Float64Array(zd.count).fill(1 / zd.count);
const raw = { resid_m2: new Float64Array(zd.count), commercial_m2: new Float64Array(zd.count), store_pois: new Float64Array(zd.count) };
const F: ZoneFeatures = { resid: uni, work: uni, leisure: uni, raw };
const BASE: DeliveryDemandParams = {
  orders_per_day: 20000,
  categories: {
    meal: { kinds: [], rate: 1, profile: [[12, 0.75, 0.6], [18.6, 1, 0.4]], prep_mean_s: 720, prep_store_cv: 0 },
    drink: { kinds: [], rate: 0.8, profile: [[15, 1.5, 1]], prep_mean_s: 360, prep_store_cv: 0 },
  },
  synthetic_stores: 0, synthetic_mix: {}, synthetic_work_share: 0, popularity_cv: 0,
  distance: { d0_m: 1300, d_min_m: 200, d_max_m: 5000 },
  work_share_by_hour: new Array(24).fill(0.5), prep_noise_cv: 0.6,
  promise: { min_s: 1800, base_s: 1080, per_km_s: 240 },
  day_level_cv: 0.08, zone_noise_cv: 0.3, zone_noise_rho: 0.7,
};
/** 关掉逐日和分区两个随机因子 */
const QUIET = { day_level_cv: 0, zone_noise_cv: 0 };
function makeStores(n: number, seed = 3): Store[] {
  const rs = new Rng(seed).derive('stores');
  return Array.from({ length: n }, (_, i) => ({
    id: i, node: rs.int(w.router.n), lon: 0, lat: 0, name: `店${i}`, kind: 'x', category: i % 4 === 0 ? 'drink' : 'meal', source: 'synthetic' as const,
    weight: rs.lognormalMeanCv(1, 1.2), prepMean: 300 + 60 * (i % 10),
  }));
}
const STORES = makeStores(80);
const gen = (p: DeliveryDemandParams, seed: number, stores = STORES, f = F) => new DeliveryDemandModel(w, f, stores, p).generate(0, 86400, new Rng(seed).derive('demand:delivery'));
const dist = (a: number, b: number) => Math.hypot(X[a] - X[b], Y[a] - Y[b]);
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

test('同种子逐项相同，换种子不同；订单按时间排序、编号连续，各字段符合定义', () => {
  const a = gen(BASE, 1), b = gen(BASE, 1), c = gen(BASE, 2);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a.map((o) => o.t), c.map((o) => o.t));
  assert.ok(a.length > 15000 && a.length < 25000, `订单数 ${a.length}`);
  a.forEach((o, i) => {
    const s = STORES[o.store];
    assert.equal(o.id, i);
    if (i) assert.ok(o.t >= a[i - 1].t);
    assert.ok(o.t >= 0 && o.t < 86400);
    assert.equal(o.o, s.node);
    assert.notEqual(o.d, o.o);
    const d = dist(o.o, o.d);
    assert.ok(d >= BASE.distance.d_min_m && d <= BASE.distance.d_max_m, `门店到顾客 ${d} 米`);
    // 出餐估计 = 本店的出餐均值；承诺时长 = max(下限, 基数 + 出餐估计 + 每公里 × 直线公里数)
    assert.ok(Math.abs(o.readyEst - (o.t + s.prepMean)) < 1e-6);
    assert.ok(o.ready > o.t);
    assert.ok(Math.abs(o.due - o.t - Math.max(1800, 1080 + s.prepMean + (240 * d) / 1000)) < 1e-6);
  });
});

test('日内曲线：正餐的峰在 12 点，饮品的峰在 15 点', () => {
  const orders = gen({ ...BASE, ...QUIET }, 5);
  const hist = (cat: string) => {
    const h = new Array<number>(24).fill(0);
    for (const o of orders) if (STORES[o.store].category === cat) h[Math.floor(o.t / 3600)]++;
    return h;
  };
  const peak = (h: number[]) => h.indexOf(Math.max(...h));
  const meal = hist('meal'), drink = hist('drink');
  assert.ok([11, 12].includes(peak(meal)), `正餐的峰在 ${peak(meal)} 点`);
  assert.ok([14, 15].includes(peak(drink)), `饮品的峰在 ${peak(drink)} 点`);
  // 正餐有晚峰：18 点的单量高于 15 点
  assert.ok(meal[18] > 2 * meal[15]);
});

test('门店单量与权重成正比；对照：权重全相同时各店单量接近', () => {
  const orders = gen({ ...BASE, ...QUIET, orders_per_day: 60000 }, 7);
  const cnt = new Array<number>(STORES.length).fill(0);
  for (const o of orders) cnt[o.store]++;
  // 同一品类内比较（品类的日内曲线各自归一，所以全天单量只与权重有关）
  const idx = STORES.map((_, i) => i).filter((i) => STORES[i].category === 'meal');
  const wsum = idx.reduce((a, i) => a + STORES[i].weight, 0), csum = idx.reduce((a, i) => a + cnt[i], 0);
  for (const i of idx) {
    const expect = (STORES[i].weight / wsum) * csum;
    assert.ok(Math.abs(cnt[i] - expect) < 5 * Math.sqrt(expect) + 5, `店 ${i}：${cnt[i]} 单，期望 ${expect.toFixed(0)}`);
  }
  const flat = STORES.map((s) => ({ ...s, weight: 1, category: 'meal' }));
  const c2 = new Array<number>(flat.length).fill(0);
  for (const o of gen({ ...BASE, ...QUIET, orders_per_day: 60000 }, 7, flat)) c2[o.store]++;
  assert.ok(Math.max(...c2) / Math.min(...c2) < 1.4, `最多 ${Math.max(...c2)}，最少 ${Math.min(...c2)}`);
  assert.ok(Math.max(...cnt) / Math.max(1, Math.min(...cnt)) > 5);
});

test('出餐噪声：变异系数为 0 时实际出餐等于估计（对照）；为 0.6 时均值不偏、离散程度相符', () => {
  for (const o of gen({ ...BASE, prep_noise_cv: 0 }, 9)) assert.equal(o.ready, o.readyEst);
  const ratio = gen(BASE, 9).map((o) => (o.ready - o.t) / (o.readyEst - o.t));
  const m = mean(ratio), sd = Math.sqrt(mean(ratio.map((r) => (r - m) ** 2)));
  assert.ok(Math.abs(m - 1) < 0.03, `实际与估计之比的均值 ${m}`);
  assert.ok(Math.abs(sd / m - 0.6) < 0.06, `变异系数 ${sd / m}`);
  // 实际出餐比估计晚的订单占相当一部分：这是准时率有上限的原因
  const lateShare = ratio.filter((r) => r > 1).length / ratio.length;
  assert.ok(lateShare > 0.3 && lateShare < 0.5, `实际晚于估计的比例 ${lateShare}`);
});

test('距离衰减：d0 越小，门店到顾客越近', () => {
  const md = (d0: number) => mean(gen({ ...BASE, ...QUIET, distance: { ...BASE.distance, d0_m: d0 } }, 11).map((o) => dist(o.o, o.d)));
  const a = md(600), b = md(1300), c = md(4000);
  assert.ok(a < b && b < c, `平均距离 ${a.toFixed(0)}、${b.toFixed(0)}、${c.toFixed(0)}`);
});

test('顾客位置随钟点在就业地和居住地之间切换', () => {
  // 左半边只有居住，右半边只有就业
  const mid = (Math.min(...X) + Math.max(...X)) / 2;
  const resid = new Float64Array(zd.count), work = new Float64Array(zd.count);
  for (let z = 0; z < zd.count; z++) { if (X[zd.rep[z]] < mid) resid[z] = 1; else work[z] = 1; }
  const f2: ZoneFeatures = { resid, work, leisure: uni, raw };
  const ws = new Array<number>(24).fill(0);
  for (let h = 10; h < 15; h++) ws[h] = 1;
  const orders = gen({ ...BASE, ...QUIET, work_share_by_hour: ws }, 13, STORES, f2);
  let noon = 0, noonWork = 0, eve = 0, eveResid = 0;
  for (const o of orders) {
    const h = Math.floor(o.t / 3600), z = zd.ofNode[o.d];
    if (h >= 10 && h < 15) { noon++; if (work[z] > 0) noonWork++; } else { eve++; if (resid[z] > 0) eveResid++; }
  }
  assert.ok(noon > 1000 && eve > 1000);
  assert.equal(noonWork, noon, '午间的顾客都应在就业分区');
  assert.equal(eveResid, eve, '其余时段的顾客都应在居住分区');
});

test('到达过程：关掉两个随机因子时逐日单量的方差约等于均值；打开后明显过度离散', () => {
  const small = { ...BASE, orders_per_day: 3000 };
  const vmr = (p: DeliveryDemandParams) => {
    const m = new DeliveryDemandModel(w, F, STORES, p);
    const n = Array.from({ length: 40 }, (_, i) => m.generate(0, 86400, new Rng(100 + i).derive('demand:delivery')).length);
    const mu = mean(n);
    return n.reduce((a, b) => a + (b - mu) ** 2, 0) / (n.length - 1) / mu;
  };
  const quiet = vmr({ ...small, ...QUIET }), noisy = vmr(small);
  assert.ok(quiet > 0.4 && quiet < 1.8, `无随机因子时方差均值比 ${quiet}`);
  assert.ok(noisy > 5 * quiet, `有随机因子时方差均值比 ${noisy}`);
});
