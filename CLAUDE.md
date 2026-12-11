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
npm run web          # 只启动前端开发服务器（5173）
npm run typecheck    # tsc --noEmit，覆盖 shared、gateway、simulator、web、scripts
npm run build        # vite build，产物在 web/dist

npm run extract:roads -- beijing   # 从本地 tiles/*.pmtiles 提取真实路网 -> config/cities/beijing/roads.json
npm run fetch:roads -- beijing     # 同上，改从 Overpass 下载
npm run gen:static -- beijing 300 2500   # 生成随机的示例充电站和门店
```

- **没有测试，也没有 lint。** 改完代码的检查手段是 `npm run typecheck` 加实际运行。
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
| 实体状态编号 | `telemetry.proto` 的 `EntityState` | `shared/proto.ts` 的 `EntityState`、`web/src/main.ts` 的 `STATES`（颜色和中文名） |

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
- 网关不提供前端页面。`web/dist` 需要另外的静态服务器，并把 `/api`、`/ws`、`/tiles` 转给网关。

**simulator/src/index.ts**（单文件）
- 实体沿 `RoadGraph`（`shared/roads.ts`）上 A* 算出的路径移动。电动车和骑手各有一个状态机（`stepEV`、`stepRider`）。
- 实体分 10 片轮流更新，每 100 毫秒处理一片，所以每个实体每秒上报一次。
- 位置按约 24 条一包发送，保证单包不超过 1400 字节。
- 以两个数据源的身份发送：`sim-ev-platform` 和 `sim-rider-platform`。

**web/**（Vite 的根目录是 `web/`，不是仓库根）
- `main.ts` 用了顶层 `await`：先等网关返回城市配置，再建地图。
- 动态点位全部由 deck.gl 画，`MapboxOverlay` 用 `interleaved: false`，是盖在地图上的独立画布。因此换底图样式不影响点位，3D 建筑也不会遮挡点位。
- 位置在两次推送之间做线性插值（`render` 里的 `fx/fy → tx/ty`），约每秒 30 帧。
- 侧栏的行只建一次，之后每秒只改数字（`updatePanel`），不要改回整体重建 `innerHTML`，否则勾选框会在点击过程中被换掉。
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

## 配置与数据

- 每个城市一份 `config/cities/<city_id>.json`，静态数据在 `config/cities/<city_id>/` 下，格式见 `docs/static-data.md`。新增城市不改代码。
- 北京的充电站和门店是 `gen:static` 随机生成的示例数据，不是真实数据。
- `docs/architecture.md` 是设计说明，`docs/ws-protocol.md` 是网关到前端的协议。

## 检查页面效果

没有界面测试。需要确认页面实际效果时用无头 Chrome 截图，注意两点：

- `--virtual-time-budget` 配合 `--screenshot` 截出来的图里没有底图瓦片，只有纯色背景加点位，会让人误以为底图坏了。要按真实时间等待：用 `--remote-debugging-port` 启动，经 DevTools 协议等十秒左右再 `Page.captureScreenshot`。
- 地图对象没有挂到 `window` 上。要操作地图，就点页面上的控件（`.maplibregl-ctrl-zoom-in`、侧栏里的勾选框和下拉框）。
