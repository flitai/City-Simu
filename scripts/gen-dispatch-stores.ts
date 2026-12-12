// 生成派单演示用的门店文件：外卖需求模型用的那一批门店（OSM 兴趣点加按用地补采样的），
// 写成 docs/static-data.md 规定的门店格式。地图上的门店图层在派单演示时改用这份文件，
// 这样骑手取餐的地方和图上的门店对得上。
// 用法：npm run gen:dispatch-stores -- [场景名，默认 base]
import fs from 'node:fs';
import path from 'node:path';
import { CITIES_DIR, loadCity } from '../shared/config.ts';
import { Rng } from '../sim-core/rng.ts';
import { loadScenario } from '../experiments/lib/scenario.ts';
import { cityContext } from '../experiments/lib/ride-run.ts';
import { buildFeatures } from '../demand/features.ts';
import { mergeParams } from '../demand/params.ts';
import { buildStores } from '../demand/delivery.ts';

const sc = loadScenario(process.argv[2] ?? 'base');
if (!sc.delivery) throw new Error(`场景 ${sc.name} 没有 delivery 部分`);
const city = loadCity(sc.city);
const rel = city.static.stores_dispatch;
if (!rel) throw new Error(`城市配置 ${sc.city}.json 的 static 里没有 stores_dispatch`);
const ctx = cityContext(sc.city);
const params = mergeParams(ctx.base, sc.demand.patch);
const features = buildFeatures(ctx.w, ctx.lu, params.features);
// 与 experiments/lib/delivery-run.ts 的 setupDelivery 用同样的参数和种子，得到同一批门店
const dp = { ...params.delivery, orders_per_day: params.delivery.orders_per_day * sc.delivery.demand_scale };
const stores = buildStores(ctx.w, ctx.lu, features, dp, new Rng(sc.delivery.store_seed).derive('stores'));
const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
// 瓦片里的兴趣点多数没有名字，用"类别 + 编号"代替
const KIND_NAME: Record<string, string> = {
  restaurant: '餐厅', food_court: '美食广场', fast_food: '快餐店', cafe: '咖啡店', bakery: '面包店',
  convenience: '便利店', supermarket: '超市', marketplace: '市场', pharmacy: '药店',
};
const out = {
  version: 1, city_id: sc.city,
  note: `派单演示用的门店：场景 ${sc.name} 的外卖需求模型生成（门店种子 ${sc.delivery.store_seed}）。source 为 osm 的来自本地瓦片里的兴趣点，synthetic 的是按用地补采样的，不是真实门店`,
  stores: stores.map((s) => ({
    id: `DS${String(s.id).padStart(5, '0')}`, name: s.name || `${KIND_NAME[s.kind] ?? s.kind} ${String(s.id).padStart(5, '0')}`,
    lon: r6(s.lon), lat: r6(s.lat), category: s.kind, group: s.category, source: s.source,
  })),
};
const file = path.join(CITIES_DIR, rel);
fs.writeFileSync(file, JSON.stringify(out));
const n = { osm: 0, synthetic: 0 };
for (const s of stores) n[s.source]++;
console.log(`[gen] ${file}：${stores.length} 家门店（兴趣点 ${n.osm}，补采样 ${n.synthetic}），${(fs.statSync(file).size / 1024).toFixed(0)} KB`);
