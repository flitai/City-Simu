// 读取城市的需求模型参数 config/cities/<city>/demand.json
import fs from 'node:fs';
import path from 'node:path';
import { CITIES_DIR } from '../shared/config.ts';
import type { FeatureParams } from './features.ts';
import type { RideDemandParams } from './ridehail.ts';
import type { DeliveryDemandParams } from './delivery.ts';

export interface DemandParams {
  version: 1; city_id: string;
  features: FeatureParams;
  ridehail: RideDemandParams;
  delivery: DeliveryDemandParams;
}
export function loadDemandParams(cityId: string): DemandParams {
  const file = path.join(CITIES_DIR, cityId, 'demand.json');
  if (!fs.existsSync(file)) throw new Error(`找不到需求模型参数 ${file}`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** 深合并：用 patch 里出现的键覆盖 base，数组整体替换。场景文件用它改写个别参数 */
export function mergeParams<T>(base: T, patch: unknown): T {
  if (patch === undefined) return base;
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch) || typeof base !== 'object' || base === null || Array.isArray(base)) return patch as T;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) out[k] = mergeParams(out[k], v);
  return out as T;
}
