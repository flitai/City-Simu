#!/usr/bin/env python3
"""LaTeX 报告用的插图。数据全部读自 npm run exp:report 写出的 CSV（experiments/results/report/csv/），
这里不做任何统计，只画图。缺哪个 CSV 就跳过哪张图。

用法：python3 experiments/report/figures.py [--csv 目录] [--out 目录]
默认从 experiments/results/report/csv 读，写到 docs/dispatch/report-tex/gen/fig-*.pdf。
"""
import argparse
import csv
import os
import sys

import matplotlib

matplotlib.use("Agg")
import matplotlib.font_manager as fm
import matplotlib.pyplot as plt

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
# 分类色按固定顺序取，不循环。与 HTML 报告用的是同一组
COLORS = ["#257de0", "#f47230", "#00b894", "#f2a600"]
MARKERS = ["o", "s", "^", "D"]
INK, INK2, GRID = "#191919", "#666666", "#e7e7e7"
WIDTH = 6.1  # A4、页边距 1.05 英寸时的版心宽度，英寸


def style():
    """中文无衬线字体和基本样式。Adobe Heiti 没有粗体和上标字形：不用 fontweight，单位里的上标写成 mathtext"""
    for f in ["/Users/zhiyu/Library/Fonts/AdobeHeitiStd.otf", "/System/Library/Fonts/PingFang.ttc", "/System/Library/Fonts/STHeiti Medium.ttc"]:
        if os.path.exists(f):
            fm.fontManager.addfont(f)
            name = fm.FontProperties(fname=f).get_name()
            break
    else:
        name = "sans-serif"
    matplotlib.rcParams.update({
        "font.family": "sans-serif", "font.sans-serif": [name], "axes.unicode_minus": False,
        "font.size": 9, "axes.titlesize": 9, "axes.labelsize": 9, "legend.fontsize": 8, "xtick.labelsize": 8, "ytick.labelsize": 8,
        "axes.spines.top": False, "axes.spines.right": False, "axes.edgecolor": "#c2c2c2", "axes.linewidth": 0.8,
        "xtick.color": INK2, "ytick.color": INK2, "axes.labelcolor": INK2, "text.color": INK,
        "xtick.direction": "out", "ytick.direction": "out", "xtick.major.size": 3, "ytick.major.size": 3,
        "grid.color": GRID, "grid.linewidth": 0.8, "lines.linewidth": 1.6, "lines.markersize": 5,
        "savefig.dpi": 300, "pdf.fonttype": 42, "figure.facecolor": "white", "legend.frameon": False,
    })


def read(csv_dir, name):
    f = os.path.join(csv_dir, name + ".csv")
    if not os.path.exists(f):
        return None
    with open(f, encoding="utf8") as fh:
        return list(csv.DictReader(fh))


def num(row, key):
    v = row.get(key, "")
    return float(v) if v not in ("", "NaN") else float("nan")


def short(label):
    """行标签里策略的短名：'R5 滚动线性规划' → 'R5'"""
    return label.split(" ")[0]


def dot_panel(ax, rows, key, scale, xlabel, title=None, ref=None, exclude=()):
    """横向的点加区间图：每行一个策略，点是均值，横线是 95% 置信区间"""
    rows = [r for r in rows if r.get(key + "_mean", "") not in ("", "NaN") and short(r["标签"]) not in exclude]
    ys = list(range(len(rows)))[::-1]
    for y, r in zip(ys, rows):
        m, h = num(r, key + "_mean") * scale, num(r, key + "_ci_half") * scale
        if h == h:
            ax.plot([m - h, m + h], [y, y], color=COLORS[0], lw=1.6, solid_capstyle="round")
        ax.plot([m], [y], "o", color=COLORS[0], ms=5.5, mec="white", mew=1.2, zorder=3)
    ax.set_yticks(ys)
    ax.set_yticklabels([short(r["标签"]) for r in rows], color=INK)
    ax.set_ylim(-0.6, len(rows) - 0.4)
    ax.grid(axis="x")
    ax.tick_params(axis="y", length=0)
    ax.spines["left"].set_visible(False)
    ax.set_xlabel(xlabel)
    if title:
        ax.set_title(title, loc="left", color=INK)
    if ref is not None:
        ax.axvline(ref[0], color=INK2, lw=1.2, ls=(0, (5, 3)))
        ax.annotate(f"{ref[1]} {ref[0]:.1f}", (ref[0], len(rows) - 0.5), xytext=(-4, 0), textcoords="offset points", ha="right", va="top", color=INK2, fontsize=8)


def level_panel(ax, rows, key, scale, xlabel, ylabel, legend=True):
    """敏感性：横轴是若干档，线是策略，竖线是 95% 置信区间。行标签形如 '3600 · R1 批量匹配'"""
    levels, pols = [], []
    for r in rows:
        lv, po = r["标签"].split(" · ")
        if lv not in levels:
            levels.append(lv)
        if short(po) not in pols:
            pols.append(short(po))
    for k, po in enumerate(pols[:4]):
        xs, ms, hs = [], [], []
        for i, lv in enumerate(levels):
            r = next((q for q in rows if q["标签"].split(" · ")[0] == lv and short(q["标签"].split(" · ")[1]) == po), None)
            if r is None or r.get(key + "_mean", "") in ("", "NaN"):
                continue
            xs.append(i); ms.append(num(r, key + "_mean") * scale); hs.append(num(r, key + "_ci_half") * scale)
        ax.errorbar(xs, ms, yerr=[h if h == h else 0 for h in hs], color=COLORS[k], marker=MARKERS[k], mec="white", mew=1, capsize=0, elinewidth=1.4, label=po)
    ax.set_xticks(range(len(levels)))
    ax.set_xticklabels(levels)
    ax.set_xlabel(xlabel)
    ax.set_ylabel(ylabel)
    ax.grid(axis="y")
    if legend:
        ax.legend(ncol=4, loc="lower center", bbox_to_anchor=(0.5, 1.0), handlelength=1.6, columnspacing=1.2)


def curve_panel(ax, rows, ylabel, title=None, legend=True):
    """日内曲线：第一列是钟点，其余每列一个策略"""
    names = [k for k in rows[0].keys() if k != "钟点"]
    xs = [int(r["钟点"]) for r in rows]
    for k, nm in enumerate(names[:4]):
        ax.plot(xs, [num(r, nm) for r in rows], color=COLORS[k], label=short(nm))
    ax.set_xticks(range(0, 24, 3))
    ax.set_xlim(0, 23)
    ax.set_ylim(bottom=0)
    ax.set_xlabel("钟点")
    ax.set_ylabel(ylabel)
    ax.grid(axis="y")
    if title:
        ax.set_title(title, loc="left", color=INK)
    if legend:
        ax.legend(ncol=4, loc="lower center", bbox_to_anchor=(0.5, 1.0) if not title else (0.5, 1.08), handlelength=1.6, columnspacing=1.2)


def save(fig, out_dir, name, made):
    fig.savefig(os.path.join(out_dir, name + ".pdf"), bbox_inches="tight", pad_inches=0.03)
    plt.close(fig)
    made.append(name)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--csv", default=os.path.join(ROOT, "experiments/results/report/csv"))
    ap.add_argument("--out", default=os.path.join(ROOT, "docs/dispatch/report-tex/gen"))
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    style()
    made, skipped = [], []
    R = lambda name: read(a.csv, name)

    # 图：网约车主对比，利润占参考上界的比例（两个场景）
    b, t = R("h1-base-summary"), R("h1-tight-summary")
    if b and t:
        fig, axs = plt.subplots(1, 2, figsize=(WIDTH, 2.9), sharey=True)
        dot_panel(axs[0], b, "ub_ratio", 100, "利润占参考上界的比例（%）", "标称场景", exclude=("UB",))
        dot_panel(axs[1], t, "ub_ratio", 100, "利润占参考上界的比例（%）", "充电偏紧场景", exclude=("UB",))
        fig.tight_layout(w_pad=1.5)
        save(fig, a.out, "fig-ride-ub", made)
    else:
        skipped.append("fig-ride-ub")

    # 图：网约车日内曲线（充电偏紧场景）：正在充电和在站外排队的车辆数
    c, q = R("h1-tight-curve-charging"), R("h1-tight-curve-queuing")
    if c and q:
        fig, axs = plt.subplots(1, 2, figsize=(WIDTH, 2.5))
        curve_panel(axs[0], c, "正在充电的车辆数")
        curve_panel(axs[1], q, "在站外排队的车辆数")
        fig.tight_layout(w_pad=1.5)
        save(fig, a.out, "fig-ride-tight-curves", made)
    else:
        skipped.append("fig-ride-tight-curves")

    # 图：车队规模
    h2 = R("h2-levels")
    if h2:
        fig, axs = plt.subplots(1, 2, figsize=(WIDTH, 2.6))
        level_panel(axs[0], h2, "service_rate", 100, "车队规模（辆）", "完成率（%）")
        level_panel(axs[1], h2, "profit_adj_wan", 1, "车队规模（辆）", "电量折算后的利润（万元）")
        fig.tight_layout(w_pad=1.5)
        save(fig, a.out, "fig-ride-fleet", made)
    else:
        skipped.append("fig-ride-fleet")

    # 图：每车桩数
    h3 = R("h3-ports")
    if h3:
        fig, axs = plt.subplots(1, 2, figsize=(WIDTH, 2.6))
        level_panel(axs[0], h3, "profit_adj_wan", 1, "每车桩数", "电量折算后的利润（万元）")
        level_panel(axs[1], h3, "queue_wait_mean_s", 1, "每车桩数", "充电排队均值（秒）")
        fig.tight_layout(w_pad=1.5)
        save(fig, a.out, "fig-ride-ports", made)
    else:
        skipped.append("fig-ride-ports")

    # 图：外卖主对比，准时率（标称和高负载）
    d, dl = R("d1-summary"), R("d1-load-summary")
    if d and dl:
        fig, axs = plt.subplots(1, 2, figsize=(WIDTH, 2.3), gridspec_kw={"width_ratios": [1, 1]})
        ideal = num(d[2], "on_time_rate_ideal_mean") * 100
        dot_panel(axs[0], d, "on_time_rate", 100, "准时率（%）", "标称（8000 骑手）", ref=(ideal, "上限"))
        dot_panel(axs[1], dl, "on_time_rate", 100, "准时率（%）", "高负载（6000 骑手）", ref=(num(dl[0], "on_time_rate_ideal_mean") * 100, "上限"))
        fig.tight_layout(w_pad=1.5)
        save(fig, a.out, "fig-deliv-ontime", made)
    else:
        skipped.append("fig-deliv-ontime")

    # 图：外卖日内曲线：各钟点下单的订单的超时比例、空闲骑手数
    la, idle = R("d1-curve-late"), R("d1-curve-idle")
    if la and idle:
        fig, axs = plt.subplots(1, 2, figsize=(WIDTH, 2.5))
        curve_panel(axs[0], la, "超时比例（%）")
        curve_panel(axs[1], idle, "空闲骑手数")
        fig.tight_layout(w_pad=1.5)
        save(fig, a.out, "fig-deliv-curves", made)
    else:
        skipped.append("fig-deliv-curves")

    # 图：外卖负载
    d2 = R("d2-levels")
    if d2:
        fig, axs = plt.subplots(1, 2, figsize=(WIDTH, 2.6))
        level_panel(axs[0], d2, "on_time_rate", 100, "骑手数", "准时率（%）")
        level_panel(axs[1], d2, "km_per_order", 1, "骑手数", "单均里程（公里）")
        fig.tight_layout(w_pad=1.5)
        save(fig, a.out, "fig-deliv-load", made)
    else:
        skipped.append("fig-deliv-load")

    # 图：价值表训练过程（直接读训练脚本的 curve.csv）
    tr = os.path.join(ROOT, "experiments/results/base-train-R6TD/curve.csv")
    if os.path.exists(tr):
        with open(tr, encoding="utf8") as fh:
            rows = list(csv.DictReader(fh))
        days = [int(r["day"]) for r in rows]
        fig, axs = plt.subplots(1, 2, figsize=(WIDTH, 2.2))
        axs[0].plot(days, [float(r["td_abs_err_mean"]) for r in rows], color=COLORS[0], marker="o", mec="white", mew=1)
        axs[0].set_ylabel("时序差分误差绝对值的均值（元）")
        axs[1].plot(days[1:], [float(r["table_abs_change_mean"]) for r in rows[1:]], color=COLORS[0], marker="o", mec="white", mew=1)
        axs[1].set_ylabel("价值表相对前一天的平均变化（元）")
        for ax in axs:
            ax.set_xlabel("训练日")
            ax.set_xticks(days)
            ax.set_ylim(bottom=0)
            ax.grid(axis="y")
        fig.tight_layout(w_pad=1.5)
        save(fig, a.out, "fig-td-training", made)
    else:
        skipped.append("fig-td-training")

    print(f"[figures] 写出 {len(made)} 张：{'、'.join(made)}")
    if skipped:
        print(f"[figures] 缺数据未画 {len(skipped)} 张：{'、'.join(skipped)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
