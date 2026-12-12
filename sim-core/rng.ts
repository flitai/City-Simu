// 可设种子的随机数。内核、需求模型、策略里的随机数只从这里取，禁止用 Math.random。
// 算法是 sfc32；种子经 splitmix32 展开。derive() 按用途派生互相独立的子流，
// 使"需求"子流不受策略影响，不同策略在同一种子下面对相同的订单（公共随机数）。

function splitmix32(a: number) {
  return () => {
    a = (a + 0x9e3779b9) | 0;
    let t = a ^ (a >>> 16); t = Math.imul(t, 0x21f0aaad);
    t = t ^ (t >>> 15); t = Math.imul(t, 0x735a2d97);
    return (t ^ (t >>> 15)) >>> 0;
  };
}

/** 字符串的 32 位哈希（FNV-1a） */
export function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

export class Rng {
  private a: number; private b: number; private c: number; private d: number;
  private spare: number | null = null;

  constructor(readonly seed: number) {
    const sm = splitmix32(seed >>> 0);
    this.a = sm(); this.b = sm(); this.c = sm(); this.d = sm();
    for (let i = 0; i < 12; i++) this.u32();
  }

  /** 按用途派生独立子流。同一 (种子, 标签) 总是得到同一个流 */
  derive(label: string): Rng { return new Rng((this.seed ^ hash32(label)) >>> 0); }

  u32(): number {
    const t = (((this.a + this.b) | 0) + this.d) | 0;
    this.d = (this.d + 1) | 0;
    this.a = this.b ^ (this.b >>> 9);
    this.b = (this.c + (this.c << 3)) | 0;
    this.c = (this.c << 21) | (this.c >>> 11);
    this.c = (this.c + t) | 0;
    return t >>> 0;
  }
  /** [0, 1) 均匀分布 */
  next(): number { return this.u32() / 4294967296; }
  /** [0, n) 的整数 */
  int(n: number): number { return Math.floor(this.next() * n); }
  uniform(lo: number, hi: number): number { return lo + (hi - lo) * this.next(); }

  /** 标准正态（Box-Muller，成对产生） */
  normal(): number {
    if (this.spare !== null) { const s = this.spare; this.spare = null; return s; }
    const u = 1 - this.next(), v = this.next();
    const r = Math.sqrt(-2 * Math.log(u)), th = 2 * Math.PI * v;
    this.spare = r * Math.sin(th);
    return r * Math.cos(th);
  }
  /** 指数分布，均值 mean */
  exp(mean: number): number { return -mean * Math.log(1 - this.next()); }
  /** 对数正态：ln X ~ N(mu, sigma^2) */
  lognormal(mu: number, sigma: number): number { return Math.exp(mu + sigma * this.normal()); }
  /** 给定均值和变异系数的对数正态 */
  lognormalMeanCv(mean: number, cv: number): number {
    const s2 = Math.log(1 + cv * cv);
    return this.lognormal(Math.log(mean) - s2 / 2, Math.sqrt(s2));
  }
  /** 伽马分布，形状 k、尺度 theta（Marsaglia-Tsang） */
  gamma(k: number, theta: number): number {
    if (k < 1) return this.gamma(k + 1, theta) * Math.pow(1 - this.next(), 1 / k);
    const d = k - 1 / 3, c = 1 / Math.sqrt(9 * d);
    for (;;) {
      let x: number, v: number;
      do { x = this.normal(); v = 1 + c * x; } while (v <= 0);
      v = v * v * v;
      const u = 1 - this.next();
      if (Math.log(u) < 0.5 * x * x + d - d * v + d * Math.log(v)) return d * v * theta;
    }
  }
  /** 泊松分布。均值小用乘积法，均值大用正态近似后取整（误差对本项目的计数足够小） */
  poisson(lambda: number): number {
    if (lambda <= 0) return 0;
    if (lambda < 30) {
      const L = Math.exp(-lambda);
      let k = 0, p = 1;
      do { k++; p *= this.next(); } while (p > L);
      return k - 1;
    }
    return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * this.normal()));
  }
  /** 按累积权重数组抽下标。cum 单调不减，cum[last] 为总权重 */
  pickCum(cum: ArrayLike<number>): number {
    const r = this.next() * cum[cum.length - 1];
    let lo = 0, hi = cum.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (cum[m] > r) hi = m; else lo = m + 1; }
    return lo;
  }
}

/** 权重数组转累积数组 */
export function cumulative(w: ArrayLike<number>): Float64Array {
  const c = new Float64Array(w.length);
  let s = 0;
  for (let i = 0; i < w.length; i++) { s += w[i]; c[i] = s; }
  return c;
}
