// 报告里的图：输出内嵌 SVG 字符串。颜色、字色都走 CSS 变量（定义在 report.ts 的样式里），深浅两种模式各有一套取值。
// 做法上的几条约束：一张图只有一个纵轴；分类颜色按固定顺序取前四个，不循环；文字不用数据的颜色；
// 网格线是实线细线，参考线才用虚线；每张图旁边都有同一批数字的表格。
// 悬停提示的内容放在 data-tip 属性里（第一行是标题，其余每行"名称\t数值\t颜色序号"），由页面脚本用 textContent 显示。

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** 取整齐的刻度 */
export function niceTicks(lo: number, hi: number, count = 5): number[] {
  if (!(hi > lo)) { hi = lo + 1; }
  const raw = (hi - lo) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((s) => s >= raw)!;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step - 1e-9) * step; v <= hi + step * 1e-9; v += step) out.push(Math.abs(v) < step * 1e-9 ? 0 : Number(v.toPrecision(12)));
  return out;
}
const fmtTick = (v: number, step: number) => {
  // 小数位数取到刻度间隔能写全为止（间隔 0.25 要两位）
  let d = 0;
  while (d < 4 && Math.abs(step * 10 ** d - Math.round(step * 10 ** d)) > 1e-9) d++;
  return v.toFixed(d);
};

export interface DotRow { label: string; mean: number; lo: number; hi: number; n: number; note?: string }
/**
 * 横向的"点加区间"图：每行一个策略，点是均值，横线是 95% 区间。单一颜色（各行是同一个量）。
 * ref 是参考线（上限、上界），带名字和数值。
 */
export function dotWhisker(o: { rows: DotRow[]; xLabel: string; digits: number; ref?: { x: number; label: string }; width?: number; xMin?: number; xMax?: number }): string {
  const W = o.width ?? 720, rowH = 30, left = 96, right = 72, top = 10, bottom = 40;
  const H = top + o.rows.length * rowH + bottom;
  const vals = o.rows.flatMap((r) => [r.lo, r.hi, r.mean]).filter(Number.isFinite);
  if (o.ref) vals.push(o.ref.x);
  let lo = o.xMin ?? Math.min(...vals), hi = o.xMax ?? Math.max(...vals);
  const pad = (hi - lo) * 0.06 || Math.abs(hi) * 0.05 || 1;
  if (o.xMin === undefined) lo -= pad;
  if (o.xMax === undefined) hi += pad;
  const ticks = niceTicks(lo, hi, 6).filter((t) => t >= lo && t <= hi);
  const step = ticks.length > 1 ? ticks[1] - ticks[0] : 1;
  const x = (v: number) => left + ((v - lo) / (hi - lo)) * (W - left - right);
  const plotB = top + o.rows.length * rowH;
  let s = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(o.xLabel)}">`;
  for (const t of ticks) s += `<line class="grid" x1="${x(t).toFixed(1)}" x2="${x(t).toFixed(1)}" y1="${top}" y2="${plotB}"/><text class="ax" x="${x(t).toFixed(1)}" y="${plotB + 16}" text-anchor="middle">${fmtTick(t, step)}</text>`;
  s += `<line class="axis" x1="${left}" x2="${W - right}" y1="${plotB}" y2="${plotB}"/><text class="ax" x="${(left + W - right) / 2}" y="${H - 6}" text-anchor="middle">${esc(o.xLabel)}</text>`;
  if (o.ref) {
    const rx = x(o.ref.x).toFixed(1);
    s += `<line class="ref" x1="${rx}" x2="${rx}" y1="${top}" y2="${plotB}"/><text class="ax" x="${rx}" y="${top + 2}" text-anchor="end" dx="-5" dy="8">${esc(o.ref.label)} ${o.ref.x.toFixed(o.digits)}</text>`;
  }
  o.rows.forEach((r, i) => {
    const cy = top + i * rowH + rowH / 2;
    const tip = `${r.label}\n均值\t${r.mean.toFixed(o.digits)}\t1\n95% 区间\t${Number.isFinite(r.lo) ? r.lo.toFixed(o.digits) + ' 到 ' + r.hi.toFixed(o.digits) : '只有一个种子'}\t\n种子数\t${r.n}\t${r.note ? '\n' + r.note + '\t\t' : ''}`;
    s += `<g class="hit" tabindex="0" data-tip="${esc(tip)}"><rect x="0" y="${cy - rowH / 2}" width="${W}" height="${rowH}" fill="transparent"/>`;
    s += `<text class="lab" x="${left - 10}" y="${cy + 4}" text-anchor="end">${esc(r.label)}</text>`;
    if (Number.isFinite(r.lo)) s += `<line class="s1 whisk" x1="${x(r.lo).toFixed(1)}" x2="${x(r.hi).toFixed(1)}" y1="${cy}" y2="${cy}"/>`;
    s += `<circle class="s1 dot" cx="${x(r.mean).toFixed(1)}" cy="${cy}" r="5"/>`;
    s += `<text class="val" x="${W - right + 8}" y="${cy + 4}">${r.mean.toFixed(o.digits)}</text></g>`;
  });
  return s + '</svg>';
}

export interface LineSeries { name: string; y: number[]; lo?: number[]; hi?: number[] }
/**
 * 折线图。x 可以是数值（xs）或有序的类别（cats）。最多四条线，颜色按固定顺序。
 * 线尾直接标名字；悬停时竖线对到最近的横坐标，提示里列出所有线在该处的值。
 */
export function lineChart(o: {
  series: LineSeries[]; xs?: number[]; cats?: string[]; xLabel: string; yLabel: string; digits: number;
  xTickFmt?: (v: number) => string; xTicks?: number[]; yMin?: number; yMax?: number; width?: number; height?: number; ref?: { y: number; label: string };
}): string {
  if (o.series.length > 4) throw new Error('一张折线图最多四条线，多了分成几张');
  const W = o.width ?? 720, H = o.height ?? 270, left = 56, right = o.series.length > 1 ? 150 : 24, top = 28, bottom = 44;
  const n = o.cats ? o.cats.length : o.xs!.length;
  const xv = o.cats ? o.cats.map((_, i) => i) : o.xs!;
  const xlo = o.cats ? -0.4 : Math.min(...xv), xhi = o.cats ? n - 0.6 : Math.max(...xv);
  const all = o.series.flatMap((s) => [...s.y, ...(s.lo ?? []), ...(s.hi ?? [])]).filter(Number.isFinite);
  if (o.ref) all.push(o.ref.y);
  let ylo = o.yMin ?? Math.min(...all), yhi = o.yMax ?? Math.max(...all);
  const pad = (yhi - ylo) * 0.08 || Math.abs(yhi) * 0.05 || 1;
  if (o.yMin === undefined) ylo -= pad;
  if (o.yMax === undefined) yhi += pad;
  const yt = niceTicks(ylo, yhi, 5).filter((t) => t >= ylo - 1e-9 && t <= yhi + 1e-9);
  const ystep = yt.length > 1 ? yt[1] - yt[0] : 1;
  const X = (v: number) => left + ((v - xlo) / (xhi - xlo)) * (W - left - right);
  const Y = (v: number) => top + (1 - (v - ylo) / (yhi - ylo)) * (H - top - bottom);
  let s = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(o.yLabel)}">`;
  for (const t of yt) s += `<line class="grid" x1="${left}" x2="${W - right}" y1="${Y(t).toFixed(1)}" y2="${Y(t).toFixed(1)}"/><text class="ax" x="${left - 8}" y="${(Y(t) + 4).toFixed(1)}" text-anchor="end">${fmtTick(t, ystep)}</text>`;
  s += `<line class="axis" x1="${left}" x2="${W - right}" y1="${H - bottom}" y2="${H - bottom}"/>`;
  const xt = o.cats ? xv : (o.xTicks ?? niceTicks(xlo, xhi, 8).filter((t) => t >= xlo && t <= xhi));
  for (const t of xt) s += `<text class="ax" x="${X(t).toFixed(1)}" y="${H - bottom + 16}" text-anchor="middle">${esc(o.cats ? o.cats[t] : (o.xTickFmt ?? String)(t))}</text>`;
  s += `<text class="ax" x="${(left + W - right) / 2}" y="${H - 6}" text-anchor="middle">${esc(o.xLabel)}</text>`;
  s += `<text class="ax" x="${left - 40}" y="${top - 14}" text-anchor="start">${esc(o.yLabel)}</text>`;
  if (o.ref) s += `<line class="ref" x1="${left}" x2="${W - right}" y1="${Y(o.ref.y).toFixed(1)}" y2="${Y(o.ref.y).toFixed(1)}"/><text class="ax" x="${W - right + 6}" y="${(Y(o.ref.y) + 4).toFixed(1)}">${esc(o.ref.label)}</text>`;
  // 线尾标签的位置：按线尾的高低排开，相互至少隔 14 像素；被挪动的用细引线连回线尾
  const ends = o.series.map((sr, k) => ({ k, y: Y(sr.y[n - 1]), ly: 0 })).filter((e) => Number.isFinite(e.y)).sort((a, b) => a.y - b.y);
  ends.forEach((e, i) => { e.ly = i ? Math.max(e.y, ends[i - 1].ly + 14) : e.y; });
  const over = ends.length ? ends[ends.length - 1].ly - (H - bottom) : 0;
  if (over > 0) ends.forEach((e) => { e.ly -= over; });
  o.series.forEach((sr, k) => {
    const c = `s${k + 1}`;
    const pts = sr.y.map((v, i) => (Number.isFinite(v) ? `${X(xv[i]).toFixed(1)},${Y(v).toFixed(1)}` : null));
    // 缺值处断开
    let seg: string[] = [];
    const flush = () => { if (seg.length > 1) s += `<polyline class="${c} line" points="${seg.join(' ')}"/>`; seg = []; };
    pts.forEach((p) => { if (p) seg.push(p); else flush(); });
    flush();
    if (o.cats || n <= 12) {
      sr.y.forEach((v, i) => {
        if (!Number.isFinite(v)) return;
        if (sr.lo && Number.isFinite(sr.lo[i])) s += `<line class="${c} whisk" x1="${X(xv[i]).toFixed(1)}" x2="${X(xv[i]).toFixed(1)}" y1="${Y(sr.lo[i]).toFixed(1)}" y2="${Y(sr.hi![i]).toFixed(1)}"/>`;
        s += `<circle class="${c} dot" cx="${X(xv[i]).toFixed(1)}" cy="${Y(v).toFixed(1)}" r="4.5"/>`;
      });
    }
    // 只有一条线时不标名字：图的标题已经说了画的是什么
    const e = o.series.length > 1 ? ends.find((q) => q.k === k) : undefined;
    if (e) {
      const ex = X(xv[n - 1]);
      if (Math.abs(e.ly - e.y) > 2) s += `<line class="leader" x1="${(ex + 4).toFixed(1)}" y1="${e.y.toFixed(1)}" x2="${(ex + 10).toFixed(1)}" y2="${e.ly.toFixed(1)}"/>`;
      s += `<text class="lab" x="${(ex + 12).toFixed(1)}" y="${(e.ly + 4).toFixed(1)}">${esc(sr.name)}</text>`;
    }
  });
  // 悬停：每个横坐标一条透明的竖带
  const bandW = (W - left - right) / Math.max(1, o.cats ? n : n - 1);
  for (let i = 0; i < n; i++) {
    const title = o.cats ? o.cats[i] : (o.xTickFmt ?? String)(xv[i]);
    const rows = o.series.map((sr, k) => `${sr.name}\t${Number.isFinite(sr.y[i]) ? sr.y[i].toFixed(o.digits) + (sr.lo && Number.isFinite(sr.lo[i]) ? ` ± ${((sr.hi![i] - sr.lo[i]) / 2).toFixed(o.digits)}` : '') : '无'}\t${k + 1}`);
    const cx = X(xv[i]);
    s += `<g class="hit xband" tabindex="0" data-tip="${esc([title, ...rows].join('\n'))}"><rect x="${(cx - bandW / 2).toFixed(1)}" y="${top}" width="${bandW.toFixed(1)}" height="${H - top - bottom}" fill="transparent"/><line class="cross" x1="${cx.toFixed(1)}" x2="${cx.toFixed(1)}" y1="${top}" y2="${H - bottom}"/></g>`;
  }
  return s + '</svg>';
}

/** 图例：两条线以上才有。线形的图例用短线 */
export function legend(names: string[]): string {
  if (names.length < 2) return '';
  return `<div class="legend">${names.map((nm, k) => `<span><i class="key k${k + 1}"></i>${esc(nm)}</span>`).join('')}</div>`;
}
