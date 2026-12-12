# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目是什么

城市交通数字孪生的可视化底座。外部系统用 UDP + Protobuf 上报电动车和配送骑手的位置，网关处理后用 WebSocket 推给浏览器，前端用 MapLibre GL + deck.gl 显示。当前城市是北京，按配置切换。

代码注释、界面文字、文档一律用中文。

## 命令

需要 Node.js 20 以上。TypeScript 由 `tsx` 直接运行，没有编译步骤。

```bash
npm run dev          # 同时启动 gateway、sim、web，浏览器打开 http://localhost:5173
npm run gateway      # 只启动网关（UDP 9000，HTTP/WebSocket 8080）
npm run sim          # 只启动模拟器
npm run dev:dispatch # 派单演示：gateway + 派单模拟器（simulator/src/dispatch.ts）+ web
npm run sim:dispatch # 只启动派单模拟器。RIDE_POLICY、DELIVERY_POLICY、START_HOUR、SPEED 等环境变量见文件头
npm run web          # 只启动前端开发服务器（5173）
npm run typecheck    # tsc --noEmit，覆盖 shared、gateway、simulator、web、scripts
npm run build        # vite build，产物在 web/dist

npm run extract:roads -- beijing   # 从本地 tiles/*.pmtiles 提取真实路网 -> config/cities/beijing/roads.json
npm run fetch:roads -- beijing     # 同上，改从 Overpass 下载
npm run gen:dispatch-stores        # 派单演示用的门店 -> config/cities/beijing/stores-dispatch.json（改了外卖需求参数后重跑）
npm run gen:static -- beijing 300 2500   # 生成随机的示例充电站和门店
```

- **原有链路（gateway、simulator、web）没有测试，也没有 lint。** 改完这部分代码的检查手段是 `npm run typecheck` 加实际运行。派单算法实验部分有单测（`npm test`），见下文"派单算法实验"。
- `tsx` 不监听文件变化：改了 `gateway/`、`simulator/`、`shared/` 要重启对应进程。`web/` 有热更新。
- 模拟器启动后先预热 900 秒模拟时间，在真实路网上约需 13 秒，日志出现 `[sim] 预热 ...` 之后才开始发包。
- 运行参数都是环境变量，列在 `gateway/src/index.ts` 和 `simulator/src/index.ts` 的文件头，README 里也有。
- `GET http://localhost:8080/api/stats` 返回每个数据源的包速率、丢包率、延迟和各城市在线实体数，用来确认数据链路是否正常。

## 数据流

```
simulator（或外部系统）──UDP，每个数据报一个 Envelope──▶ gateway ──WebSocket──▶ web
                                                        │
                                              HTTP：/api/*（配置、静态数据、统计）
                                                    /tiles/*（本地底图瓦片）
```

三段各有一份格式约定，改其中一段时要同时改对应的几处：

| 约定 | 定义处 | 同步修改处 |
|---|---|---|
| UDP 报文 | `proto/citysimu/v1/telemetry.proto` | `shared/proto.ts` 里手写的枚举常量和解码后的接口类型 |
| WebSocket 二进制位置帧（头 20 字节，每条 28 字节） | `gateway/src/index.ts` 的 `positionsFrame` | `web/src/main.ts` 的 `onFrame`、`docs/ws-protocol.md` |
| 实体状态编号 | `telemetry.proto` 的 `EntityState` | `shared/proto.ts` 的 `EntityState`、`web/src/main.ts` 的 `STATES`（颜色和中文名）、`simulator/src/dispatch.ts` 的 `RIDE_STATE` 和 `RIDER_STATE`（内核状态到它的映射） |
| 未完成订单、运营指标（JSON 消息 `orders`、`kpi`） | `gateway/src/index.ts` 的 `ordersMsg`、`kpiMsg` | `web/src/main.ts` 的 `onJson`、`onKpi`，`docs/ws-protocol.md` |

`.proto` 由 protobufjs 在运行时加载，没有代码生成；字段名解码后是 camelCase。新字段只追加，不改已有编号。

## 各部分要点

**shared/** 只在 Node 里运行（读文件系统），由 gateway、simulator、scripts 共用。前端不能引用它，前端需要的配置都通过 `/api` 取。

**gateway/src/index.ts**（单文件）
- 每个城市一个 `CityState`，在内存里保存每个实体的最新状态。实体的键是 `source_id:entity_id`。
- 网关给每个实体分配整数 `idx`，先用 JSON 的 `dict` 消息把 `idx → 实体编号` 告诉前端，之后的二进制帧只带 `idx`。
- 位置按每条记录的 `ts_ms` 去重：不比已有记录新的直接丢弃并计入 `staleRecords`。丢包和乱序按 `source_id + seq` 统计。
- 包头的 `coord_system` 是 GCJ-02 或 BD-09 时，网关转成 WGS84。网关之后的所有环节只有 WGS84。
- 每 `PUSH_MS` 推一次增量（变化的和下线的），新连接先收到全量。
- 充电站、门店 JSON 在每次 `/api` 请求时读盘，改文件后刷新浏览器即可，不用重启。
- `/tiles/` 只放行 `<名字>.pmtiles` 和 `dem/{z}/{x}/{y}.png` 两种路径，必须正确响应 HTTP Range（见下文底图）。
- 未完成订单（`orders` 报文）按 `source_id:order_id` 存，只有新订单和状态变化才推给前端；`ORDER_TTL_MS` 内没有刷新的按已结束处理。指标快照（`kpi` 报文）每个业务线只留最近一次。两者只有派单模拟器会发。
- 数据源重启后 `seq` 从头开始，网关会把新包全算成乱序，丢包率在序号追上旧值之前一直显示 0。看丢包率之前先重启网关。
- 网关不提供前端页面。`web/dist` 需要另外的静态服务器，并把 `/api`、`/ws`、`/tiles` 转给网关。

**simulator/src/index.ts**（单文件）
- 实体沿 `RoadGraph`（`shared/roads.ts`）上 A* 算出的路径移动。电动车和骑手各有一个状态机（`stepEV`、`stepRider`）。
- 实体分 10 片轮流更新，每 100 毫秒处理一片，所以每个实体每秒上报一次。
- 位置按约 24 条一包发送，保证单包不超过 1400 字节。
- 以两个数据源的身份发送：`sim-ev-platform` 和 `sim-rider-platform`。

**simulator/src/dispatch.ts**（派单演示入口，与上面的模拟器相互独立）
- 用 `experiments/lib/` 的 `setupRide`、`setupDelivery` 搭内核，两个内核各有一个事件队列，每 100 毫秒按"真实时间 × `SPEED`"一起推进，位置用 `tripPose` 按时间插值。
- 数据源是 `dispatch-ride` 和 `dispatch-delivery`。订单每秒发一次变化、每 10 秒整体重发一遍；已上车、已取餐、已放弃的发一条 `ORDER_CLOSED`。
- 指标的显示名、单位、小数位数在这里给出（`rideKpi`、`deliveryKpi`），前端照着显示，加指标不用改前端。

**web/**（Vite 的根目录是 `web/`，不是仓库根）
- `main.ts` 用了顶层 `await`：先等网关返回城市配置，再建地图。
- 动态点位全部由 deck.gl 画，`MapboxOverlay` 用 `interleaved: false`，是盖在地图上的独立画布。因此换底图样式不影响点位，3D 建筑也不会遮挡点位。
- 位置在两次推送之间做线性插值（`render` 里的 `fx/fy → tx/ty`），约每秒 30 帧。
- 侧栏的行只建一次，之后每秒只改数字（`updatePanel`），不要改回整体重建 `innerHTML`，否则勾选框会在点击过程中被换掉。
- 派单演示的界面元素（"派单指标"面板、"未完成订单"图例、接驾、载客、调度空驶三个状态的图例行）都是第一次收到对应数据时才建，建好后只改数字。只跑原来的模拟器时界面必须与原来一样。
- 以米为单位的圆点半径要同时给 `radiusMaxPixels`，否则放大到街道级会盖住地图。
- `vite.config.ts` 把 `maplibre-gl` 排除在依赖预打包之外，它靠 `import.meta.url` 加载自己的 Worker。

## 底图

实现在 `web/src/basemap.ts`，样式和做法移植自同级目录的 Airports 项目（`../Airports/index.html`），界面样式（`web/src/style.css`）也沿用它。

- 默认用本地 Protomaps 矢量瓦片。浏览器端的 `pmtiles` 库用 HTTP Range 从单个大文件里读瓦片，所以提供 `.pmtiles` 的服务器必须支持 Range。忽略 Range 的服务器会对每个瓦片返回整个文件。
- `tiles/` 不进版本库，里面的文件可以是指向仓库外的符号链接，完整的 `planet.pmtiles` 有一百多 GB。页面通过 `/api/tiles` 得到档案列表（网关读 PMTiles 文件头得到缩放范围和覆盖范围），自动选覆盖城市中心、缩放级最高的一个。
- 本地样式（Protomaps 图层结构）和在线样式（OpenFreeMap，OpenMapTiles 图层结构）的图层名、字段名都不同，不能互用。3D 建筑对两者各写了一套。
- `map.setStyle` 会清掉所有 source 和 layer。山体阴影和 3D 建筑在 `style.load` 事件里重新挂上。
- 拉丁字形内嵌在 `web/src/vendor/glyphs.ts`，通过自定义协议 `localglyphs://` 提供；中日韩文字由 MapLibre 的 `localIdeographFontFamily` 用系统字体渲染。只有 Noto Sans Regular 一种字重，标注层级靠字号和颜色区分。

## 路网

- 模拟器优先读 `config/cities/<城市>/roads.json`（格式见 `shared/roads.ts` 的 `RoadNetworkFile`：节点经纬度加双向路段和限速）；文件不存在时退回按配置生成的方格示意路网。北京的 `roads.json` 已入库。
- `scripts/extract-roads.ts` 从矢量瓦片重建路网拓扑：把每个瓦片的道路裁到瓦片边界内，再跨边界接上；丁字和十字路口按几何关系补节点；桥和隧道只在端点连接。瓦片里没有单行和限速信息。
- 2026-12-11 在本机网络上试过四个公共 Overpass 服务，全部不可用（默认的 overpass-api.de 明确拒绝了本网络的请求）。需要重新生成路网时先用 `extract:roads`。

## 派单算法实验

在同一份北京路网上做网约车（电动无人车的派单、调度、充电）和外卖（派单、并单）算法的可复现离线实验。这部分与上面的实时链路相互独立：**不改 `simulator/src/index.ts` 和 `shared/roads.ts` 的已有行为**，proto 只追加。

开工前先读两份文件：

- `docs/dispatch/00-conventions.md`：唯一的约定来源（单位、H3 分区、确定性、产物、指标定义）。改约定要在决策日志里记一条。
- `docs/dispatch/worklog.md`：按时间顺序的原始工作记录。**每完成一步就往末尾追加**（做了什么、命令、实测数字、疑点和判断），新会话先读它的末尾。里程碑级的结论另记在 `docs/dispatch/decision-log.md`。

```bash
npm test                                   # 单测（node:test，方格小城市，秒级）
npm run exp -- --scenario dev --policy R1 --seed 1    # 跑一次实验，产物在 experiments/results/<运行编号>/
npm run exp -- --scenario base --policy R0 --set ridehail.fleet=3000   # 用 --set 键=值 改写场景
npm run extract:landuse -- beijing         # 从本地瓦片提取用地和兴趣点 -> config/cities/beijing/landuse.json
npm run demand:validate -- beijing 5       # 生成 5 天需求并输出统计，与目标值对照
npx tsx experiments/bench-core.ts          # 内核在北京路网上的基准（寻路耗时等）
npx tsx experiments/table.ts base-R1-s1 base-R3-s1   # 把几次运行的指标并排打印
npm run exp -- --scenario base --policy R1 --progress  # 每个仿真小时报一次进度，用来分清慢和卡死
npx tsx experiments/ub.ts --scenario base --seed 1     # 事后流体上界（参考上界 UB），约 2.5 分钟
npx tsx experiments/train-value.ts --scenario base --days 10   # 价值表的时序差分训练，产物 <场景>-train-R6TD/value.json
npm run exp -- --scenario base --policy R6-TD --value experiments/results/base-train-R6TD/value.json
npx tsx experiments/analyze-dayplan.ts --scenario base # 全日规划的结构分析（电量敏感度与到站距离）
npm run exp -- --scenario base --policy D2 --seed 1     # 外卖实验：策略名以 D 开头时 run.ts 转给 run-delivery.ts，标称规模约 80 秒
npm run exp -- --scenario base --policy D2 --set delivery.riders=6000   # 外卖的场景参数在场景文件的 delivery 部分
npm run exp -- --scenario base --policy D5 --seed 1001 --popt guide=false   # 外卖策略的参数和机制开关用 --popt 键=值（消融用），可写多个
npm run exp:sweep -- d1 --jobs 6           # 批量跑一份清单（experiments/sweeps/d1.json），产物在 experiments/results/d1/；中断后重跑同一条命令接着跑
npm run exp:sweep -- h1 --dry              # 只列出要跑的运行和粗估耗时；--only 正则 按运行编号筛选
npx tsx experiments/report/solo-check.ts   # 单独重跑（清单 h7solo）与批量清单里同一次运行的逐字节比较和耗时对照 -> h7solo/solo-check.json
npm run exp:report                         # 生成实验报告 experiments/results/report/index.html 和各表的 CSV；没有产物的小节自动略去
docs/dispatch/report-tex/build.sh          # 生成 LaTeX 报告 docs/dispatch/report-tex/report.pdf：填模板、出表、画图、XeLaTeX 编译两遍，最后一行报出错误和"待补"的个数
```

| 目录 | 内容 |
|---|---|
| `sim-core/` | 确定性仿真内核：随机数、事件队列、寻路、H3 分区、运动、网约车内核（`ridehail.ts`）、外卖内核（`delivery.ts`） |
| `demand/` | 需求生成模型（子课题）和检验脚本；参数在 `config/cities/<city>/demand.json` |
| `policies/` | 策略（`ridehail/`、`delivery/`）和求解器（`solvers/`：稀疏匹配、HiGHS 线性规划封装） |
| `experiments/` | 场景文件（`scenarios/*.json`，可用 `extends` 继承）、运行脚本、批量清单（`sweeps/*.json`）、报告生成（`report.ts`、`report/`）、结果（`results/`）和历史样本缓存（`cache/`），后两者不进版本库 |
| `tests/` | 单测。方格小城市只用于单测，演示和报告一律用北京路网 |

必须遵守的几条：

- `sim-core/`、`demand/`、`policies/` 里不调用 `Date.now()`、`Math.random()`、`performance.now()`。随机数从 `sim-core/rng.ts` 按用途派生子流；计时只在 `experiments/` 里做。同场景、同策略、同种子的 `metrics.json` 和 `timeseries.csv` 必须逐字节相同。
- 只有 `sim-core/zones.ts` 可以调用 `h3-js`（它的参数是纬度在前）。上层分区用 `cellToParent` 从分辨率 8 的单元推出，不能按节点坐标各自取，否则三层不嵌套。
- `Search`（`sim-core/routing.ts`）的查询结果会被下一次 `route` 或 `reach` 覆盖，要先取完结果再发下一次搜索或下达动作。
- 内核不替策略检查电量是否够用，只在行程结束电量为负时记一次"抛锚"。策略必须自己做可行性判断，`strandings` 和 `rejected_actions` 两个指标应为 0。
- 报告和文档里的数字从 `experiments/results/` 的产物文件读取，不凭记忆写。
- 匹配的边权进求解器之前会乘 1e6 取整（`policies/solvers/assignment.ts`）。不要改回浮点比较加容差的写法，那会在大常数边权下死循环。
- 改了内核或策略的公共部分之后，用标称场景重跑一个策略，与改动前的 `metrics.json` 做 `cmp`，确认不该变的没有变。
- 线性规划（R5、R6、上界）只用 HiGHS 的内点法，大模型不做交叉、相对间隙 1e-4（`loadLpSolver()` 的默认设置）。流体模型的服务变量必须按起讫对建：按起点建、按终点分布分摊的写法每列几十个非零元，HiGHS 构造起始基时会把 WebAssembly 的内存用尽并直接 `Aborted()`。求解器异常时先用 `loadLpSolver({ log: true })` 看它自己的日志。
- HiGHS 的加载是异步的。求解器由实验脚本 `await loadLpSolver()` 后通过 `RideEnv.lp` 交给策略，策略文件里不写异步代码。
- 策略用的历史样本和价值表只能来自训练种子（1001 起），评估种子从 1 起，两者不重叠。只有上界脚本可以读评估当天的订单。
- 外卖内核里骑手的任务是一张"停靠计划"，策略用 `setPlan` 整体替换。新计划的第一站与正在执行的一站相同时内核不打断骑手；交接和交付过程中第一站不能变。策略只能用出餐估计 `readyEst`，实际出餐时刻 `ready` 只有内核用。
- 外卖策略找候选骑手时，手上有单的和空闲的要分开取（`RiderIndex.near`）。只按距离取最近的若干个，热门门店周围会全是排满的骑手，空闲骑手永远轮不到。
- D3、D4、D5 是同一个骨架（`policies/delivery/d3-bundle.ts` 的 `dAdvanced`）加不同的默认开关。默认参数是在训练种子 1001 到 1003 上选的，不要在评估种子上调。单测里用到的参数要明写，不依赖默认值。
- 外卖策略每批的处理能力有上限（`batch_max` 每批最多 600 单、`match_rounds` 三轮匹配、每单的候选骑手数），是按 30 秒的批量间隔定的。把间隔拉到 120 秒，午高峰会同时出现几千名空闲骑手和上万张未派订单（`d5` 清单，诊断在 `experiments/results/d5/diagnose.json`）。要比较长间隔，这几个上限要一起放大。
- 外卖里两单以上的束找不到能接的骑手时必须当场拆开按单派，否则高负载下骑手的空位一次只腾出一个，整束永远派不出去。
- 批量跑实验的任务清单一行一个命令，行尾不能有空格（`xargs -L 1` 会把以空格结尾的行和下一行并起来）；跑完先核对产物个数和时间，再读数字。
- 批量脚本给每次运行记一个"代码摘要值"（`sim-core`、`policies`、`demand`、`shared`、`experiments/lib`、场景文件、运行脚本、`config/cities` 的全部文件）。这些地方改了一个字节，重跑清单时已有的产物都会被当成过期而重跑，报告也会提示各清单的摘要值不一致。**一轮批量实验没跑完之前不要动这些目录**；报告用的代码放在 `experiments/report/`，不在摘要范围内。
- 同一份清单不要同时起几个筛选条件有重叠的 `--only` 实例：待跑列表是启动时定的，中途不会重新检查产物，会重复跑同一次运行并写同一个目录。筛选条件不重叠的几个实例可以并行，但它们会互相覆盖 `manifest.json`，全部结束后要不带筛选再跑一遍清单（应全部跳过）把它补全，否则报告会把已完成的运行当成没有产物。
- 表里的运行耗时要分清是单独运行还是批量并行：10 个进程并行时是单独运行的 1.6 到 1.9 倍。要引用耗时就单独跑（清单 `h7`、`h7solo`）。
- 每次运行是独立的一天，初始平均电量约 68%。规则类策略（阈值充电）一天不到每车一次充电，靠初始电量就能跑完，所以它们的利润对桩数几乎不敏感。这是单日运行的假象，评价充电设施要看日终排队的车辆数（`queue_24h`）或者跑连续多天，不要只看利润。
- 历史样本缓存（`experiments/cache/`）按需求参数建键。改了需求参数的场景第一次跑 R5、R6 时要现算约 10 分钟；几个进程同时算同一个键会互相覆盖，要先单独跑一次把缓存建好。
- 报告正文里的数字写成占位符（`experiments/report/notes.ts`，写法见文件头），生成时从产物取。不要在正文里手写数字。
- LaTeX 报告只改模板（`docs/dispatch/report-tex/report.tpl.tex`、`sections/*.tpl.tex`）和没有占位符的方法章节（`sections/02` 到 `05-*.tex`）。`report.tex`、`sections/07` 到 `10-*.tex`、`gen/` 是生成的，每次生成都会覆盖。写法和踩过的坑在 `.claude/skills/dispatch-report/SKILL.md`。
- 要进报告的诊断数字先写成脚本和产物文件再引用（例如 `experiments/report/td-diagnose.ts`），不引用临时算出来的数。
- 做回归对照时，拿"最后一次改公共代码之后"跑出来的产物作基准。开发场景（dev）的旧产物可能是需求模型或默认参数改动之前的。
- 时序差分学到的价值（R6-TD）是每辆车的平均价值，不能直接当线性规划的终端价值用（会过度调度、过度充电）。要用价值表做规划终端时用对偶变量（R6-LP）。
- 外卖的准时率有与策略无关的上限（`on_time_rate_ideal`，标称场景约 0.937），因为实际出餐会比估计晚。比较策略时对着它看。

里程碑状态（获批的计划全文在 `docs/dispatch/plan.md`）：

| 里程碑 | 状态 |
|---|---|
| M0 约定与技术路线 | 完成 |
| M1 内核基座 | 完成，北京基准数字见工作日志 |
| M2 需求模型 | 第一版完成：设计报告 `10-demand-design.md`，18 项目标全部在容差内。两个生成器都有单测；没有周末和事件场景，没有轨迹落盘与回放 |
| M3 网约车最简闭环（R0、R1） | 完成。标称规模 6000 辆车跑 24 小时，单独运行约 44 秒 |
| M4 充电与电量（R2、PK、R3、R4） | 完成，10 个种子的结果在清单 `h1`。排队感知选站和电量感知规则一只在充电紧张时有用；规则二基本没有作用 |
| M5 前瞻（流体线性规划、滚动规划 R5、价值函数 R6、上界） | 完成。设计报告 `20-ridehail-design.md`（v1.0）。10 个种子：标称场景 R5 利润占参考上界 0.941（R3 是 0.872），R6-LP 0.937，略差于 R5；充电偏紧场景 R5 0.903、R6-LP 0.920。**R6-TD 是负面结果**（0.835，低于 R3），原因见决策日志的修正表，不作为推荐方案。R5 用默认参数单独运行一天要 542 秒，没有达到 5 分钟的目标；提速变体（`mix_mass=0.9`、`lp_horizon=5400`）214 秒，利润少 0.79 ± 0.75 万元 |
| M6 外卖最简闭环（内核、D0、D1、D2） | 完成，10 个种子的结果在清单 `d1`。标称 8000 骑手 |
| M7 外卖前瞻（D3 并单、D4 延迟承诺、D5 分区稀缺度与空闲引导） | 完成。设计报告 `30-delivery-design.md`（v1.0）。10 个种子：标称准时率 D2 0.844 → D5 0.879（上限 0.938）；消融里起作用的是邻店候选、承诺缓冲、骑手时间计价、空闲引导，成束、延迟承诺和分区定价没有可见贡献，详见决策日志 |
| M8 地图演示 | 完成。`npm run dev:dispatch`；proto 追加三个状态和 `orders`、`kpi` 两种报文；原有链路的界面和行为不变（已用原模拟器对着新网关核对） |
| M9 全量实验与 HTML 报告 | 完成。18 份清单、991 次运行，没有失败，全部出自同一份代码（摘要值 `3b3084f63d289d49`）。各组实验的结论见决策日志的 M9 记录。没有做的：预测误差、匹配半径、外卖消融在高负载下的重复 |
| M10 LaTeX 报告 | 完成。`docs/dispatch/report-tex/report.pdf`，68 页，编译无错误、无溢出、无待补。参考文献还缺出版信息的条目在 `refs-todo.txt` |

## 配置与数据

- 每个城市一份 `config/cities/<city_id>.json`，静态数据在 `config/cities/<city_id>/` 下，格式见 `docs/static-data.md`。新增城市不改代码。
- 北京的充电站和门店是 `gen:static` 随机生成的示例数据，不是真实数据。
- 美团 INFORMS TSL 的公开运单数据在仓库之外的 `~/CC-data/meituan-informs-tsl/`（许可 CC BY-NC 4.0，另规定不得对外分发）。本仓库是公开的：数据文件、样本行和逐行的派生表都不能进仓库，只放读它的脚本和汇总统计；用它得出的结果写进报告时要加致谢"本研究由美团提供数据支持"。字段和勘误见 `docs/dispatch/11-calibration-sources.md` 第 13 条。
- `docs/architecture.md` 是设计说明，`docs/ws-protocol.md` 是网关到前端的协议。

## 检查页面效果

没有界面测试。需要确认页面实际效果时用无头 Chrome 截图，注意两点：

- `--virtual-time-budget` 配合 `--screenshot` 截出来的图里没有底图瓦片，只有纯色背景加点位，会让人误以为底图坏了。要按真实时间等待：用 `--remote-debugging-port` 启动，经 DevTools 协议等十秒左右再 `Page.captureScreenshot`。
- 同一个项目目录里 Vite 不让起第二个开发服务器（`vite:command-lock`）。5173、8080、9000 已被占用时不要去停别人的进程：网关和模拟器用 `UDP_PORT`、`HTTP_PORT` 换端口，前端用 `npx vite build web --outDir <临时目录>` 构建后另起一个静态服务器，把 `/api`、`/tiles`、`/ws` 转给测试网关。
- `vite build` 的产物里没有 `maplibre-gl-worker.mjs`（它靠 `import.meta.url` 加载，构建不会带上），直接用 `web/dist` 时底图出不来。临时查看时从 `node_modules/maplibre-gl/dist/` 把它拷到产物的 `assets/` 下。这个问题在加派单演示之前就有，还没有修。
- 地图对象没有挂到 `window` 上。要操作地图，就点页面上的控件（`.maplibregl-ctrl-zoom-in`、侧栏里的勾选框和下拉框）。
