// 仿真时钟与事件队列。时间单位是秒，从场景首日 00:00 起算。
// 同一时刻的事件按加入顺序执行，保证同种子运行逐字节可复现。

type Fn = () => void;

export class Engine {
  now = 0;
  private t: number[] = [];
  private seq: number[] = [];
  private fn: Fn[] = [];
  private counter = 0;
  processed = 0;

  get pending(): number { return this.t.length; }

  /** 在时刻 time 执行 fn。time 早于当前时刻时按当前时刻执行 */
  at(time: number, fn: Fn): void {
    const t = time < this.now ? this.now : time;
    const s = this.counter++;
    const T = this.t, S = this.seq, F = this.fn;
    let i = T.length;
    T.push(t); S.push(s); F.push(fn);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (T[p] < t || (T[p] === t && S[p] < s)) break;
      T[i] = T[p]; S[i] = S[p]; F[i] = F[p]; i = p;
    }
    T[i] = t; S[i] = s; F[i] = fn;
  }
  after(delay: number, fn: Fn): void { this.at(this.now + delay, fn); }

  /** 每隔 period 秒执行一次，首次在 first 时刻 */
  every(period: number, first: number, fn: Fn): void {
    const tick = () => { fn(); this.at(this.now + period, tick); };
    this.at(first, tick);
  }

  private pop(): Fn {
    const T = this.t, S = this.seq, F = this.fn;
    const top = F[0];
    const lt = T.pop()!, ls = S.pop()!, lf = F.pop()!;
    const n = T.length;
    if (n > 0) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && (T[c + 1] < T[c] || (T[c + 1] === T[c] && S[c + 1] < S[c]))) c++;
        if (T[c] > lt || (T[c] === lt && S[c] > ls)) break;
        T[i] = T[c]; S[i] = S[c]; F[i] = F[c]; i = c;
      }
      T[i] = lt; S[i] = ls; F[i] = lf;
    }
    return top;
  }

  /** 执行所有时刻不晚于 until 的事件，然后把时钟拨到 until */
  runUntil(until: number): void {
    while (this.t.length > 0 && this.t[0] <= until) {
      this.now = this.t[0];
      const f = this.pop();
      f();
      this.processed++;
    }
    if (until > this.now) this.now = until;
  }
}
