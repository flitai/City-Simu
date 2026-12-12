// 报告用统计函数的单测：与手算的例子对照。
import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize, paired, significant, t975 } from '../experiments/report/stats.ts';

test('均值、标准差、区间与手算一致', () => {
  // 2、4、4、4、5、5、7、9：均值 5，离差平方和 32，样本方差 32/7
  const s = summarize([2, 4, 4, 4, 5, 5, 7, 9]);
  assert.equal(s.n, 8);
  assert.equal(s.mean, 5);
  assert.ok(Math.abs(s.sd - Math.sqrt(32 / 7)) < 1e-12);
  assert.ok(Math.abs(s.half - (2.365 * Math.sqrt(32 / 7)) / Math.sqrt(8)) < 1e-12);
});

test('只有一个样本时没有区间；没有样本时全是 NaN', () => {
  const one = summarize([3]);
  assert.equal(one.mean, 3);
  assert.ok(Number.isNaN(one.half));
  assert.equal(significant(one), false);
  assert.ok(Number.isNaN(summarize([]).mean));
});

test('配对差只用两边都有的种子', () => {
  const a = new Map([[1, 10], [2, 20], [3, 30]]);
  const b = new Map([[2, 21], [3, 33], [4, 99]]);
  const d = paired(a, b);
  assert.deepEqual(d.seeds, [2, 3]);
  assert.equal(d.mean, 2);
  // 差是 1 和 3：标准差 √2，半宽 12.706 × √2 / √2
  assert.ok(Math.abs(d.half - 12.706) < 1e-9);
  assert.equal(significant(d), false);
});

test('对照：两组各自波动很大，但同种子的差恒定，配对后显著', () => {
  const a = new Map<number, number>(), b = new Map<number, number>();
  [100, 300, 50, 700, 20].forEach((v, i) => { a.set(i + 1, v); b.set(i + 1, v + 5 + (i % 2) * 0.2); });
  const d = paired(a, b);
  assert.ok(significant(d));
  // 不配对：两组均值之差（约 5）远小于各自的区间半宽
  assert.ok(summarize([...a.values()]).half > 100);
});

test('t 分位数：自由度 9 是 2.262，大自由度退到 1.96', () => {
  assert.equal(t975(9), 2.262);
  assert.equal(t975(200), 1.96);
});
