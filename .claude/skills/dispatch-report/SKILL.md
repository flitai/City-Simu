---
name: dispatch-report
description: 撰写、修订或重新生成本项目的派单算法实验报告（HTML 实验报告和 LaTeX 技术报告）时使用。记录报告文件的位置、数字从哪里来、正典实验集、生成命令和已知的坑。通用的报告方法见用户级 skill research-report-workflow 和 chinese-latex-report，这里只放本项目的事实。
---

# 派单算法实验报告（项目事实）

## 两份报告和它们的文件

| 报告 | 源 | 产物 | 生成 |
|---|---|---|---|
| HTML 实验报告 | 小节配置和正文 `experiments/report/notes.ts`；生成脚本 `experiments/report.ts` | `experiments/results/report/index.html` 和 `csv/`（不进版本库） | `npm run exp:report` |
| LaTeX 技术报告 | 主模板 `docs/dispatch/report-tex/report.tpl.tex`；方法章节 `sections/02` 到 `05-*.tex`（没有占位符，直接改）；结果章节 `sections/07` 到 `10-*.tpl.tex`（有占位符）；参考文献 `refs.tex`；版式沿用 `电动无人出租车派单调度充电联合优化综述/*.tex` | `docs/dispatch/report-tex/report.pdf` | `docs/dispatch/report-tex/build.sh` |

`build.sh` 依次做三件事，少一件就是旧稿：`npm run exp:report -- --tex docs/dispatch/report-tex`（生成 `gen/tab-*.tex`、`gen/facts.tex`，并把每个 `*.tpl.tex` 填成同名的 `.tex`）；`python3 experiments/report/figures.py`（画 `gen/fig-*.pdf`）；`xelatex` 两遍。最后一行报出错误、Overfull、字体警告、未定义的引用、"待补"五个数，定稿时都要是 0。

- **只改 `*.tpl.tex`，不改生成出来的 `report.tex` 和 `sections/07` 到 `10-*.tex`**（每次生成都会覆盖）。
- 表用 `\gentab{小节-表}{表题}{标签}`，图用 `\genfig{文件名}{图题}{标签}`；对应的产物还没有时正文里出一行红字，不会编译失败。
- 模板的注释里不要出现成对的双尖括号，会被当成占位符。

## 数字从哪里来

- 唯一的数字源是各次运行的 `metrics.json`、`timeseries.csv`、`timing.json`（`experiments/results/<清单名>/<运行编号>/`）。`experiments/report/report-data.ts` 读它们并算派生量，`stats.ts` 做统计。
- 正文不手写数字。HTML 正文（`notes.ts` 的 `NOTES`）用 `{清单:格子:指标|格式}`，LaTeX 模板用 `<<清单:格子:指标|格式>>`；配对差写 `格子甲 vs 格子乙`。格子是 `场景[+场景改写]/策略[@策略参数]`。取不到数据时 HTML 的生成会报错；LaTeX 模板里则留一个红色的"待补"并在生成结束时报出个数。格式后缀：`pct1`（乘 100 后一位小数）、`+`（正数带正号）、`ci`（带区间半宽）、`half`（只要区间半宽）。
- 批量清单之外的产物用 `json:<相对 experiments/results 的路径>:<键.子键>|格式` 和 `csv:<路径>:<行号或 last>:<列名>|格式` 取，格式前缀 `wan` 表示除以一万。全日规划的结构分析在 `<场景>-dayplan-s1/summary.json`；价值表训练前后的水平在 `<场景>-train-R6TD/diagnose.json`（`npx tsx experiments/report/td-diagnose.ts` 生成）。
- 表由脚本生成（HTML 里直接出，LaTeX 里是 `gen/tab-<小节>-<表>.tex`）。图只读 CSV，不做统计。
- 需求检验表读 `experiments/results/demand-validate/beijing.json`（`npm run demand:validate -- beijing 5` 的产物）。
- 价值表训练曲线读 `experiments/results/<场景>-train-R6TD/curve.csv`。

## 正典实验集

报告只引用批量实验清单的产物（`experiments/sweeps/*.json` → `experiments/results/<清单名>/`），不引用 `experiments/results/` 顶层那些手工试跑的目录（`base-R5-s1` 之类；它们是开发过程的记录，工作日志里的单种子数字来自它们）。

- 主对比：`h1`（网约车，两个场景，种子 1 到 10）、`h1td`（R6-TD，种子 1 到 3）、`d1`（外卖，种子 1 到 10，含 6000 骑手）。
- 机制消融：`habl`（种子 1 到 3）、`dabl`（种子 1 到 5）。
- 敏感性：`h2` 到 `h8`、`d2` 到 `d7`（种子 1 到 5；`h7` 只有种子 1）。标称那一档在主对比的清单里，报告里用"h2+h1"这样的写法并起来。
- 同一轮批量实验的"代码摘要值"必须相同（各清单 `manifest.json` 的 `code_hash`）。报告的"运行清单"一节会列出并在不一致时提示。跑到一半不要改 `sim-core`、`policies`、`demand`、`shared`、`experiments/lib`、场景文件、`config/cities`。
- 训练种子（1001 起：历史样本 1001 到 1005，外卖参数选择 1001 到 1003，价值表训练 1101 到 1110）与评估种子（1 起）不重叠。

## 已知的滞后数字（以产物为准）

- 工作日志和决策日志里 M3 到 M7 的数字都是评估种子 1 的单次结果，与 10 个种子的均值不同（例如外卖 D2 准时率：种子 1 是 0.853，10 个种子的均值是 0.844）。报告一律用批量实验的统计值。
- 工作日志 M6 一条里"8000 人时基线策略准时率 0.80"说的是 D2 的试跑，不是 D0。D0 的准时率是 0.57。
- CLAUDE.md 里程碑表里的数字是写的时候的单种子值。
- 工作日志 07:11 一条和决策日志里 R6-TD 的"每千瓦时的价值差 0.96、2.34、最高 5.07 元"只算了价值表的全城层。整张表是 1.25、4.85、最高的时段 7.27 元（`diagnose.json`），见工作日志 08:08 一条。
- `00-conventions.md` 里的分区个数（2856、406、61）是按外包矩形估的，实际是 2709、471、81；"餐品等待"的定义以代码为准（出餐到骑手到店）。

## 用户已定的偏好

- 交付两种：Markdown 设计文档加单文件 HTML 实验报告在先，结果稳定后再出 LaTeX 报告，版式沿用综述。
- 全部中文。完整成段的书面语，不用箭头链和短语堆砌。
- 负面结果照实写并给出诊断（例如 R6-TD），不调参去凑结论。
- 演示和报告只用北京真实路网的全尺寸场景；方格小城市只用于单测。

## LaTeX 报告的章节和素材

| 节 | 文件 | 素材 |
|---|---|---|
| 摘要、1 引言 | `report.tpl.tex` | 综述的证据缺口、`plan.md` 的目标（G1 到 G6） |
| 2 实验平台 | `sections/02-platform.tex` | `00-conventions.md`、场景文件 |
| 3 需求模型 | `sections/03-demand.tex` | `10-demand-design.md`、`11-calibration-sources.md`、需求检验产物 |
| 4 网约车方案 | `sections/04-ridehail.tex` | `20-ridehail-design.md` 加决策日志的修正表 |
| 5 外卖方案 | `sections/05-delivery.tex` | `30-delivery-design.md` 加决策日志的修正表 |
| 6 实验设计 | `report.tpl.tex` | 清单文件、`stats.ts`、设计报告的验收项（A、B 编号） |
| 7 网约车结果 | `sections/07-ride-results.tpl.tex` | `h1` 到 `h8`、`habl` |
| 8 外卖结果 | `sections/08-delivery-results.tpl.tex` | `d1` 到 `d7`、`dabl` |
| 9 未达预期与修正 | `sections/09-negative.tpl.tex` | 决策日志的修正表、工作日志的"踩的坑"、`diagnose.json`、`summary.json` |
| 10 结论 | `sections/10-conclusion.tpl.tex` | 前文；逐条回答 G1 到 G6，分"充分验证、初步支持、未验证"三档 |
| 附录 | `report.tpl.tex` | 复现命令、表到产物的索引 |

文中把一级标题叫"节"、二级叫"小节"（article 文档类），不叫"章"。参考文献里书目信息仍不全的条目列在 `refs-todo.txt`。

## 排版上踩过的坑

- 中文正文里不能有 ASCII 直双引号（xeCJK 下两端都排成右引号），用“ ”。
- Adobe Heiti 没有粗体和上标字形：图里不用 `fontweight="bold"`，单位的上标写成 mathtext。
- 无头 Chrome 截 HTML 报告时跟随系统的深色模式，截出来是深色版，属正常。
- 综述的导言区用 `\defaultfontfeatures{Ligatures=TeX}`，等宽字体也会吃到，命令里的两个连字符被排成短横线。本报告改成只给正文字体（`[\rmfamily,\sffamily]`）。Menlo 是 AAT 字体，不接受 `Ligatures=TeXOff`。
- 生成的表列多时会被 `adjustbox` 整体缩小。主对比的汇总表在 `notes.ts` 里用 `tex: [...]` 只挑 8 列，长表头用列定义里的 `texLabel` 给短名。

- 模板里留给以后写的位置用 `%%名字%%` 标记。它在 LaTeX 里是注释，**会吃掉同一行后面的全部文字**，所以只能放在行尾。定稿前用 `grep -n '%%[A-Z0-9-]*%%' report.tpl.tex sections/*.tpl.tex` 确认一个不剩。
- 进报告的诊断数字各有一个只读产物的脚本：`experiments/report/td-diagnose.ts`（价值表）、`d5-diagnose.ts`（批量间隔 120 秒时午高峰的空闲骑手和未派订单）、`ub-check.ts`（验收项 A3）、`solo-check.ts`（单独重跑与批量清单里同一次运行的逐字节比较，以及单独运行和并行两种耗时）。重新生成报告前如果对应的清单重跑过，要先重跑这些脚本。
- 规模与耗时一节的四档都取单独运行的耗时：前三档在清单 `h7`，标称规模一档在清单 `h7solo`（并行数 1）。这两份清单要在其他清单都结束之后跑，跑的时候不要同时编译报告。其他各表里的耗时是并行负载下的，正文里凡引用耗时都要写明是哪一种。
- 实验清单表（`gen/tab-inventory.tex`）一份清单一行，说明文字取自清单文件的 `note`。清单多了或说明长了，表会超出页高（`Overfull \vbox`）；说明尽量控制在两行以内。
- `build.sh` 最后一行的五个数定稿时都必须是 0。“待补”一项数的是红色的占位提示，不含 `\gentab`、`\genfig` 两个宏定义里的同样文字。
