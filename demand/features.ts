// 分区活动强度：把 landuse.json（用地面积、兴趣点计数）换算成每个需求分区的居住、就业、休闲强度。
// 换算权重都是参数（FeatureParams），取值依据见 docs/dispatch/10-demand-design.md。
import fs from 'node:fs';
import path from 'node:path';
import { CITIES_DIR } from '../shared/config.ts';
import type { World } from '../sim-core/world.ts';
import { cellCenter } from '../sim-core/zones.ts';

export interface LanduseFile {
  version: 1; city_id: string; meta: Record<string, unknown>;
  cells: { h3: string; landuse: Record<string, number>; building_m2: number; pois: Record<string, number> }[];
  pois: { kind: string; lon: number; lat: number; name: string }[];
}
export function loadLanduse(cityId: string): LanduseFile {
  const file = path.join(CITIES_DIR, cityId, 'landuse.json');
  if (!fs.existsSync(file)) throw new Error(`找不到 ${file}，先运行 npm run extract:landuse -- ${cityId}`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export interface FeatureParams {
  /** 就业强度 = Σ 用地面积 × 权重 + Σ 兴趣点个数 × 每个折合的面积 */
  work_landuse: Record<string, number>;
  work_poi_m2: Record<string, number>;
  /** 休闲强度的兴趣点权重（每个兴趣点计多少分） */
  leisure_poi: Record<string, number>;
  /** 休闲强度里由兴趣点决定的份额；其余按就业和居住强度分摊，用来冲淡 OSM 兴趣点过度集中的偏差 */
  leisure_poi_share: number;
  leisure_work_share: number;
}

/** 每个需求分区的活动强度，各自归一化到总和为 1 */
export interface ZoneFeatures {
  resid: Float64Array;
  work: Float64Array;
  leisure: Float64Array;
  /** 原始量，供检验和报告用 */
  raw: { resid_m2: Float64Array; commercial_m2: Float64Array; store_pois: Float64Array };
}

function normalize(a: Float64Array): Float64Array {
  let s = 0; for (const v of a) s += v;
  if (s > 0) for (let i = 0; i < a.length; i++) a[i] /= s;
  return a;
}

const STORE_KINDS = ['restaurant', 'fast_food', 'cafe', 'bakery', 'convenience', 'supermarket', 'pharmacy', 'food_court', 'marketplace'];

export function buildFeatures(w: World, lu: LanduseFile, p: FeatureParams): ZoneFeatures {
  const zd = w.zones.demand, n = zd.count;
  const residM2 = new Float64Array(n), commM2 = new Float64Array(n), stores = new Float64Array(n);
  const work = new Float64Array(n), poiL = new Float64Array(n);
  for (const c of lu.cells) {
    // 用地单元里没有路网节点时，并到离它中心最近的节点所在的分区，不丢弃
    let z = zd.index.get(c.h3);
    if (z === undefined) {
      const [lon, lat] = cellCenter(c.h3);
      const [x, y] = w.graph.proj.toXY(lon, lat);
      z = zd.ofNode[w.router.nearestMain(x, y)];
    }
    residM2[z] += c.landuse.residential ?? 0;
    commM2[z] += c.landuse.commercial ?? 0;
    for (const [k, wt] of Object.entries(p.work_landuse)) work[z] += (c.landuse[k] ?? 0) * wt;
    for (const [k, m2] of Object.entries(p.work_poi_m2)) work[z] += (c.pois[k] ?? 0) * m2;
    for (const [k, wt] of Object.entries(p.leisure_poi)) poiL[z] += (c.pois[k] ?? 0) * wt;
    for (const k of STORE_KINDS) stores[z] += c.pois[k] ?? 0;
  }
  const resid = normalize(Float64Array.from(residM2));
  normalize(work); normalize(poiL);
  const leisure = new Float64Array(n);
  const sp = p.leisure_poi_share, sw = p.leisure_work_share, sh = 1 - sp - sw;
  for (let i = 0; i < n; i++) leisure[i] = sp * poiL[i] + sw * work[i] + sh * resid[i];
  return { resid, work, leisure: normalize(leisure), raw: { resid_m2: residM2, commercial_m2: commM2, store_pois: stores } };
}
