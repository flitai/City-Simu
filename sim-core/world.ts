// 世界：路网、寻路器、分区。内核、需求模型、策略共用同一个 World。
import { loadCity, type CityConfig } from '../shared/config.ts';
import { loadRoadGraph, type RoadGraph } from '../shared/roads.ts';
import { Router } from './routing.ts';
import { Zones } from './zones.ts';

export interface World {
  city: CityConfig | null;
  graph: RoadGraph;
  router: Router;
  zones: Zones;
}

export function makeWorld(graph: RoadGraph, city: CityConfig | null = null): World {
  const router = new Router(graph);
  return { city, graph, router, zones: new Zones(router, graph.lon, graph.lat) };
}

export function loadWorld(cityId: string): World {
  const city = loadCity(cityId);
  return makeWorld(loadRoadGraph(city), city);
}

/** 两个节点之间的直线距离，米 */
export function straight(w: World, a: number, b: number): number {
  return Math.hypot(w.router.x[a] - w.router.x[b], w.router.y[a] - w.router.y[b]);
}
