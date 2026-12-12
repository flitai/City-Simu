// 稀疏二部图的最大权匹配（不要求完全匹配）：左边是订单，右边是车辆或骑手，边权是把这一对配上的收益。
// 做法是最小费用流的逐次最短增广路：每次用队列优化的 Bellman-Ford 找一条收益最大的增广路，
// 收益不再为正时停止。逐次最短路保证每一步得到的都是该匹配数下的最大权匹配，所以停下时是全局最优。
// 规模：每批几十到几百个订单、每单十来个候选，远小于需要更复杂算法的程度。
//
// 数值：边权先乘 1e6 取整，之后全部是整数运算（双精度浮点数能精确表示 2^53 以内的整数），没有舍入误差。
// 不这样做会卡死：边权形如"9000 − 接驾秒数"时，浮点数在 9000 附近的最小间隔是 1.8e-12，
// 同一条路径按不同顺序相加会差出这么多，被当成"还能改进"，最短路循环永不收敛
// （2026-12-12 在北京标称规模的早高峰遇到，输入留在 tests/fixtures/matching-hang-20261212.json）。
// 代价是边权只精确到 1e-6，对以秒或元为单位的权没有影响。

/** 边权的量化倍数 */
const QUANT = 1e6;

export interface Edge { l: number; r: number; w: number }

/** 返回 matchL：左边第 i 个点配到的右边下标，未配为 -1。只保留能增加总收益的配对 */
export function maxWeightMatching(nL: number, nR: number, edges: Edge[]): Int32Array {
  const matchL = new Int32Array(nL).fill(-1), matchR = new Int32Array(nR).fill(-1);
  if (edges.length === 0) return matchL;
  // 左点的邻接表
  const head = new Int32Array(nL + 1);
  for (const e of edges) head[e.l + 1]++;
  for (let i = 0; i < nL; i++) head[i + 1] += head[i];
  const fill = head.slice(0, nL);
  const er = new Int32Array(edges.length), ew = new Float64Array(edges.length);
  let wmax = 0;
  for (const e of edges) { const k = fill[e.l]++; er[k] = e.r; ew[k] = Math.round(e.w * QUANT); wmax = Math.max(wmax, Math.abs(ew[k])); }
  if (!(wmax * (nL + 1) < 2 ** 52)) throw new Error(`边权太大（最大 ${wmax / QUANT}），整数运算会溢出`);
  // 最短路循环的出队次数上限。正常情况下远达不到；达到说明残量图里有正收益环，属于程序错误，直接报错而不是卡死
  const maxPops = (nL + 2) * (nL + nR + 2);
  // matchW[r]：r 当前配对的边权
  const matchW = new Float64Array(nR);
  const distL = new Float64Array(nL), distR = new Float64Array(nR);
  const prevL = new Int32Array(nR);      // 到达右点 r 的前一个左点
  const inQ = new Uint8Array(nL);
  const queue = new Int32Array(nL + 1);
  for (;;) {
    // 以所有未配的左点为源，求到各右点的最大收益路径（收益 = 新增边权 − 撤掉的边权）
    distL.fill(-Infinity); distR.fill(-Infinity); prevL.fill(-1);
    let qh = 0, qt = 0, qn = 0, pops = 0;
    const push = (l: number) => { if (!inQ[l]) { inQ[l] = 1; queue[qt] = l; qt = (qt + 1) % queue.length; qn++; } };
    for (let l = 0; l < nL; l++) if (matchL[l] < 0) { distL[l] = 0; push(l); }
    while (qn > 0) {
      const l = queue[qh]; qh = (qh + 1) % queue.length; qn--; inQ[l] = 0;
      if (++pops > maxPops) throw new Error('最大权匹配：最短路不收敛');
      const dl = distL[l];
      for (let k = head[l]; k < head[l + 1]; k++) {
        const r = er[k];
        if (matchL[l] === r) continue;
        const nd = dl + ew[k];
        if (nd > distR[r]) {
          distR[r] = nd; prevL[r] = l;
          const l2 = matchR[r];
          if (l2 >= 0) { const nd2 = nd - matchW[r]; if (nd2 > distL[l2]) { distL[l2] = nd2; push(l2); } }
        }
      }
    }
    // 选收益最大的空闲右点作增广路终点
    let best = -1, bestGain = 0;
    for (let r = 0; r < nR; r++) if (matchR[r] < 0 && distR[r] > bestGain) { bestGain = distR[r]; best = r; }
    if (best < 0) break;
    // 沿前驱回溯翻转
    let r = best;
    while (r >= 0) {
      const l = prevL[r];
      const prevR = matchL[l];
      let w = 0;
      for (let k = head[l]; k < head[l + 1]; k++) if (er[k] === r) { w = ew[k]; break; }
      matchL[l] = r; matchR[r] = l; matchW[r] = w;
      r = prevR;
    }
  }
  return matchL;
}
