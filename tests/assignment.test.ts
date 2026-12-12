import test from 'node:test';
import assert from 'node:assert/strict';
import { maxWeightMatching, type Edge } from '../policies/solvers/assignment.ts';
import { Rng } from '../sim-core/rng.ts';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 暴力枚举：每个左点选一条边或不选，右点不重复 */
function brute(nL: number, edges: Edge[]): number {
  const by: Edge[][] = Array.from({ length: nL }, () => []);
  for (const e of edges) by[e.l].push(e);
  let best = 0;
  const used = new Set<number>();
  const go = (l: number, sum: number) => {
    if (l === nL) { if (sum > best) best = sum; return; }
    go(l + 1, sum);
    for (const e of by[l]) if (!used.has(e.r)) { used.add(e.r); go(l + 1, sum + e.w); used.delete(e.r); }
  };
  go(0, 0);
  return best;
}
const total = (m: Int32Array, edges: Edge[]) => { let s = 0; m.forEach((r, l) => { if (r >= 0) s += Math.max(...edges.filter((e) => e.l === l && e.r === r).map((e) => e.w)); }); return s; };

test('匹配：随机小算例与暴力枚举的最优值一致', () => {
  const rng = new Rng(3);
  for (let t = 0; t < 300; t++) {
    const nL = 1 + rng.int(6), nR = 1 + rng.int(6);
    const edges: Edge[] = [];
    const seen = new Set<string>();
    for (let k = 0; k < rng.int(14); k++) {
      const l = rng.int(nL), r = rng.int(nR);
      if (seen.has(`${l},${r}`)) continue;
      seen.add(`${l},${r}`);
      edges.push({ l, r, w: Math.round(rng.uniform(-5, 20)) }); // 含负权边：配上反而亏的不该配
    }
    const m = maxWeightMatching(nL, nR, edges);
    const rs = [...m].filter((r) => r >= 0);
    assert.equal(new Set(rs).size, rs.length, '右点不能重复');
    assert.ok(Math.abs(total(m, edges) - brute(nL, edges)) < 1e-9, `第 ${t} 个算例`);
  }
});

test('匹配（应失败对照）：全是负权边时一个也不配', () => {
  const m = maxWeightMatching(2, 2, [{ l: 0, r: 0, w: -1 }, { l: 1, r: 1, w: -3 }]);
  assert.deepEqual([...m], [-1, -1]);
});

test('匹配：需要改派才能达到最优', () => {
  // 左 0 最爱右 0（10），左 1 只能配右 0（9）；最优是 左0→右1（8）、左1→右0（9），共 17
  const m = maxWeightMatching(2, 2, [{ l: 0, r: 0, w: 10 }, { l: 0, r: 1, w: 8 }, { l: 1, r: 0, w: 9 }]);
  assert.deepEqual([...m], [1, 0]);
});

/** 独立真值：稠密矩阵上的匈牙利算法（O(n²m)）。没有的边按权 0 处理，等价于"可以不配" */
function hungarianMax(nL: number, nR: number, edges: Edge[]): number {
  const n = nL, m = nR + nL; // 多加 nL 个权为 0 的虚拟右点，保证每个左点都有得配
  const cost = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  for (const e of edges) cost[e.l + 1][e.r + 1] = Math.min(cost[e.l + 1][e.r + 1], -e.w);
  const u = new Float64Array(n + 1), v = new Float64Array(m + 1), p = new Int32Array(m + 1), way = new Int32Array(m + 1);
  for (let i = 1; i <= n; i++) {
    p[0] = i; let j0 = 0;
    const minv = new Float64Array(m + 1).fill(Infinity), used = new Uint8Array(m + 1);
    do {
      used[j0] = 1; const i0 = p[j0]; let delta = Infinity, j1 = 0;
      for (let j = 1; j <= m; j++) if (!used[j]) {
        const cur = cost[i0][j] - u[i0] - v[j];
        if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
        if (minv[j] < delta) { delta = minv[j]; j1 = j; }
      }
      for (let j = 0; j <= m; j++) { if (used[j]) { u[p[j]] += delta; v[j] -= delta; } else minv[j] -= delta; }
      j0 = j1;
    } while (p[j0] !== 0);
    do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0);
  }
  let total = 0;
  for (let j = 1; j <= m; j++) if (p[j] > 0) total -= cost[p[j]][j];
  return total;
}

test('大常数加小数的边权（批量匹配实际用的形式）：能结束，且与匈牙利算法的最优值一致', () => {
  // 这类随机算例没有复现过卡死（卡死需要特定的权值组合），这里验证的是量化之后最优性没有丢
  const rng = new Rng(77);
  for (let it = 0; it < 6; it++) {
    const nL = 120 + rng.int(60), nR = 80 + rng.int(120);
    const edges: Edge[] = [];
    for (let l = 0; l < nL; l++) {
      const picked = new Set<number>();
      while (picked.size < 8) picked.add(rng.int(nR));
      for (const r of picked) edges.push({ l, r, w: 9120 - rng.uniform(0, 900) + 120 * rng.next() });
    }
    const m = maxWeightMatching(nL, nR, edges);
    const usedR = new Set<number>();
    let total = 0, matched = 0;
    for (let l = 0; l < nL; l++) {
      if (m[l] < 0) continue;
      assert.ok(!usedR.has(m[l]), '同一辆车被配了两次');
      usedR.add(m[l]); matched++;
      const e = edges.find((x) => x.l === l && x.r === m[l]);
      assert.ok(e, '配到了不存在的边');
      total += e.w;
    }
    const best = hungarianMax(nL, nR, edges);
    // 求解器把边权量化到 1e-6，所以允许每对 1e-6 的误差
    assert.ok(Math.abs(total - best) <= 1e-6 * matched + 1e-7, `总权 ${total}，最优 ${best}`);
  }
});

test('回归：2026-12-12 使仿真卡死的真实输入能结束，且与匈牙利算法的最优值一致', () => {
  // 北京标称规模、R1、种子 1，仿真时刻 27330 秒（7:35:30）的那一批：127 个订单、164 辆车、211 条边，
  // 边权 = 9000 − 接驾秒数。修复前，浮点舍入造成极小的正收益环，队列版 Bellman-Ford 不收敛。
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/matching-hang-20261212.json');
  const { nL, nR, edges } = JSON.parse(fs.readFileSync(file, 'utf8')) as { nL: number; nR: number; edges: Edge[] };
  const m = maxWeightMatching(nL, nR, edges);
  let total = 0, matched = 0;
  const usedR = new Set<number>();
  for (let l = 0; l < nL; l++) {
    if (m[l] < 0) continue;
    assert.ok(!usedR.has(m[l])); usedR.add(m[l]); matched++;
    total += edges.find((x) => x.l === l && x.r === m[l])!.w;
  }
  const best = hungarianMax(nL, nR, edges);
  // 这一批里 164 辆车的候选集中在少数订单上，最优解只配得上 31 对（修复后第一次运行时记下的值）
  assert.equal(matched, 31);
  assert.ok(Math.abs(total - best) <= 1e-6 * matched + 1e-7, `总权 ${total}，最优 ${best}`);
});
