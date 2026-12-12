// 寻路：类型化数组实现的 A* 和有界 Dijkstra，供离线实验大量调用。
// 不改 shared/roads.ts；这里只读取 RoadGraph 的节点坐标和邻接表，转成压缩邻接数组。
//
// 行程时间的约定：
//   这里算的都是"自由流时间"，即 路段长度 ÷ min(路段限速, 该类交通工具的最高速度)。
//   实际行驶时间 = 自由流时间 × 拥堵系数 × 随机噪声，由调用方（motion.ts）乘上。
//   拥堵系数对全网取同一个值，所以不改变最短路，路径可以按自由流时间算。
import type { RoadGraph } from '../shared/roads.ts';

/** 交通工具类别：0 汽车，1 电动自行车 */
export const CAR = 0, BIKE = 1;
export type VehicleClass = 0 | 1;
/** 各类别的最高速度，米/秒。汽车不超过 80 km/h；电动自行车约 20 km/h */
export const CLASS_VMAX = [22.3, 5.5];

/** 一条路径：节点序列，以及到每个节点的累计自由流时间（秒）和累计距离（米） */
export interface Route {
  nodes: Int32Array;
  cumT: Float64Array;
  cumD: Float64Array;
}
export const routeTime = (r: Route) => r.cumT[r.cumT.length - 1];
export const routeDist = (r: Route) => r.cumD[r.cumD.length - 1];

class Heap {
  private id = new Int32Array(1024);
  private pr = new Float64Array(1024);
  size = 0;
  clear() { this.size = 0; }
  push(id: number, p: number) {
    if (this.size === this.id.length) {
      const ni = new Int32Array(this.size * 2); ni.set(this.id); this.id = ni;
      const np = new Float64Array(this.size * 2); np.set(this.pr); this.pr = np;
    }
    const ids = this.id, pr = this.pr;
    let i = this.size++;
    while (i > 0) {
      const par = (i - 1) >> 1;
      if (pr[par] <= p) break;
      ids[i] = ids[par]; pr[i] = pr[par]; i = par;
    }
    ids[i] = id; pr[i] = p;
  }
  /** 弹出优先级最小的元素，返回其 id；优先级存到 lastP */
  lastP = 0;
  pop(): number {
    const ids = this.id, pr = this.pr;
    const top = ids[0]; this.lastP = pr[0];
    const n = --this.size;
    if (n > 0) {
      const lid = ids[n], lp = pr[n];
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && pr[c + 1] < pr[c]) c++;
        if (pr[c] >= lp) break;
        ids[i] = ids[c]; pr[i] = pr[c]; i = c;
      }
      ids[i] = lid; pr[i] = lp;
    }
    return top;
  }
}

/**
 * 一次搜索用到的工作数组。一个 Search 同一时刻只保存一次搜索的结果，
 * 需要同时保留两次结果时向 Router 再要一个。
 */
export class Search {
  private g: Float64Array;      // 到各节点的时间
  private dist: Float64Array;   // 沿最短时间树到各节点的距离
  private par: Int32Array;      // 父节点
  private seen: Int32Array;     // 等于 cur 表示 g 有效
  private done: Int32Array;     // 等于 cur 表示已定标
  private cur = 0;
  private heap = new Heap();
  /** 最近一次 reach() 定标的节点，按时间升序；有效长度是 reachedCount */
  reached: Int32Array;
  reachedCount = 0;

  constructor(private r: Router) {
    const n = r.n;
    this.g = new Float64Array(n); this.dist = new Float64Array(n);
    this.par = new Int32Array(n); this.seen = new Int32Array(n); this.done = new Int32Array(n);
    this.reached = new Int32Array(n);
  }

  /** A* 最短时间路径。不可达返回 null */
  route(src: number, dst: number, cls: VehicleClass): Route | null {
    const r = this.r;
    if (src === dst) return { nodes: Int32Array.of(src), cumT: Float64Array.of(0), cumD: Float64Array.of(0) };
    if (r.comp[src] !== r.comp[dst]) return null;
    const { off, to, len, x, y } = r;
    const tm = r.time[cls], vmax = r.vmax[cls];
    const cur = ++this.cur;
    const g = this.g, dist = this.dist, par = this.par, seen = this.seen, done = this.done, heap = this.heap;
    const gx = x[dst], gy = y[dst];
    heap.clear();
    g[src] = 0; dist[src] = 0; par[src] = -1; seen[src] = cur;
    heap.push(src, Math.hypot(x[src] - gx, y[src] - gy) / vmax);
    while (heap.size > 0) {
      const u = heap.pop();
      if (done[u] === cur) continue;
      done[u] = cur;
      if (u === dst) break;
      const gu = g[u];
      for (let e = off[u], end = off[u + 1]; e < end; e++) {
        const v = to[e];
        if (done[v] === cur) continue;
        const nv = gu + tm[e];
        if (seen[v] !== cur || nv < g[v]) {
          seen[v] = cur; g[v] = nv; dist[v] = dist[u] + len[e]; par[v] = u;
          heap.push(v, nv + Math.hypot(x[v] - gx, y[v] - gy) / vmax);
        }
      }
    }
    if (done[dst] !== cur) return null;
    let cnt = 0;
    for (let c = dst; c !== -1; c = par[c]) cnt++;
    const nodes = new Int32Array(cnt), cumT = new Float64Array(cnt), cumD = new Float64Array(cnt);
    for (let c = dst, i = cnt - 1; c !== -1; c = par[c], i--) { nodes[i] = c; cumT[i] = g[c]; cumD[i] = dist[c]; }
    return { nodes, cumT, cumD };
  }

  /**
   * 从 src 出发的 Dijkstra，只展开时间不超过 maxT 的节点。
   * 结束后用 timeTo / distTo 查询，定标节点列在 reached 里。路网双向，所以也等于"各节点到 src 的时间"。
   */
  reach(src: number, cls: VehicleClass, maxT: number, mark?: Int32Array, maxHits = Infinity): number {
    const r = this.r;
    const { off, to, len } = r;
    const tm = r.time[cls];
    const cur = ++this.cur;
    const g = this.g, dist = this.dist, par = this.par, seen = this.seen, done = this.done, heap = this.heap;
    heap.clear();
    g[src] = 0; dist[src] = 0; par[src] = -1; seen[src] = cur;
    heap.push(src, 0);
    let cnt = 0, hits = 0;
    while (heap.size > 0) {
      const u = heap.pop();
      if (done[u] === cur) continue;
      if (heap.lastP > maxT) break;
      done[u] = cur;
      this.reached[cnt++] = u;
      // 提前结束：已经定标了足够多带标记的节点（mark[u] >= 0）
      if (mark && mark[u] >= 0 && ++hits >= maxHits) break;
      const gu = g[u];
      for (let e = off[u], end = off[u + 1]; e < end; e++) {
        const v = to[e];
        if (done[v] === cur) continue;
        const nv = gu + tm[e];
        if (nv > maxT) continue;
        if (seen[v] !== cur || nv < g[v]) {
          seen[v] = cur; g[v] = nv; dist[v] = dist[u] + len[e]; par[v] = u;
          heap.push(v, nv);
        }
      }
    }
    this.reachedCount = cnt;
    return cnt;
  }
  /**
   * 多源有界搜索：从 srcs 里的所有节点同时出发，得到每个节点到"最近的那个源"的时间。
   * 路网双向，所以也等于每个节点开到最近的源要多久。结果同样用 timeTo / distTo 查询。
   */
  reachMulti(srcs: ArrayLike<number>, cls: VehicleClass, maxT: number): number {
    const r = this.r;
    const { off, to, len } = r;
    const tm = r.time[cls];
    const cur = ++this.cur;
    const g = this.g, dist = this.dist, par = this.par, seen = this.seen, done = this.done, heap = this.heap;
    heap.clear();
    const label = (this.label ??= new Int32Array(r.n));
    for (let i = 0; i < srcs.length; i++) {
      const s = srcs[i];
      if (seen[s] === cur) continue;
      g[s] = 0; dist[s] = 0; par[s] = -1; seen[s] = cur; label[s] = i;
      heap.push(s, 0);
    }
    let cnt = 0;
    while (heap.size > 0) {
      const u = heap.pop();
      if (done[u] === cur) continue;
      if (heap.lastP > maxT) break;
      done[u] = cur;
      this.reached[cnt++] = u;
      const gu = g[u];
      for (let e = off[u], end = off[u + 1]; e < end; e++) {
        const v = to[e];
        if (done[v] === cur) continue;
        const nv = gu + tm[e];
        if (nv > maxT) continue;
        if (seen[v] !== cur || nv < g[v]) {
          seen[v] = cur; g[v] = nv; dist[v] = dist[u] + len[e]; par[v] = u; label[v] = label[u];
          heap.push(v, nv);
        }
      }
    }
    this.reachedCount = cnt;
    return cnt;
  }

  private label: Int32Array | null = null;
  /** 最近一次 reachMulti() 中，离 node 最近的源在 srcs 里的下标；未到达返回 -1 */
  sourceOf(node: number): number { return this.label && this.done[node] === this.cur ? this.label[node] : -1; }

  /** 最近一次 reach() 中到 node 的时间；未到达返回 Infinity */
  timeTo(node: number): number { return this.done[node] === this.cur ? this.g[node] : Infinity; }
  /** 最近一次 reach() 中到 node 的距离；未到达返回 Infinity */
  distTo(node: number): number { return this.done[node] === this.cur ? this.dist[node] : Infinity; }
}

export class Router {
  readonly n: number;
  readonly x: Float64Array;
  readonly y: Float64Array;
  /** 压缩邻接数组：节点 u 的出边是 [off[u], off[u+1]) */
  readonly off: Int32Array;
  readonly to: Int32Array;
  readonly len: Float32Array;
  /** time[类别][边]：自由流时间，秒 */
  readonly time: Float32Array[];
  /** vmax[类别]：该类别在本路网上的最高速度，用作 A* 的启发函数 */
  readonly vmax: number[];
  /** 连通分量编号 */
  readonly comp: Int32Array;
  /** 最大连通分量的编号和节点数 */
  readonly mainComp: number;
  readonly mainSize: number;
  private cell = 400;
  private buckets = new Map<number, number[]>();
  private defaultSearch: Search | null = null;

  constructor(readonly graph: RoadGraph) {
    const n = this.n = graph.n;
    this.x = graph.x; this.y = graph.y;
    const off = this.off = new Int32Array(n + 1);
    for (let u = 0; u < n; u++) off[u + 1] = off[u] + graph.adj[u].length;
    const m = off[n];
    const to = this.to = new Int32Array(m);
    const len = this.len = new Float32Array(m);
    this.time = [new Float32Array(m), new Float32Array(m)];
    this.vmax = [0, 0];
    for (let u = 0; u < n; u++) {
      const nb = graph.adj[u], sp = graph.adjSpeed[u];
      for (let i = 0; i < nb.length; i++) {
        const e = off[u] + i, v = nb[i];
        const d = Math.max(0.5, Math.hypot(this.x[u] - this.x[v], this.y[u] - this.y[v]));
        to[e] = v; len[e] = d;
        for (const cls of [CAR, BIKE]) {
          const s = Math.min(sp[i], CLASS_VMAX[cls]);
          this.time[cls][e] = d / s;
          if (s > this.vmax[cls]) this.vmax[cls] = s;
        }
      }
    }
    // 连通分量
    const comp = this.comp = new Int32Array(n).fill(-1);
    const stack: number[] = [];
    let best = -1, bestSize = 0, nc = 0;
    for (let s = 0; s < n; s++) {
      if (comp[s] >= 0) continue;
      let size = 0;
      comp[s] = nc; stack.push(s);
      while (stack.length) {
        const u = stack.pop()!; size++;
        for (let e = off[u]; e < off[u + 1]; e++) { const v = to[e]; if (comp[v] < 0) { comp[v] = nc; stack.push(v); } }
      }
      if (size > bestSize) { bestSize = size; best = nc; }
      nc++;
    }
    this.mainComp = best; this.mainSize = bestSize;
    for (let i = 0; i < n; i++) {
      if (comp[i] !== best) continue;
      const k = this.key(this.x[i], this.y[i]);
      const b = this.buckets.get(k);
      if (b) b.push(i); else this.buckets.set(k, [i]);
    }
  }

  private key(x: number, y: number) { return (Math.floor(x / this.cell) + 32768) * 65536 + (Math.floor(y / this.cell) + 32768); }

  inMain(node: number): boolean { return this.comp[node] === this.mainComp; }

  /** 离 (x, y) 最近的、属于最大连通分量的节点。订单起讫点、门店、充电站都用它落到路网上 */
  nearestMain(x: number, y: number): number {
    const cx = Math.floor(x / this.cell), cy = Math.floor(y / this.cell);
    let best = -1, bestD = Infinity;
    for (let r = 0; r < 200; r++) {
      // 第 r 圈里的点离 (x,y) 至少 (r-1)*cell；已有更近的候选就可以停
      if (best >= 0 && (r - 1) * this.cell > bestD) break;
      for (let i = cx - r; i <= cx + r; i++) for (let j = cy - r; j <= cy + r; j++) {
        if (Math.max(Math.abs(i - cx), Math.abs(j - cy)) !== r) continue;
        const b = this.buckets.get((i + 32768) * 65536 + (j + 32768));
        if (!b) continue;
        for (const id of b) {
          const d = Math.hypot(this.x[id] - x, this.y[id] - y);
          if (d < bestD) { bestD = d; best = id; }
        }
      }
    }
    return best;
  }

  newSearch(): Search { return new Search(this); }
  private get s(): Search { return this.defaultSearch ??= new Search(this); }
  /** 用内置的搜索上下文求路径 */
  route(src: number, dst: number, cls: VehicleClass): Route | null { return this.s.route(src, dst, cls); }

  /**
   * 一组节点两两之间的自由流时间和距离（行为源，列为汇）。不可达处为 Infinity。
   * 用于区域间行程时间矩阵。
   */
  matrix(nodes: ArrayLike<number>, cls: VehicleClass): { time: Float64Array; dist: Float64Array; k: number } {
    const k = nodes.length;
    const time = new Float64Array(k * k), dist = new Float64Array(k * k);
    const s = this.newSearch();
    for (let i = 0; i < k; i++) {
      s.reach(nodes[i], cls, Infinity);
      for (let j = 0; j < k; j++) { time[i * k + j] = s.timeTo(nodes[j]); dist[i * k + j] = s.distTo(nodes[j]); }
    }
    return { time, dist, k };
  }
}
