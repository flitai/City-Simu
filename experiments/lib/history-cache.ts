// 历史样本的生成与缓存。设计见 docs/dispatch/20-ridehail-design.md 第 3.2 节。
//
// 用训练种子各生成一天订单，逐单寻路，按粗分区汇总。结果只与城市、需求参数、训练种子、车费和车速参数有关，
// 与策略和评估种子无关，所以按这些输入的摘要值缓存到 experiments/cache/（不进版本库）。
// 缓存只是加速：删掉后重算得到相同的内容。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Rng } from '../../sim-core/rng.ts';
import type { RideParams } from '../../sim-core/ridehail.ts';
import { addDay, emptyStats, type TripStats } from '../../policies/ridehail/history.ts';
import { buildDemand, type CityContext } from './ride-run.ts';
import type { Scenario } from './scenario.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
export const CACHE_DIR = path.resolve(here, '../cache');
/** 训练种子从这里起，评估种子从 1 起，两者不重叠（见设计报告第 4 节） */
export const TRAIN_SEED0 = 1001;
const VERSION = 1;

/** 车费估计：内核的车费公式，行驶时间按下单钟点的期望车速算 */
export function fareEstimator(p: RideParams, carRatioByHour: number[]): (distM: number, ffS: number, t: number) => number {
  return (distM, ffS, t) => {
    const h = Math.floor((((t % 86400) + 86400) % 86400) / 3600);
    const dur = ffS / carRatioByHour[h];
    return Math.max(p.fare.min, p.fare.base + (p.fare.per_km * distM) / 1000 + (p.fare.per_min * dur) / 60);
  };
}

export function loadHistory(ctx: CityContext, sc: Scenario, days = 5, seed0 = TRAIN_SEED0, log: (s: string) => void = () => {}): TripStats {
  const { demand } = buildDemand(ctx, sc);
  const zc = ctx.w.zones.coarse;
  const key = crypto.createHash('sha1').update(JSON.stringify({
    v: VERSION, city: sc.city, nodes: ctx.w.router.n, zones: zc.count, demand: demand.p, horizon: [sc.horizon.start_s, sc.horizon.end_s],
    fare: sc.ridehail.vehicle.fare, ratio: sc.travel.car_ratio_by_hour, days, seed0,
  })).digest('hex').slice(0, 16);
  const file = path.join(CACHE_DIR, `history-${sc.city}-${key}.json`);
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')) as TripStats;
  const st = emptyStats(zc.count);
  const search = ctx.w.router.newSearch();
  const fare = fareEstimator(sc.ridehail.vehicle, sc.travel.car_ratio_by_hour);
  for (let d = 0; d < days; d++) {
    const reqs = demand.generate(sc.horizon.start_s, sc.horizon.end_s, new Rng(seed0 + d).derive('demand:ride'));
    addDay(st, reqs, search, zc.ofNode, fare);
    log(`历史样本：训练种子 ${seed0 + d}，订单 ${reqs.length}`);
  }
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(st));
  return st;
}
