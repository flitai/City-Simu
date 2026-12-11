// 生成示例充电站和门店配置（随机位置，仅用于演示，正式使用时替换为真实数据）。
// 用法：npm run gen:static -- beijing 300 2500
import fs from 'node:fs';
import path from 'node:path';
import { CITIES_DIR, loadCity } from '../shared/config.ts';
import { LocalProjection } from '../shared/geo.ts';

const [cityId = 'beijing', nSt = '300', nSo = '2500'] = process.argv.slice(2);
const city = loadCity(cityId);
const proj = new LocalProjection(city.center[0], city.center[1]);
const gauss = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
const hw = (city.simulator?.grid?.half_width_km ?? 12) * 1000, hh = (city.simulator?.grid?.half_height_km ?? 12) * 1000;
function point(sigma: number): [number, number] {
  let x, y;
  do { x = gauss() * sigma; y = gauss() * sigma; } while (Math.abs(x) > hw * 0.95 || Math.abs(y) > hh * 0.95);
  const [lon, lat] = proj.toLonLat(x, y);
  return [Number(lon.toFixed(6)), Number(lat.toFixed(6))];
}
const zoneOf = (lon: number, lat: number) => {
  const [x, y] = proj.toXY(lon, lat);
  return `Z${Math.floor((x + hw) / 3000)}-${Math.floor((y + hh) / 3000)}`;
};

const operators = ['示例运营商A', '示例运营商B', '示例运营商C'];
const stations = Array.from({ length: Number(nSt) }, (_, i) => {
  const [lon, lat] = point(7000);
  return {
    id: `ST${String(i + 1).padStart(4, '0')}`, name: `示例充电站-${String(i + 1).padStart(4, '0')}`, lon, lat,
    ports: [4, 6, 8, 10, 12, 16, 20][Math.floor(Math.random() * 7)],
    max_power_kw: [60, 120, 160, 240][Math.floor(Math.random() * 4)],
    operator: operators[i % operators.length],
  };
});
const cats = [['restaurant', 0.55], ['cafe', 0.1], ['convenience', 0.2], ['supermarket', 0.1], ['pharmacy', 0.05]] as const;
const catName: Record<string, string> = { restaurant: '餐厅', cafe: '咖啡', convenience: '便利店', supermarket: '超市', pharmacy: '药店' };
const pickCat = () => { let r = Math.random(); for (const [c, p] of cats) { if ((r -= p) <= 0) return c; } return 'restaurant'; };
const stores = Array.from({ length: Number(nSo) }, (_, i) => {
  const [lon, lat] = point(5500);
  const category = pickCat();
  return { id: `SO${String(i + 1).padStart(5, '0')}`, name: `示例${catName[category]}-${String(i + 1).padStart(5, '0')}`, lon, lat, category, zone_id: zoneOf(lon, lat) };
});

const dir = path.join(CITIES_DIR, cityId);
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'stations.json'), JSON.stringify({ version: 1, city_id: cityId, sample: true, stations }, null, 1));
fs.writeFileSync(path.join(dir, 'stores.json'), JSON.stringify({ version: 1, city_id: cityId, sample: true, stores }, null, 1));
console.log(`已生成 ${stations.length} 个充电站、${stores.length} 个门店 -> ${dir}`);
