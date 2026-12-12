import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const CONFIG_DIR = path.resolve(here, '../config');
export const CITIES_DIR = path.join(CONFIG_DIR, 'cities');

export interface CityConfig {
  city_id: string;
  name: string;
  center: [number, number];
  zoom: number;
  pitch?: number;
  bounds: [number, number, number, number];
  basemap: { style: string; fallback_background?: string };
  /** stores_dispatch：派单演示用的门店文件（外卖需求模型的门店，由 npm run gen:dispatch-stores 生成），可选 */
  static: { stations?: string; stores?: string; stores_dispatch?: string };
  simulator?: {
    road_network?: string;
    grid?: { half_width_km: number; half_height_km: number; spacing_m: number; rings_km: [number, number][] };
  };
}
export interface StationDef {
  id: string; name: string; lon: number; lat: number; ports: number; max_power_kw: number; operator?: string;
}
export interface StoreDef {
  id: string; name: string; lon: number; lat: number; category: string; zone_id?: string;
}

export function listCities(): CityConfig[] {
  return fs.readdirSync(CITIES_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(CITIES_DIR, f), 'utf8')) as CityConfig);
}
export function loadCity(cityId: string): CityConfig {
  const file = path.join(CITIES_DIR, `${cityId}.json`);
  if (!fs.existsSync(file)) throw new Error(`找不到城市配置: ${file}`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
export function readCityFile<T>(relPath: string): T {
  return JSON.parse(fs.readFileSync(path.join(CITIES_DIR, relPath), 'utf8'));
}
export function loadStations(city: CityConfig): StationDef[] {
  return city.static.stations ? readCityFile<{ stations: StationDef[] }>(city.static.stations).stations : [];
}
export function loadStores(city: CityConfig): StoreDef[] {
  return city.static.stores ? readCityFile<{ stores: StoreDef[] }>(city.static.stores).stores : [];
}
/** 派单演示用的门店。没有配置或文件不存在时返回 null */
export function loadDispatchStores(city: CityConfig): StoreDef[] | null {
  const rel = city.static.stores_dispatch;
  if (!rel || !fs.existsSync(path.join(CITIES_DIR, rel))) return null;
  return readCityFile<{ stores: StoreDef[] }>(rel).stores;
}
