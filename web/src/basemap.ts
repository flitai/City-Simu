// 底图：本地 Protomaps 矢量瓦片（PMTiles）为主，在线 OpenFreeMap 为备，都不可用时退回纯色背景。
// 样式和做法移植自 Airports 项目：样式在代码里生成，瓦片由浏览器端 pmtiles 库用 HTTP Range
// 从网关的 /tiles/<文件>.pmtiles 按需读取，拉丁字形内嵌、中日韩文字用系统字体渲染。
import * as maplibregl from 'maplibre-gl';
import { Protocol } from 'pmtiles';
import { GLYPHS } from './vendor/glyphs.ts';

export interface TileArchive { name: string; bytes: number; minZoom: number; maxZoom: number; bounds: number[] }
export interface TileListing { pmtiles: TileArchive[]; dem: boolean }
export type BasemapMode = 'offline' | 'online';
type Kind = 'pmtiles' | 'online' | 'blank';

// 中日韩文字交给浏览器用系统字体渲染，传给 Map 的 localIdeographFontFamily
export const CJK_FONT = "'PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif";

// ---------------- 自定义协议 ----------------
const GLYPH_URL = 'localglyphs://glyphs/{fontstack}/{range}.pbf';
let protocolsReady = false;
function registerProtocols() {
  if (protocolsReady) return;
  protocolsReady = true;
  // pmtiles://<地址>：从单个 .pmtiles 文件按 Range 读瓦片
  maplibregl.addProtocol('pmtiles', new Protocol().tile);
  // localglyphs://：字形直接取自内嵌数据，不发网络请求。没有的区段返回空，该区段文字留空
  maplibregl.addProtocol('localglyphs', async (params) => {
    const m = /glyphs\/([^/]+)\/([^/]+)\.pbf/.exec(params.url);
    const b64 = m ? GLYPHS[decodeURIComponent(m[1])]?.[m[2]] : undefined;
    if (!b64) return { data: new ArrayBuffer(0) };
    const bin = atob(b64), buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    return { data: buf.buffer };
  });
}

// ---------------- Protomaps 样式 ----------------
// Protomaps 的图层结构与 OpenMapTiles（在线底图）不同，样式不能互用。用到的字段：
//   roads.kind        highway / major_road / medium_road / minor_road / path / rail / aeroway / ferry
//   roads.kind_detail motorway / trunk / primary / secondary / tertiary / residential / service /
//                     runway / taxiway / subway ...
//   roads 的 is_bridge / is_tunnel 置位时为 true，否则字段缺失，所以「非桥」写成 != true
//   water             水域面和河道线混在同一层，必须按几何类型分开画
//   pois / places     带 min_zoom 字段，是 Protomaps 算好的要素重要度
export const PM = {
  paper: '#f4f1ec', earth: '#faf8f5',
  water: '#c9dced', waterInk: '#5d87a3',
  green: '#e3ebdd', park: '#d9e8d1', wood: '#d5e2cc', sand: '#f0e8d6',
  wet: '#dbe6e1', ice: '#eef4f8',
  built: '#efece7', inst: '#eae6de', sport: '#dfead9', grave: '#e1e7db',
  road: '#ffffff', roadCase: '#e0dbd3',
  major: '#fdf6e3', majorCase: '#e8ddc0',
  motor: '#fbe6bf', motorCase: '#dfbe83',
  rail: '#dcd6cc', railCase: '#c6bfb3',
  aero: '#e8e6ef', aeroCase: '#cfccdd', apron: '#efeef4',
  bldg: '#e6e1da', bldgCase: '#d8d2c9',
  bound: '#c3bcb2', ink: '#48423a', dim: '#7b7367', poi: '#8b8173', halo: '#ffffff',
};
// 标注名称：优先简体中文，其次通用名、英文
const PM_NAME = ['coalesce', ['get', 'name:zh-Hans'], ['get', 'name'], ['get', 'name:en']];
// 只内嵌了 Noto Sans Regular 一种字重，标注层级靠字号、颜色、描边区分
const PM_FONT = ['Noto Sans Regular'];

export function protomapsStyle(url: string): maplibregl.StyleSpecification {
  const L: any[] = [];
  const add = (o: any) => { L.push(o); };
  const kindIn = (list: string[]) => ['in', ['get', 'kind'], ['literal', list]];
  const detailIn = (list: string[]) => ['in', ['get', 'kind_detail'], ['literal', list]];
  const fill = (id: string, kinds: string[], color: string, opts: { minzoom?: number; opacity?: number } = {}) => {
    const o: any = { id, type: 'fill', source: 'pm', 'source-layer': 'landuse', filter: kindIn(kinds), paint: { 'fill-color': color } };
    if (opts.minzoom) o.minzoom = opts.minzoom;
    if (opts.opacity != null) o.paint['fill-opacity'] = opts.opacity;
    add(o);
  };
  // 线宽随缩放变化：w(z1, w1, z2, w2, ...)
  const w = (...stops: number[]) => ['interpolate', ['exponential', 1.5], ['zoom'], ...stops];
  const round = { 'line-cap': 'round', 'line-join': 'round' };

  // ===== 底 =====
  add({ id: 'bg', type: 'background', paint: { 'background-color': PM.paper } });
  add({ id: 'earth', type: 'fill', source: 'pm', 'source-layer': 'earth', filter: ['==', ['get', 'kind'], 'earth'], paint: { 'fill-color': PM.earth } });
  add({
    id: 'landcover', type: 'fill', source: 'pm', 'source-layer': 'landcover', maxzoom: 8,
    paint: {
      'fill-color': ['match', ['get', 'kind'], 'forest', PM.wood, 'grassland', PM.green, 'farmland', PM.green, 'glacier', PM.ice, 'barren', PM.sand, PM.green],
      'fill-opacity': 0.55,
    },
  });

  // ===== 土地利用 =====
  fill('lu-wood', ['forest', 'wood', 'scrub'], PM.wood, { minzoom: 6 });
  fill('lu-grass', ['grass', 'meadow', 'grassland', 'farmland', 'allotments', 'village_green', 'orchard', 'vineyard', 'farmyard'], PM.green, { minzoom: 6 });
  fill('lu-park', ['park', 'garden', 'nature_reserve', 'recreation_ground', 'dog_park', 'national_park', 'protected_area'], PM.park, { minzoom: 5 });
  fill('lu-sand', ['sand', 'beach', 'bare_rock', 'barren', 'quarry'], PM.sand, { minzoom: 9 });
  fill('lu-glacier', ['glacier'], PM.ice, { minzoom: 5 });
  fill('lu-wetland', ['wetland'], PM.wet, { minzoom: 8 });
  fill('lu-built', ['residential', 'commercial', 'industrial', 'retail', 'railway', 'military', 'pedestrian', 'platform', 'other'], PM.built, { minzoom: 10, opacity: 0.7 });
  fill('lu-inst', ['school', 'college', 'university', 'hospital', 'kindergarten'], PM.inst, { minzoom: 11 });
  fill('lu-sport', ['pitch', 'playground', 'golf_course', 'zoo', 'theme_park', 'stadium'], PM.sport, { minzoom: 12 });
  fill('lu-grave', ['cemetery'], PM.grave, { minzoom: 11 });
  fill('lu-aerodrome', ['aerodrome', 'airfield'], PM.aero, { minzoom: 9 });
  add({
    id: 'lu-aerodrome-case', type: 'line', source: 'pm', 'source-layer': 'landuse', minzoom: 10, filter: kindIn(['aerodrome', 'airfield']),
    paint: { 'line-color': PM.aeroCase, 'line-width': w(10, 0.5, 14, 1.2) },
  });

  // ===== 水 =====
  // fill 层拿到折线会把首尾相连当成面来填充，沿河道糊出假水面，所以面和线分两层
  add({ id: 'water', type: 'fill', source: 'pm', 'source-layer': 'water', filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'fill-color': PM.water } });
  add({
    id: 'waterway', type: 'line', source: 'pm', 'source-layer': 'water', minzoom: 9,
    filter: ['all', ['==', ['geometry-type'], 'LineString'], kindIn(['river', 'canal', 'stream', 'ditch'])],
    paint: { 'line-color': PM.water, 'line-width': w(9, 0.5, 12, 1.2, 15, 3, 18, 7) },
  });

  // ===== 机场道面、码头（画在道路之下）=====
  fill('aero-runway-area', ['runway'], PM.apron, { minzoom: 11 });
  add({
    id: 'pier', type: 'line', source: 'pm', 'source-layer': 'roads', minzoom: 13, filter: detailIn(['pier']),
    paint: { 'line-color': PM.earth, 'line-width': w(13, 1, 18, 6) },
  });

  // ===== 道路 =====
  // [名称, kind_detail 列表, 路面色, 描边色, 起始缩放, 宽度档位]
  // 先画完所有描边再画所有路面，否则高等级道路的描边会切断低等级道路的路面
  const ROADS: [string, string[], string, string, number, number[]][] = [
    ['service', ['service', 'alley', 'driveway', 'parking_aisle', 'emergency_access'], PM.road, PM.roadCase, 14, [14, 0.8, 16, 2.4, 18, 6]],
    ['minor', ['residential', 'unclassified', 'living_street', 'raceway'], PM.road, PM.roadCase, 12, [12, 0.7, 15, 3, 18, 11]],
    ['tertiary', ['tertiary', 'tertiary_link'], PM.road, PM.roadCase, 10, [10, 0.8, 14, 3.4, 18, 14]],
    ['secondary', ['secondary', 'secondary_link'], PM.road, PM.roadCase, 9, [9, 0.9, 13, 3.4, 18, 18]],
    ['primary', ['primary', 'primary_link'], PM.major, PM.majorCase, 7, [7, 0.9, 12, 3.4, 18, 22]],
    ['trunk', ['trunk', 'trunk_link'], PM.major, PM.majorCase, 6, [6, 0.9, 12, 4, 18, 24]],
    ['motorway', ['motorway', 'motorway_link'], PM.motor, PM.motorCase, 5, [5, 1, 10, 3, 14, 9, 18, 28]],
  ];
  const notBridge = ['!=', ['get', 'is_bridge'], true];
  // 隧道：虚线描边、不画路面
  add({
    id: 'tunnel', type: 'line', source: 'pm', 'source-layer': 'roads', minzoom: 12,
    filter: ['all', ['==', ['get', 'is_tunnel'], true], detailIn(['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'residential', 'unclassified', 'motorway_link'])],
    layout: { 'line-cap': 'butt' },
    paint: { 'line-color': PM.roadCase, 'line-dasharray': [3, 2], 'line-width': w(12, 1.2, 16, 5, 18, 10) },
  });
  // 步道
  add({
    id: 'road-path', type: 'line', source: 'pm', 'source-layer': 'roads', minzoom: 14,
    filter: ['all', ['==', ['get', 'kind'], 'path'], ['!', detailIn(['pier'])]],
    layout: round,
    paint: { 'line-color': '#e9e4db', 'line-dasharray': [2, 1.5], 'line-width': w(14, 0.7, 18, 2.6) },
  });
  for (const [name, details, , caseColor, minzoom, widths] of ROADS) {
    add({
      id: `road-${name}-case`, type: 'line', source: 'pm', 'source-layer': 'roads', minzoom, filter: ['all', notBridge, detailIn(details)], layout: round,
      paint: { 'line-color': caseColor, 'line-width': w(...widths.map((v, k) => (k % 2 ? +(v * 1.3 + 0.7).toFixed(2) : v))) },
    });
  }
  for (const [name, details, color, , minzoom, widths] of ROADS) {
    add({
      id: `road-${name}`, type: 'line', source: 'pm', 'source-layer': 'roads', minzoom, filter: ['all', notBridge, detailIn(details)], layout: round,
      paint: { 'line-color': color, 'line-width': w(...widths) },
    });
  }
  // 桥：整体画在地面道路之上
  add({
    id: 'bridge-case', type: 'line', source: 'pm', 'source-layer': 'roads', minzoom: 12, filter: ['==', ['get', 'is_bridge'], true],
    layout: { 'line-cap': 'butt' }, paint: { 'line-color': PM.majorCase, 'line-width': w(12, 3.2, 16, 9, 18, 20) },
  });
  add({
    id: 'bridge', type: 'line', source: 'pm', 'source-layer': 'roads', minzoom: 12, filter: ['==', ['get', 'is_bridge'], true],
    layout: round, paint: { 'line-color': PM.road, 'line-width': w(12, 1.6, 16, 6, 18, 16) },
  });

  // ===== 机场跑道、滑行道 =====
  add({
    id: 'aeroway-taxiway-case', type: 'line', source: 'pm', 'source-layer': 'roads', minzoom: 12, filter: detailIn(['taxiway']), layout: round,
    paint: { 'line-color': PM.aeroCase, 'line-width': w(12, 1.2, 15, 4, 18, 13) },
  });
  add({
    id: 'aeroway-taxiway', type: 'line', source: 'pm', 'source-layer': 'roads', minzoom: 12, filter: detailIn(['taxiway']), layout: round,
    paint: { 'line-color': '#f7f6fa', 'line-width': w(12, 0.6, 15, 2.6, 18, 10) },
  });
  add({
    id: 'aeroway-runway-case', type: 'line', source: 'pm', 'source-layer': 'roads', minzoom: 10, filter: detailIn(['runway']), layout: { 'line-cap': 'butt' },
    paint: { 'line-color': PM.aeroCase, 'line-width': w(10, 2, 13, 7, 18, 34) },
  });
  add({
    id: 'aeroway-runway', type: 'line', source: 'pm', 'source-layer': 'roads', minzoom: 10, filter: detailIn(['runway']), layout: { 'line-cap': 'butt' },
    paint: { 'line-color': '#ffffff', 'line-width': w(10, 1.2, 13, 5, 18, 28) },
  });

  // ===== 轨道 =====
  add({
    id: 'rail-case', type: 'line', source: 'pm', 'source-layer': 'roads', minzoom: 11, filter: detailIn(['rail', 'light_rail', 'monorail']),
    paint: { 'line-color': PM.railCase, 'line-width': w(11, 1.2, 16, 4) },
  });
  add({
    id: 'rail', type: 'line', source: 'pm', 'source-layer': 'roads', minzoom: 11, filter: detailIn(['rail', 'light_rail', 'monorail']),
    paint: { 'line-color': '#f3f0ea', 'line-width': w(11, 0.6, 16, 2), 'line-dasharray': [2.5, 2.5] },
  });
  add({
    id: 'rail-subway', type: 'line', source: 'pm', 'source-layer': 'roads', minzoom: 13, filter: detailIn(['subway']),
    paint: { 'line-color': PM.rail, 'line-width': w(13, 0.6, 17, 2), 'line-dasharray': [3, 2], 'line-opacity': 0.7 },
  });
  add({
    id: 'ferry', type: 'line', source: 'pm', 'source-layer': 'roads', minzoom: 9, filter: ['==', ['get', 'kind'], 'ferry'],
    paint: { 'line-color': PM.waterInk, 'line-width': w(9, 0.5, 14, 1.2), 'line-dasharray': [4, 3], 'line-opacity': 0.6 },
  });

  // ===== 建筑（平面；3D 建筑在运行时另加一层）=====
  add({
    id: 'buildings', type: 'fill', source: 'pm', 'source-layer': 'buildings', minzoom: 14, filter: ['==', ['get', 'kind'], 'building'],
    paint: { 'fill-color': PM.bldg, 'fill-outline-color': PM.bldgCase },
  });

  // ===== 行政边界 =====
  add({
    id: 'boundary-county', type: 'line', source: 'pm', 'source-layer': 'boundaries', minzoom: 8, filter: kindIn(['county', 'locality']),
    paint: { 'line-color': PM.bound, 'line-dasharray': [2, 3], 'line-width': w(8, 0.4, 13, 1), 'line-opacity': 0.7 },
  });
  add({
    id: 'boundary-region', type: 'line', source: 'pm', 'source-layer': 'boundaries', minzoom: 4, filter: kindIn(['region']),
    paint: { 'line-color': PM.bound, 'line-dasharray': [4, 2], 'line-width': w(4, 0.5, 10, 1.4) },
  });
  add({
    id: 'boundary-country', type: 'line', source: 'pm', 'source-layer': 'boundaries', filter: kindIn(['country']),
    paint: { 'line-color': '#b3aa9e', 'line-width': w(2, 0.7, 8, 2, 12, 3) },
  });

  // ===== 标注 =====
  const halo = (hw: number) => ({ 'text-color': PM.ink, 'text-halo-color': PM.halo, 'text-halo-width': hw, 'text-halo-blur': 0.3 });
  add({
    id: 'water-label-line', type: 'symbol', source: 'pm', 'source-layer': 'water', minzoom: 12,
    filter: ['all', ['==', ['geometry-type'], 'LineString'], ['has', 'name']],
    layout: { 'text-field': PM_NAME, 'text-font': PM_FONT, 'symbol-placement': 'line', 'text-size': 11, 'text-letter-spacing': 0.05 },
    paint: { 'text-color': PM.waterInk, 'text-halo-color': PM.halo, 'text-halo-width': 1.2 },
  });
  add({
    id: 'water-label', type: 'symbol', source: 'pm', 'source-layer': 'water', minzoom: 8,
    filter: ['all', ['==', ['geometry-type'], 'Polygon'], ['has', 'name']],
    layout: { 'text-field': PM_NAME, 'text-font': PM_FONT, 'text-max-width': 7, 'text-size': ['interpolate', ['linear'], ['zoom'], 8, 10, 14, 13] },
    paint: { 'text-color': PM.waterInk, 'text-halo-color': PM.halo, 'text-halo-width': 1.2 },
  });
  add({
    id: 'road-label', type: 'symbol', source: 'pm', 'source-layer': 'roads', minzoom: 13,
    filter: ['all', ['has', 'name'], kindIn(['highway', 'major_road', 'medium_road', 'minor_road'])],
    layout: { 'text-field': PM_NAME, 'text-font': PM_FONT, 'symbol-placement': 'line', 'text-size': ['interpolate', ['linear'], ['zoom'], 13, 10, 17, 12], 'symbol-spacing': 260 },
    paint: { 'text-color': PM.dim, 'text-halo-color': PM.halo, 'text-halo-width': 1.4 },
  });
  // 兴趣点：用 min_zoom 控制密度，只挑对看图有用的类别
  add({
    id: 'poi-label', type: 'symbol', source: 'pm', 'source-layer': 'pois', minzoom: 14,
    filter: ['all', ['has', 'name'], ['>=', ['zoom'], ['get', 'min_zoom']],
      kindIn(['hospital', 'school', 'university', 'college', 'museum', 'library', 'park', 'attraction', 'station', 'bus_station', 'marina', 'stadium',
        'theatre', 'zoo', 'peak', 'police', 'fire_station', 'townhall', 'place_of_worship', 'nature_reserve', 'golf_course', 'terminal'])],
    layout: { 'text-field': PM_NAME, 'text-font': PM_FONT, 'text-max-width': 8, 'text-size': 11, 'text-anchor': 'top', 'text-offset': [0, 0.4], 'text-optional': true },
    paint: { 'text-color': PM.poi, 'text-halo-color': PM.halo, 'text-halo-width': 1.3 },
  });
  add({
    id: 'aerodrome-label', type: 'symbol', source: 'pm', 'source-layer': 'pois', minzoom: 11,
    filter: ['all', ['has', 'name'], ['==', ['get', 'kind'], 'aerodrome']],
    layout: { 'text-field': PM_NAME, 'text-font': PM_FONT, 'text-max-width': 9, 'text-size': ['interpolate', ['linear'], ['zoom'], 11, 10, 15, 13] },
    paint: { 'text-color': '#6a6478', 'text-halo-color': PM.halo, 'text-halo-width': 1.6 },
  });
  // 地名：越重要的层越靠后画，越不容易被挤掉
  add({
    id: 'place-neighbourhood', type: 'symbol', source: 'pm', 'source-layer': 'places', minzoom: 13, filter: kindIn(['neighbourhood', 'macrohood']),
    layout: { 'text-field': PM_NAME, 'text-font': PM_FONT, 'text-max-width': 7, 'text-size': ['interpolate', ['linear'], ['zoom'], 13, 10, 16, 12], 'text-letter-spacing': 0.04, 'text-transform': 'uppercase' },
    paint: { 'text-color': PM.dim, 'text-halo-color': PM.halo, 'text-halo-width': 1.4 },
  });
  add({
    id: 'place-village', type: 'symbol', source: 'pm', 'source-layer': 'places', minzoom: 9,
    filter: detailIn(['village', 'hamlet', 'isolated_dwelling', 'farm', 'locality']),
    layout: { 'text-field': PM_NAME, 'text-font': PM_FONT, 'text-max-width': 7, 'text-size': ['interpolate', ['linear'], ['zoom'], 9, 9.5, 15, 12], 'symbol-sort-key': ['coalesce', ['get', 'min_zoom'], 15] },
    paint: halo(1.4),
  });
  add({
    id: 'place-town', type: 'symbol', source: 'pm', 'source-layer': 'places', minzoom: 8, filter: detailIn(['town', 'suburb']),
    layout: { 'text-field': PM_NAME, 'text-font': PM_FONT, 'text-max-width': 7, 'text-size': ['interpolate', ['linear'], ['zoom'], 8, 11, 14, 14] },
    paint: halo(1.5),
  });
  add({
    id: 'place-city', type: 'symbol', source: 'pm', 'source-layer': 'places', minzoom: 4, filter: detailIn(['city']),
    layout: { 'text-field': PM_NAME, 'text-font': PM_FONT, 'text-max-width': 8, 'text-size': ['interpolate', ['linear'], ['zoom'], 4, 11, 8, 14, 13, 18] },
    paint: halo(1.8),
  });
  add({
    id: 'place-region', type: 'symbol', source: 'pm', 'source-layer': 'places', minzoom: 4, maxzoom: 9, filter: kindIn(['region']),
    layout: { 'text-field': PM_NAME, 'text-font': PM_FONT, 'text-max-width': 8, 'text-size': ['interpolate', ['linear'], ['zoom'], 4, 10, 8, 13], 'text-letter-spacing': 0.08, 'text-transform': 'uppercase' },
    paint: { 'text-color': PM.dim, 'text-halo-color': PM.halo, 'text-halo-width': 1.5 },
  });
  add({
    id: 'place-country', type: 'symbol', source: 'pm', 'source-layer': 'places', maxzoom: 8, filter: kindIn(['country']),
    layout: { 'text-field': PM_NAME, 'text-font': PM_FONT, 'text-max-width': 8, 'text-size': ['interpolate', ['linear'], ['zoom'], 2, 11, 6, 15], 'text-letter-spacing': 0.06 },
    paint: halo(1.8),
  });

  return { version: 8, glyphs: GLYPH_URL, sources: { pm: { type: 'vector', url: `pmtiles://${url}` } }, layers: L };
}

export function blankStyle(color: string): maplibregl.StyleSpecification {
  return { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': color } }] };
}

// ---------------- 底图控制 ----------------
export interface BasemapOptions {
  tiles: TileListing;
  center: [number, number];
  onlineStyle?: string;        // 在线样式地址，来自城市配置
  fallbackBackground: string;  // 两种底图都不可用时的背景色
  ui: {
    mode: HTMLSelectElement; hill: HTMLInputElement; hillNote: HTMLElement;
    bldg: HTMLInputElement; bldgNote: HTMLElement; hint: HTMLElement; attrib: HTMLElement;
  };
}

// 本地档案里选覆盖城市中心、缩放级最高的一个；同级取文件大的
export function pickArchive(list: TileArchive[], [lon, lat]: [number, number]): TileArchive | null {
  const ok = list.filter((a) => lon >= a.bounds[0] && lon <= a.bounds[2] && lat >= a.bounds[1] && lat <= a.bounds[3]);
  ok.sort((a, b) => b.maxZoom - a.maxZoom || b.bytes - a.bytes);
  return ok[0] ?? null;
}

export function setupBasemap(map: maplibregl.Map, opts: BasemapOptions) {
  registerProtocols();
  const { ui } = opts;
  const archive = pickArchive(opts.tiles.pmtiles, opts.center);
  const demOk = opts.tiles.dem;
  let active: Kind = 'blank';
  let onlineTimer: ReturnType<typeof setTimeout> | undefined;
  let hidden2d: string[] = [];   // 被 3D 建筑层顶替而隐藏的平面建筑层

  const link = (text: string, href: string) => `<a href="${href}" target="_blank" rel="noopener">${text}</a>`;
  const OSM = link('OpenStreetMap', 'https://www.openstreetmap.org/copyright');
  function showAttrib() {
    let h = active === 'pmtiles' ? `${link('Protomaps', 'https://protomaps.com')} / ${OSM}（本地）`
      : active === 'online' ? `${link('OpenFreeMap', 'https://openfreemap.org/')} / ${OSM}` : '无';
    if (map.getLayer('hillshade')) h += ` · 地形 ${link('AWS Terrain Tiles', 'https://registry.opendata.aws/terrain-tiles/')}`;
    ui.attrib.innerHTML = h;
  }

  function use(kind: Kind, hint: string) {
    clearTimeout(onlineTimer);
    active = kind;
    ui.hint.textContent = hint;
    if (kind === 'pmtiles') {
      map.setStyle(protomapsStyle(`${location.origin}/tiles/${archive!.name}`), { diff: false });
    } else if (kind === 'online') {
      map.setStyle(opts.onlineStyle!, { diff: false });
      // 在线样式加载不出来时不一定报错，8 秒后还没有图层就换本地底图
      onlineTimer = setTimeout(() => { if (active === 'online' && styleFailed()) offline('在线底图不可用，已切换到'); }, 8000);
    } else {
      map.setStyle(blankStyle(opts.fallbackBackground), { diff: false });
    }
  }
  function styleFailed() {
    try { return (map.getStyle()?.layers?.length ?? 0) <= 3; } catch { return true; }
  }
  function offline(why: string) {
    if (archive) use('pmtiles', `${why}本地街道级底图 · ${archive.name}（z${archive.minZoom}–${archive.maxZoom}）`);
    else use('blank', `${why}纯色背景：tiles/ 下没有覆盖本城市的 .pmtiles 文件`);
  }
  function set(mode: BasemapMode) {
    ui.mode.value = mode;
    if (mode === 'online' && opts.onlineStyle) use('online', '在线底图 · OpenFreeMap');
    else if (mode === 'online') offline('城市配置里没有在线底图地址，改用');
    else offline('');
  }

  // ----- 山体阴影 -----
  function syncHillshade() {
    const want = demOk && ui.hill.checked;
    if (want && !map.getSource('dem')) {
      // 高程瓦片只到 z8，更高缩放由 MapLibre 放大使用；地形平滑，放大后几乎无损
      map.addSource('dem', { type: 'raster-dem', tiles: [`${location.origin}/tiles/dem/{z}/{x}/{y}.png`], tileSize: 256, encoding: 'terrarium', maxzoom: 8 });
      // 垫在道路和标注之下，否则会把路网糊掉
      const before = map.getStyle().layers.find((l) => l.type === 'line' || l.type === 'symbol')?.id;
      map.addLayer({
        id: 'hillshade', type: 'hillshade', source: 'dem',
        paint: { 'hillshade-exaggeration': 0.28, 'hillshade-shadow-color': 'rgba(88,96,112,0.34)', 'hillshade-highlight-color': 'rgba(255,255,255,0.22)', 'hillshade-accent-color': 'rgba(0,0,0,0)' },
      }, before);
    } else if (!want && map.getLayer('hillshade')) {
      map.removeLayer('hillshade'); map.removeSource('dem');
    }
    showAttrib();
  }

  // ----- 3D 建筑 -----
  // 两种底图的建筑字段不同：
  //   本地 Protomaps      source-layer "buildings"，高度字段 height / min_height
  //   在线 OpenMapTiles   source-layer "building"，高度字段 render_height / render_min_height，
  //                       带 hide_3d 标记的要素不该拉伸
  function onlineBuildingLayers() {
    const ls = map.getStyle()?.layers ?? [];
    let source: string | null = null; const hide: string[] = [];
    for (const l of ls as any[]) {
      if (l['source-layer'] !== 'building') continue;
      source ??= l.source;
      if (l.type === 'fill' || l.type === 'line') hide.push(l.id);
    }
    return source ? { source, hide } : null;
  }
  // Protomaps 的建筑从 z11 起才有，只到 z9 的档案画不出来
  function bldgAvailable(): [boolean, string] {
    if (active === 'pmtiles') return archive!.maxZoom >= 11 ? [true, ''] : [false, `此数据包只到 z${archive!.maxZoom}，无建筑`];
    if (active === 'online') return onlineBuildingLayers() ? [true, ''] : [false, '无建筑数据'];
    return [false, '无建筑数据'];
  }
  function removeBldg3d() {
    if (map.getLayer('buildings-3d')) map.removeLayer('buildings-3d');
    for (const id of hidden2d) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', 'visible');
    hidden2d = [];
  }
  function syncBldg3d() {
    const [ok, why] = bldgAvailable();
    ui.bldg.disabled = !ok; ui.bldgNote.textContent = why;
    if (!ok || !ui.bldg.checked) { removeBldg3d(); return; }
    if (map.getLayer('buildings-3d')) return;
    // z14→14.7 之间让建筑从平面长起来，避免整片突然弹出；没有高度的建筑按 8 米
    const grow = (field: string, fallback: number) => ['interpolate', ['linear'], ['zoom'], 14, 0, 14.7, ['coalesce', ['get', field], fallback]];
    let def: any, hide: string[];
    if (active === 'pmtiles') {
      def = {
        id: 'buildings-3d', type: 'fill-extrusion', source: 'pm', 'source-layer': 'buildings', minzoom: 14,
        paint: { 'fill-extrusion-color': PM.bldg, 'fill-extrusion-height': grow('height', 8), 'fill-extrusion-base': grow('min_height', 0), 'fill-extrusion-opacity': 0.9 },
      };
      hide = ['buildings'];
    } else {
      const b = onlineBuildingLayers()!;
      def = {
        id: 'buildings-3d', type: 'fill-extrusion', source: b.source, 'source-layer': 'building', minzoom: 14, filter: ['!=', ['get', 'hide_3d'], true],
        paint: { 'fill-extrusion-color': '#e0ddd8', 'fill-extrusion-height': grow('render_height', 8), 'fill-extrusion-base': grow('render_min_height', 0), 'fill-extrusion-opacity': 0.9 },
      };
      hide = b.hide;
    }
    // 压住道路，但不盖掉地名
    map.addLayer(def, map.getStyle().layers.find((l) => l.type === 'symbol')?.id);
    // 平面建筑留在下面会和 3D 底座错位，先藏起来
    for (const id of hide) {
      if (!map.getLayer(id)) continue;
      map.setLayoutProperty(id, 'visibility', 'none'); hidden2d.push(id);
    }
  }

  // setStyle 会清空所有 source 和 layer，新样式加载完成后重新挂上阴影和 3D 建筑
  map.on('style.load', () => { hidden2d = []; syncHillshade(); syncBldg3d(); });

  ui.hill.disabled = !demOk;
  ui.hillNote.textContent = demOk ? '' : '无数据';
  ui.hill.addEventListener('change', syncHillshade);
  ui.bldg.addEventListener('change', () => {
    syncBldg3d();
    // 正视图下看不出 3D，替用户把视角仰起来
    if (map.getLayer('buildings-3d') && map.getPitch() < 5) map.easeTo({ pitch: 50, duration: 700 });
  });
  ui.mode.addEventListener('change', () => set(ui.mode.value as BasemapMode));

  // 默认离线：本地有街道级瓦片就用它，不依赖外网；没有才用在线底图
  set(archive || !opts.onlineStyle ? 'offline' : 'online');
  return { set, archive };
}
