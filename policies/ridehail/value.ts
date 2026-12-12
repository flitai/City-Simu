// 价值表 V(粗分区, 电量档, 时段)：一辆可用车在该状态下值多少（元）。
// 设计见 docs/dispatch/20-ridehail-design.md 第 3.4、3.6、3.7 节。
//
// 写成两层之和 V = G[时段, 档] + H[时段, 区, 档]：G 是全城层，H 是分区层的修正。
// 初值来自全日规划的对偶变量；时序差分修正时两层各有步长。
// 超出时域的时刻取终端价值：电量 × 每单位电量状态的价值（电池容量 × 平均电价）。

/** 可以直接写成 JSON 的价值表 */
export interface ValueTableData {
  nz: number; K: number; T: number;
  /** 时段长和时域起点，秒 */
  dt: number; t0: number;
  /** 电量状态为 1 的车在时域之外的价值，元 */
  terminalPerSoc: number;
  G: number[];
  H: number[];
}

export class ValueTable {
  readonly G: Float64Array;
  readonly H: Float64Array;

  constructor(readonly nz: number, readonly K: number, readonly T: number, readonly dt: number, readonly t0: number, readonly terminalPerSoc: number) {
    this.G = new Float64Array(T * K);
    this.H = new Float64Array(T * nz * K);
  }

  /** 从守恒约束的对偶变量（下标 (t·nz + i)·K + k）建表：G 取各区的平均，H 取差，再做保序 */
  static fromDuals(dual: ArrayLike<number>, nz: number, K: number, T: number, dt: number, t0: number, terminalPerSoc: number): ValueTable {
    const v = new ValueTable(nz, K, T, dt, t0, terminalPerSoc);
    for (let t = 0; t < T; t++) for (let k = 0; k < K; k++) {
      let s = 0;
      for (let i = 0; i < nz; i++) s += dual[(t * nz + i) * K + k];
      v.G[t * K + k] = s / nz;
      for (let i = 0; i < nz; i++) v.H[(t * nz + i) * K + k] = dual[(t * nz + i) * K + k] - s / nz;
    }
    v.isotonic();
    return v;
  }
  static fromData(d: ValueTableData): ValueTable {
    const v = new ValueTable(d.nz, d.K, d.T, d.dt, d.t0, d.terminalPerSoc);
    v.G.set(d.G); v.H.set(d.H);
    return v;
  }
  toData(): ValueTableData {
    return { nz: this.nz, K: this.K, T: this.T, dt: this.dt, t0: this.t0, terminalPerSoc: this.terminalPerSoc, G: Array.from(this.G), H: Array.from(this.H) };
  }

  /** 时刻 t 落在第几个时段；早于时域起点的算第 0 个，晚于时域的返回 T */
  period(t: number): number { return Math.max(0, Math.min(this.T, Math.floor((t - this.t0) / this.dt))); }
  /** 第 ti 个时段、i 区、第 k 档的价值 */
  at(i: number, k: number, ti: number): number {
    if (ti >= this.T) return (k / (this.K - 1)) * this.terminalPerSoc;
    return this.G[ti * this.K + k] + this.H[(ti * this.nz + i) * this.K + k];
  }
  /** 任意电量状态和时刻的价值：电量方向在线性插值，时间取所在时段 */
  get(i: number, soc: number, t: number): number {
    const ti = this.period(t);
    if (ti >= this.T) return Math.min(1, Math.max(0, soc)) * this.terminalPerSoc;
    const y = Math.min(1, Math.max(0, soc)) * (this.K - 1);
    let k = Math.floor(y), f = y - k;
    if (k >= this.K - 1) { k = this.K - 1; f = 0; }
    const a = this.at(i, k, ti);
    return f > 0 ? a + f * (this.at(i, k + 1, ti) - a) : a;
  }

  /** 时序差分更新：把误差 err 按插值比例分给 (i, soc, t) 两侧的电量档，全城层步长 aG，分区层步长 aH */
  update(i: number, soc: number, t: number, err: number, aG: number, aH: number): void {
    const ti = this.period(t);
    if (ti >= this.T) return;
    const y = Math.min(1, Math.max(0, soc)) * (this.K - 1);
    let k = Math.floor(y), f = y - k;
    if (k >= this.K - 1) { k = this.K - 1; f = 0; }
    this.G[ti * this.K + k] += aG * (1 - f) * err;
    this.H[(ti * this.nz + i) * this.K + k] += aH * (1 - f) * err;
    if (f > 0) {
      this.G[ti * this.K + k + 1] += aG * f * err;
      this.H[(ti * this.nz + i) * this.K + k + 1] += aH * f * err;
    }
  }

  /** 保序：对每个 (时段, 区)，把 G + H 沿电量方向调整为不减（相邻违反的档取平均），结果写回 H */
  isotonic(): void {
    const { K, nz, T } = this;
    const v = new Float64Array(K), w = new Float64Array(K), len = new Int32Array(K);
    for (let t = 0; t < T; t++) for (let i = 0; i < nz; i++) {
      const base = (t * nz + i) * K;
      // 合并相邻违反者算法：维护一串块，每块取块内平均
      let n = 0;
      for (let k = 0; k < K; k++) {
        v[n] = this.G[t * K + k] + this.H[base + k]; w[n] = 1; len[n] = 1; n++;
        while (n > 1 && v[n - 2] > v[n - 1]) {
          const tw = w[n - 2] + w[n - 1];
          v[n - 2] = (v[n - 2] * w[n - 2] + v[n - 1] * w[n - 1]) / tw; w[n - 2] = tw; len[n - 2] += len[n - 1]; n--;
        }
      }
      let k = 0;
      for (let b = 0; b < n; b++) for (let c = 0; c < len[b]; c++, k++) this.H[base + k] = v[b] - this.G[t * K + k];
    }
  }
}
