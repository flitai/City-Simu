// 场景文件：experiments/scenarios/<名字>.json。场景描述"在什么条件下做实验"，不含策略。
// 场景可以用 extends 继承另一个场景，只写不同的键（深合并，数组整体替换）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeParams } from '../../demand/params.ts';
import type { RideParams } from '../../sim-core/ridehail.ts';
import type { DeliveryParams } from '../../sim-core/delivery.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SCENARIO_DIR = path.resolve(here, '../scenarios');
export const RESULTS_DIR = path.resolve(here, '../results');

export interface StationRule {
  /**
   * distributed：从城市的充电站清单里取 count 个站，总桩数按各站原有桩数的比例分配；
   * depot：用最远点采样取 count 个站，每站桩数相同（少数大型场站）
   */
  layout: 'distributed' | 'depot';
  count: number;
  /** 总桩数 = round(ports_per_vehicle × 车队规模) */
  ports_per_vehicle: number;
  /** 桩功率，千瓦 */
  kw: number;
  /** 选站用的种子。与运行种子无关，所以同一场景的充电网络在各次运行中相同 */
  layout_seed: number;
}

export interface Scenario {
  name: string;
  note?: string;
  extends?: string;
  city: string;
  /** 订单在 [start_s, end_s) 内到达；之后再运行 drain_s 秒让在途订单结束 */
  horizon: { start_s: number; end_s: number; drain_s: number };
  travel: {
    /** 24 个小时各自的汽车速度比（实际速度 ÷ 限速） */
    car_ratio_by_hour: number[];
    bike_ratio: number;
    /** 单次行程时间噪声的变异系数 */
    noise_cv: number;
  };
  demand: {
    /** 订单量倍数，乘在需求模型的 orders_per_day 上 */
    scale: number;
    /** 对 config/cities/<city>/demand.json 的局部改写 */
    patch?: unknown;
  };
  ridehail: {
    fleet: number;
    vehicle: RideParams;
    stations: StationRule;
    /** 车辆初始位置：demand 按需求分区的综合权重抽样，uniform 在路网节点上均匀抽样 */
    init_positions: 'demand' | 'uniform';
  };
  /** 外卖部分。只有外卖实验（策略名以 D 开头）用到 */
  delivery?: {
    /** 骑手总数。第 i 个骑手在某个钟点在线，当且仅当 i < round(riders × 该钟点的在线份额) */
    riders: number;
    /** 24 个小时各自的在线份额，取值 [0, 1] */
    online_share_by_hour: number[];
    rider: DeliveryParams;
    /** 订单量倍数，乘在需求模型的 delivery.orders_per_day 上 */
    demand_scale: number;
    /** 生成门店用的种子。与运行种子无关，所以同一场景的门店在各次运行中相同 */
    store_seed: number;
  };
}

export function loadScenario(name: string): Scenario {
  const file = path.join(SCENARIO_DIR, `${name}.json`);
  if (!fs.existsSync(file)) throw new Error(`找不到场景文件 ${file}`);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Scenario;
  const sc = raw.extends ? mergeParams(loadScenario(raw.extends), raw) : raw;
  sc.name = name;
  delete sc.extends;
  return sc;
}

/** 用 "a.b.c=值" 形式的字符串改写场景里的一个键。值按 JSON 解析，解析失败时当作字符串 */
export function applyOverride(sc: Scenario, expr: string): void {
  const eq = expr.indexOf('=');
  if (eq < 0) throw new Error(`改写项应写成 键=值：${expr}`);
  const keys = expr.slice(0, eq).split('.');
  let val: unknown = expr.slice(eq + 1);
  try { val = JSON.parse(val as string); } catch { /* 保持字符串 */ }
  let o = sc as unknown as Record<string, unknown>;
  for (let i = 0; i < keys.length - 1; i++) {
    if (typeof o[keys[i]] !== 'object' || o[keys[i]] === null) o[keys[i]] = {};
    o = o[keys[i]] as Record<string, unknown>;
  }
  o[keys[keys.length - 1]] = val;
}

/**
 * 运行编号：<场景>-<策略>[@策略参数]-s<种子>[-场景改写]。单次运行、上界脚本和批量脚本都用这一个写法，
 * 所以批量跑出来的目录名与手工跑的一致。
 */
export function runIdOf(scenario: string, policy: string, popts: Record<string, unknown>, seed: number, sets: string[]): string {
  const poptTag = Object.entries(popts).map(([k, v]) => `${k}=${v}`).join('_');
  return `${scenario}-${policy}${poptTag ? '@' + poptTag.replace(/[^\w.=-]/g, '') : ''}-s${seed}${sets.length ? '-' + sets.join('_').replace(/[^\w.=-]/g, '') : ''}`;
}
