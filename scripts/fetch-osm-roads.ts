// 从 OpenStreetMap（Overpass API）下载城市主干路网，生成 config/cities/<city>/roads.json，供模拟器使用。
// 用法：npm run fetch:roads -- beijing
// 可设置 OVERPASS_URL 换用镜像，例如 https://overpass.kumi.systems/api/interpreter
import fs from 'node:fs';
import path from 'node:path';
import { CITIES_DIR, loadCity } from '../shared/config.ts';
import type { RoadNetworkFile } from '../shared/roads.ts';

const cityId = process.argv[2] ?? 'beijing';
const city = loadCity(cityId);
const [w, s, e, n] = city.bounds;
const url = process.env.OVERPASS_URL ?? 'https://overpass-api.de/api/interpreter';
const SPEED: Record<string, number> = {
  motorway: 80, trunk: 70, primary: 50, secondary: 40, tertiary: 30,
  motorway_link: 40, trunk_link: 40, primary_link: 30, secondary_link: 30, tertiary_link: 25,
};
const query = `[out:json][timeout:180];
way["highway"~"^(${Object.keys(SPEED).join('|')})$"](${s},${w},${n},${e});
(._;>;);
out body qt;`;

console.log(`正在从 ${url} 下载 ${city.name} 路网，范围 ${city.bounds.join(', ')} ...`);
const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: query }) });
if (!res.ok) throw new Error(`Overpass 返回 ${res.status}: ${await res.text()}`);
const data = (await res.json()) as { elements: any[] };

const coords = new Map<number, [number, number]>();
for (const el of data.elements) if (el.type === 'node') coords.set(el.id, [el.lon, el.lat]);

const index = new Map<number, number>();
const nodes: [number, number][] = [];
const edges: [number, number, number][] = [];
const idOf = (osmId: number) => {
  let i = index.get(osmId);
  if (i === undefined) { i = nodes.length; index.set(osmId, i); const c = coords.get(osmId)!; nodes.push([+c[0].toFixed(7), +c[1].toFixed(7)]); }
  return i;
};
for (const el of data.elements) {
  if (el.type !== 'way') continue;
  const sp = SPEED[el.tags?.highway] ?? 30;
  const maxs = Number.parseInt(el.tags?.maxspeed ?? '', 10);
  const speed = Number.isFinite(maxs) ? maxs : sp;
  for (let i = 0; i + 1 < el.nodes.length; i++) {
    if (!coords.has(el.nodes[i]) || !coords.has(el.nodes[i + 1])) continue;
    edges.push([idOf(el.nodes[i]), idOf(el.nodes[i + 1]), speed]);
  }
}

// 只保留最大连通分量，避免车辆困在孤立路段
const adj: number[][] = nodes.map(() => []);
for (const [a, b] of edges) { adj[a].push(b); adj[b].push(a); }
const comp = new Int32Array(nodes.length).fill(-1);
let best = -1, bestSize = 0;
for (let i = 0, c = 0; i < nodes.length; i++) {
  if (comp[i] >= 0) continue;
  let size = 0;
  const stack = [i]; comp[i] = c;
  while (stack.length) { const u = stack.pop()!; size++; for (const v of adj[u]) if (comp[v] < 0) { comp[v] = c; stack.push(v); } }
  if (size > bestSize) { bestSize = size; best = c; }
  c++;
}
const remap = new Int32Array(nodes.length).fill(-1);
const outNodes: [number, number][] = [];
nodes.forEach((p, i) => { if (comp[i] === best) { remap[i] = outNodes.length; outNodes.push(p); } });
const outEdges = edges.filter(([a]) => comp[a] === best).map(([a, b, sp]) => [remap[a], remap[b], sp] as [number, number, number]);

const out: RoadNetworkFile = { version: 1, nodes: outNodes, edges: outEdges };
const file = path.join(CITIES_DIR, cityId, 'roads.json');
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(out));
console.log(`完成：${outNodes.length} 个节点，${outEdges.length} 条路段 -> ${file}`);
console.log('重新启动 npm run dev 后，模拟器会自动改用真实路网。');
