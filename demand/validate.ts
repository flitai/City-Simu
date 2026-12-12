// 需求模型检验：生成若干天的需求，统计各项规律，与目标值对照。
// 用法：npm run demand:validate -- [城市] [天数]
// 结果写到 experiments/results/demand-validate/<城市>.json，同时打印到终端。
// 目标值来自 config/cities/<城市>/demand-targets.json（没有这个文件时只输出统计值）。
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { CITIES_DIR, CONFIG_DIR } from '../shared/config.ts';
import { loadWorld } from '../sim-core/world.ts';
import { Rng } from '../sim-core/rng.ts';
import { CAR, BIKE, routeDist, routeTime } from '../sim-core/routing.ts';
import { buildFeatures, loadLanduse } from './features.ts';
import { loadDemandParams } from './params.ts';
import { RideDemandModel, BIN_S, BINS_PER_DAY } from './ridehail.ts';
import { DeliveryDemandModel, buildStores } from './delivery.ts';
import { loadScenario } from '../experiments/lib/scenario.ts';

const cityId = process.argv[2] ?? 'beijing';
const DAYS = Number(process.argv[3] ?? 5);
const SEED0 = 1000;       // 检验用的种子，与实验的训练、评估种子分开
const SAMPLE = 4000;      // 算路网距离的抽样数

const w = loadWorld(cityId);
const lu = loadLanduse(cityId);
const params = loadDemandParams(cityId);
const feat = buildFeatures(w, lu, params.features);
const zp = w.zones.plan, np = zp.count, zd = w.zones.demand;

const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
const quantile = (a: number[], q: number) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
const sdev = (a: number[]) => { const m = mean(a); return Math.sqrt(mean(a.map((v) => (v - m) ** 2))); };
function gini(a: ArrayLike<number>): number {
  const s = Array.from(a).sort((x, y) => x - y); const n = s.length; let cum = 0, tot = 0;
  for (let i = 0; i < n; i++) { cum += (i + 1) * s[i]; tot += s[i]; }
  return tot > 0 ? (2 * cum) / (n * tot) - (n + 1) / n : 0;
}
function topShare(a: ArrayLike<number>, frac: number): number {
  const s = Array.from(a).sort((x, y) => y - x); const k = Math.max(1, Math.round(s.length * frac));
  return s.slice(0, k).reduce((x, y) => x + y, 0) / s.reduce((x, y) => x + y, 0);
}
function corr(a: ArrayLike<number>, b: ArrayLike<number>, wt?: ArrayLike<number>): number {
  let sw = 0, ma = 0, mb = 0;
  for (let i = 0; i < a.length; i++) { const k = wt ? wt[i] : 1; sw += k; ma += k * a[i]; mb += k * b[i]; }
  ma /= sw; mb /= sw;
  let sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < a.length; i++) { const k = wt ? wt[i] : 1; sab += k * (a[i] - ma) * (b[i] - mb); saa += k * (a[i] - ma) ** 2; sbb += k * (b[i] - mb) ** 2; }
  return sab / Math.sqrt(saa * sbb);
}
/** 与同均值指数分布的柯尔莫哥洛夫距离（只看 x ≥ x0 的部分，x0 之前有短途抑制） */
function ksExp(a: number[], x0: number): number {
  const s = a.filter((v) => v >= x0).map((v) => v - x0).sort((x, y) => x - y); const m = mean(s);
  let d = 0;
  for (let i = 0; i < s.length; i++) { const F = 1 - Math.exp(-s[i] / m); d = Math.max(d, Math.abs(F - i / s.length), Math.abs(F - (i + 1) / s.length)); }
  return d;
}
const hourly = (ts: number[]) => { const h = new Array(24).fill(0); for (const t of ts) h[Math.floor((t % 86400) / 3600)]++; const s = ts.length; return h.map((v) => v / s); };
const r3 = (v: number) => Math.round(v * 1000) / 1000;

const stats: Record<string, number | number[] | string> = {};

// ---------------- 网约车 ----------------
{
  const model = new RideDemandModel(w, feat, params.ridehail);
  const dayCounts: number[] = [];
  // counts[day][zone*96+bin]
  const counts: Float64Array[] = [];
  const allT: number[] = [];
  const oCell = new Float64Array(zd.count);
  const amO = new Float64Array(np), amD = new Float64Array(np), pmO = new Float64Array(np), pmD = new Float64Array(np), dayO = new Float64Array(np), dayD = new Float64Array(np);
  let first: ReturnType<typeof model.generate> = [];
  const t0 = performance.now();
  for (let d = 0; d < DAYS; d++) {
    const reqs = model.generate(0, 86400, new Rng(SEED0 + d).derive('demand:ride'));
    if (d === 0) first = reqs;
    dayCounts.push(reqs.length);
    const c = new Float64Array(np * BINS_PER_DAY);
    for (const r of reqs) {
      const zo = zp.ofNode[r.o], zdest = zp.ofNode[r.d], bin = Math.floor(r.t / BIN_S), h = r.t / 3600;
      c[zo * BINS_PER_DAY + bin]++;
      allT.push(r.t); oCell[zd.ofNode[r.o]]++;
      dayO[zo]++; dayD[zdest]++;
      if (h >= 7 && h < 10) { amO[zo]++; amD[zdest]++; }
      if (h >= 17 && h < 20) { pmO[zo]++; pmD[zdest]++; }
    }
    counts.push(c);
  }
  const genMs = (performance.now() - t0) / DAYS;
  const hp = hourly(allT);
  stats['ride.orders_per_day'] = Math.round(mean(dayCounts));
  stats['ride.day_cv'] = r3(sdev(dayCounts) / mean(dayCounts));
  stats['ride.hourly_share'] = hp.map(r3);
  const amPeak = hp.slice(5, 12).indexOf(Math.max(...hp.slice(5, 12))) + 5, pmPeak = hp.slice(15, 23).indexOf(Math.max(...hp.slice(15, 23))) + 15;
  stats['ride.am_peak_hour'] = amPeak; stats['ride.pm_peak_hour'] = pmPeak;
  stats['ride.peak_to_mean'] = r3(Math.max(...hp) * 24);
  stats['ride.am_pm_ratio'] = r3(hp[amPeak] / hp[pmPeak]);
  stats['ride.night_share_0_5'] = r3(hp.slice(0, 5).reduce((a, b) => a + b, 0));
  // 行程距离：抽样后算路网距离
  const rng = new Rng(SEED0).derive('validate');
  const dist: number[] = [], line: number[] = [], time: number[] = [], hour: number[] = [];
  for (let i = 0; i < Math.min(SAMPLE, first.length); i++) {
    const r = first[rng.int(first.length)];
    const rt = w.router.route(r.o, r.d, CAR);
    if (!rt) continue;
    dist.push(routeDist(rt)); time.push(routeTime(rt)); hour.push(Math.floor((r.t % 86400) / 3600));
    line.push(Math.hypot(w.router.x[r.o] - w.router.x[r.d], w.router.y[r.o] - w.router.y[r.d]));
  }
  stats['ride.trip_km_mean'] = r3(mean(dist) / 1000);
  stats['ride.trip_km_median'] = r3(quantile(dist, 0.5) / 1000);
  stats['ride.trip_km_p90'] = r3(quantile(dist, 0.9) / 1000);
  stats['ride.trip_line_km_mean'] = r3(mean(line) / 1000);
  stats['ride.detour_ratio'] = r3(mean(dist) / mean(line));
  stats['ride.trip_freeflow_min_mean'] = r3(mean(time) / 60);
  stats['ride.trip_km_ks_exp'] = r3(ksExp(dist.map((v) => v / 1000), quantile(dist, 0.25) / 1000));
  stats['ride.share_under_3km'] = r3(dist.filter((v) => v < 3000).length / dist.length);
  stats['ride.share_over_20km'] = r3(dist.filter((v) => v > 20000).length / dist.length);
  stats['ride.road_share_under_8km'] = r3(dist.filter((v) => v < 8000).length / dist.length);
  stats['ride.line_share_under_20km'] = r3(line.filter((v) => v < 20000).length / line.length);
  stats['ride.share_7_9'] = r3(hp[7] + hp[8]);
  stats['ride.share_17_19'] = r3(hp[17] + hp[18]);
  {
    // 直线距离分布的指数率参数：对 3 到 20 公里之间按 1 公里分组的频数取对数后做直线拟合（Liang 等 2012 的做法）
    const h = new Array(17).fill(0);
    for (const v of line) { const k = Math.floor(v / 1000) - 3; if (k >= 0 && k < 17) h[k]++; }
    const xs: number[] = [], ys: number[] = [];
    h.forEach((c, k) => { if (c > 0) { xs.push(k + 3.5); ys.push(Math.log(c)); } });
    const mx = mean(xs), my = mean(ys);
    const slope = xs.reduce((a, x, i) => a + (x - mx) * (ys[i] - my), 0) / xs.reduce((a, x) => a + (x - mx) ** 2, 0);
    stats['ride.line_km_exp_rate'] = r3(-slope);
    // 众数：按 0.5 公里分组后频数最高的一组的中点
    const hm = new Map<number, number>();
    for (const v of line) { const k = Math.floor(v / 500); hm.set(k, (hm.get(k) ?? 0) + 1); }
    stats['ride.line_km_mode'] = ([...hm.entries()].sort((a, b) => b[1] - a[1])[0][0] + 0.5) / 2;
  }
  {
    // 行驶速度：用标称场景的分时速度比把自由流时间换成实际时间
    const ratio = loadScenario('base').travel.car_ratio_by_hour;
    const spd = (sel: (h: number) => boolean) => {
      let d = 0, t = 0;
      for (let i = 0; i < dist.length; i++) if (sel(hour[i])) { d += dist[i]; t += time[i] / ratio[hour[i]]; }
      return t > 0 ? (d / t) * 3.6 : 0;
    };
    stats['ride.speed_kmh_am_7_9'] = r3(spd((h) => h === 7 || h === 8));
    stats['ride.speed_kmh_pm_17_19'] = r3(spd((h) => h === 17 || h === 18));
    stats['ride.speed_kmh_all_day'] = r3(spd(() => true));
    let l = 0, t = 0;
    for (let i = 0; i < line.length; i++) { l += line[i]; t += time[i] / ratio[hour[i]]; }
    stats['ride.line_km_per_min'] = r3(l / 1000 / (t / 60));
  }
  // 空间集中度
  stats['ride.origin_gini_res8'] = r3(gini(oCell));
  stats['ride.origin_top10pct_share_res8'] = r3(topShare(oCell, 0.1));
  // 潮汐：早高峰和晚高峰各规划分区的净流入指数 (到达 − 出发) ÷ (到达 + 出发)
  const net = (o: Float64Array, dd: Float64Array) => Float64Array.from(o, (v, i) => (v + dd[i] > 0 ? (dd[i] - v) / (dd[i] + v) : 0));
  const vol = (o: Float64Array, dd: Float64Array) => Float64Array.from(o, (v, i) => v + dd[i]);
  const amNet = net(amO, amD), pmNet = net(pmO, pmD), amVol = vol(amO, amD), pmVol = vol(pmO, pmD);
  const wAbs = (nn: Float64Array, vv: Float64Array) => { let s = 0, t = 0; for (let i = 0; i < nn.length; i++) { s += Math.abs(nn[i]) * vv[i]; t += vv[i]; } return s / t; };
  stats['ride.am_net_abs_mean'] = r3(wAbs(amNet, amVol));
  stats['ride.pm_net_abs_mean'] = r3(wAbs(pmNet, pmVol));
  stats['ride.am_pm_net_corr'] = r3(corr(amNet, pmNet, vol(dayO, dayD)));
  stats['ride.daily_imbalance'] = r3(wAbs(net(dayO, dayD), vol(dayO, dayD)));
  // 过度离散与自相关：对日均值不小于 2 的 (分区, 时段) 统计
  if (DAYS >= 3) {
    let num = 0, den = 0, acNum = 0, acDen = 0;
    for (let z = 0; z < np; z++) for (let b = 0; b < BINS_PER_DAY; b++) {
      const k = z * BINS_PER_DAY + b;
      const xs = counts.map((c) => c[k]); const m = mean(xs);
      if (m < 2) continue;
      const v = xs.reduce((s, x) => s + (x - m) ** 2, 0) / (DAYS - 1);
      num += v; den += m;
      if (b + 1 < BINS_PER_DAY) {
        const k2 = k + 1; const ys = counts.map((c) => c[k2]); const my = mean(ys);
        if (my >= 2) for (let d = 0; d < DAYS; d++) { acNum += ((xs[d] - m) * (ys[d] - my)) / Math.sqrt(m * my); acDen += ((xs[d] - m) ** 2 / m + (ys[d] - my) ** 2 / my) / 2; }
      }
    }
    stats['ride.dispersion_index'] = r3(num / den);
    stats['ride.lag1_autocorr'] = r3(acNum / acDen);
  }
  stats['ride.gen_ms_per_day'] = Math.round(genMs);
}

// ---------------- 外卖 ----------------
{
  const stores = buildStores(w, lu, feat, params.delivery, new Rng(1).derive('stores'));
  const model = new DeliveryDemandModel(w, feat, stores, params.delivery);
  const dayCounts: number[] = [];
  const allT: number[] = [];
  const perStore = new Float64Array(stores.length), dCell = new Float64Array(zd.count);
  let first: ReturnType<typeof model.generate> = [];
  let osm = 0, tot = 0;
  const prep: number[] = [], promise: number[] = [], line: number[] = [], prepErr: number[] = [];
  const t0 = performance.now();
  for (let d = 0; d < DAYS; d++) {
    const orders = model.generate(0, 86400, new Rng(SEED0 + d).derive('demand:delivery'));
    if (d === 0) first = orders;
    dayCounts.push(orders.length);
    for (const o of orders) {
      allT.push(o.t); perStore[o.store]++; dCell[zd.ofNode[o.d]]++; tot++;
      if (stores[o.store].source === 'osm') osm++;
      if (d === 0) { prep.push(o.ready - o.t); prepErr.push(o.ready - o.readyEst); promise.push(o.due - o.t); line.push(Math.hypot(w.router.x[o.o] - w.router.x[o.d], w.router.y[o.o] - w.router.y[o.d])); }
    }
  }
  const genMs = (performance.now() - t0) / DAYS;
  const hp = hourly(allT);
  stats['dl.stores'] = stores.length;
  stats['dl.stores_osm'] = stores.filter((s) => s.source === 'osm').length;
  stats['dl.orders_per_day'] = Math.round(mean(dayCounts));
  stats['dl.day_cv'] = r3(sdev(dayCounts) / mean(dayCounts));
  stats['dl.hourly_share'] = hp.map(r3);
  stats['dl.lunch_share_11_13'] = r3(hp[11] + hp[12]);
  stats['dl.dinner_share_17_20'] = r3(hp[17] + hp[18] + hp[19]);
  stats['dl.peak_to_mean'] = r3(Math.max(...hp) * 24);
  stats['dl.orders_osm_store_share'] = r3(osm / tot);
  stats['dl.store_orders_gini'] = r3(gini(perStore));
  stats['dl.store_top10pct_share'] = r3(topShare(perStore, 0.1));
  stats['dl.customer_gini_res8'] = r3(gini(dCell));
  {
    const per = Array.from(perStore, (v) => v / DAYS);
    stats['dl.orders_per_store_day'] = r3(mean(per));
    stats['dl.store_orders_cv'] = r3(sdev(per) / mean(per));
  }
  stats['dl.prep_err_sd_min'] = r3(sdev(prepErr) / 60);
  stats['dl.line_km_sd'] = r3(sdev(line) / 1000);
  stats['dl.line_share_under_4km'] = r3(line.filter((v) => v < 4000).length / line.length);
  stats['dl.line_km_mean'] = r3(mean(line) / 1000);
  stats['dl.line_km_median'] = r3(quantile(line, 0.5) / 1000);
  stats['dl.line_km_p90'] = r3(quantile(line, 0.9) / 1000);
  stats['dl.prep_min_mean'] = r3(mean(prep) / 60);
  stats['dl.prep_min_p90'] = r3(quantile(prep, 0.9) / 60);
  stats['dl.prep_cv'] = r3(sdev(prep) / mean(prep));
  stats['dl.promise_min_mean'] = r3(mean(promise) / 60);
  stats['dl.promise_min_p90'] = r3(quantile(promise, 0.9) / 60);
  const rng = new Rng(SEED0).derive('validate');
  const dist: number[] = [], time: number[] = [];
  for (let i = 0; i < Math.min(SAMPLE, first.length); i++) {
    const o = first[rng.int(first.length)];
    const rt = w.router.route(o.o, o.d, BIKE);
    if (rt) { dist.push(routeDist(rt)); time.push(routeTime(rt)); }
  }
  stats['dl.road_km_mean'] = r3(mean(dist) / 1000);
  stats['dl.road_km_p90'] = r3(quantile(dist, 0.9) / 1000);
  stats['dl.ride_min_mean'] = r3(mean(time) / 60);
  stats['dl.gen_ms_per_day'] = Math.round(genMs);
}

// ---------------- 对照目标并输出 ----------------
interface Target { key: string; target: number; tol: number; basis: '文献' | '推算' | '二手' | '假设'; source: string; note?: string }
const tfile = path.join(CITIES_DIR, cityId, 'demand-targets.json');
const targets: Target[] = fs.existsSync(tfile) ? JSON.parse(fs.readFileSync(tfile, 'utf8')).targets : [];
const rows = targets.map((t) => {
  const v = stats[t.key] as number;
  return { ...t, value: v, ok: typeof v === 'number' && Math.abs(v - t.target) <= t.tol };
});
for (const [k, v] of Object.entries(stats)) console.log(`${k.padEnd(34)} ${Array.isArray(v) ? v.join(' ') : v}`);
if (rows.length) {
  console.log('\n对照目标：');
  for (const r of rows) console.log(`${r.ok ? '符合' : '不符'}  ${r.key.padEnd(30)} 实测 ${r.value}  目标 ${r.target} ± ${r.tol}  （${r.basis}：${r.source}）`);
}
let commit = 'unknown', dirty = false;
try { commit = execSync('git rev-parse --short HEAD', { cwd: CONFIG_DIR }).toString().trim(); dirty = execSync('git status --porcelain', { cwd: CONFIG_DIR }).toString().trim().length > 0; } catch { /* 不在 git 仓库里 */ }
const dir = path.resolve(CONFIG_DIR, '../experiments/results/demand-validate');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, `${cityId}.json`), JSON.stringify({ meta: { city: cityId, days: DAYS, seed0: SEED0, commit, dirty, node: process.version, params }, stats, targets: rows }, null, 1));
console.log(`\n已写入 ${path.join(dir, `${cityId}.json`)}`);
