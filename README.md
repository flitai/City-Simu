# City Simu 数字城市可视化底座

城市交通数字孪生的可视化底座：外部系统通过 **UDP + Protobuf** 实时上报电动车和配送骑手的位置与状态，网关统一处理后用 WebSocket 推给浏览器，前端用 **MapLibre GL + deck.gl** 显示。当前城市为北京，可通过配置切换。

## 快速开始（本地）

需要 Node.js 20 或更高版本（终端运行 `node -v` 查看）。

```bash
cd city-simu
npm install
npm run dev
```

浏览器打开 http://localhost:5173 。`npm run dev` 会同时启动三个进程：

| 进程 | 作用 | 端口 |
|---|---|---|
| gateway | 数据接入网关：收 UDP、解码、去重、推送；提供本地底图瓦片 | UDP 9000，HTTP/WebSocket 8080 |
| sim | 模拟器：6000 辆电动车 + 6000 名骑手，每秒上报 | 发往 UDP 9000 |
| web | 前端开发服务器 | 5173 |

只想接真实数据、不要模拟器时，分别运行 `npm run gateway` 和 `npm run web`。

## 常用参数

模拟器（环境变量）：

```bash
EV_COUNT=10000 RIDER_COUNT=10000 npm run sim     # 调整规模
LOSS=0.05 REORDER=0.02 npm run sim               # 模拟 5% 丢包、2% 乱序
```

网关：`UDP_PORT`（默认 9000）、`HTTP_PORT`（默认 8080）、`PUSH_MS`（推送间隔，默认 500 毫秒）、`OFFLINE_MS`（多久没数据算离线，默认 30000 毫秒）、`ORDER_TTL_MS`（未完成订单多久没刷新算已结束，默认 30000 毫秒）、`TILES_DIR`（本地底图目录，默认 `tiles/`）。

## 派单演示

```bash
npm run dev:dispatch                                  # 网关 + 派单模拟器 + 前端
RIDE_POLICY=R4-H1 DELIVERY_POLICY=D2 npm run sim:dispatch   # 换策略；写 none 关掉一条业务线
START_HOUR=17 SPEED=20 npm run sim:dispatch           # 从 17:00 开始，20 倍速
```

车辆和骑手由派单算法实验的仿真内核和策略驱动（见 `docs/dispatch/`），页面上多出派单指标面板、未完成订单图层和接驾、载客、调度空驶三种状态。启动后先用约 20 秒把开始时刻之前的时段算完。全部环境变量见 `simulator/src/dispatch.ts` 的文件头。

## 接入真实数据

外部系统按 [`proto/citysimu/v1/telemetry.proto`](proto/citysimu/v1/telemetry.proto) 编码，每个 UDP 包发送一个 `Envelope` 到网关的 9000 端口。要点：

- 每个包不超过约 1400 字节，一个包约可装 24 条位置记录。
- 每个数据源用固定的 `source_id`，`seq` 每发一个包加 1，网关据此统计丢包和乱序。
- 坐标用 WGS84，经纬度乘以 1e7 取整填入 `lon_e7` / `lat_e7`。
- `city_id` 填城市配置名（如 `beijing`）。
- 没有数据时也请每隔几秒发一次 `heartbeat`。

[`simulator/src/index.ts`](simulator/src/index.ts) 是完整的发送端参考实现。其他语言可以用官方 `protoc` 从同一个 .proto 生成代码。

## 静态数据（充电站、门店）

放在 `config/cities/<城市>/` 下，格式见 [`docs/static-data.md`](docs/static-data.md)。当前北京的 300 个充电站和 2500 个门店是**随机生成的示例数据**，用真实数据替换同名文件即可。

## 路网

模拟器优先使用 `config/cities/<城市>/roads.json` 里的真实主干路网；没有这个文件时，使用按北京环路大致尺寸生成的方格示意路网（车辆不沿真实道路走，会穿过建筑）。北京的 `roads.json` 已经生成。

生成 `roads.json` 有两种办法，改完后重新启动 `npm run dev` 生效：

```bash
npm run extract:roads -- beijing    # 从本地 tiles/*.pmtiles 提取，不需要联网（需要档案不低于 z12）
npm run fetch:roads -- beijing      # 从 OpenStreetMap 的 Overpass 服务下载
```

- `extract:roads` 从矢量瓦片里取出高速到三级道路，自己把路口接起来。瓦片里没有单行和限速信息，路段一律双向，限速按道路等级取默认值。
- `fetch:roads` 得到的是 OpenStreetMap 原始拓扑，带限速标签。公共 Overpass 服务可能限流或拒绝请求，可用环境变量 `OVERPASS_URL` 换一个服务地址。
- 删除 `roads.json` 即回到方格示意路网。

真实数据接入后，车辆位置来自外部系统，与路网无关。

## 切换或新增城市

1. 复制 `config/cities/beijing.json` 为 `config/cities/<新城市>.json`，修改 `city_id`、`name`、`center`、`bounds`。
2. 在 `config/cities/<新城市>/` 下放该城市的 `stations.json`、`stores.json`（可先用 `npm run gen:static -- <新城市>` 生成示例）。
3. 页面左上角的城市下拉框会自动出现新城市，或访问 `http://localhost:5173/?city=<新城市>`。

## 底图

底图有两种，在页面侧栏「底图」一组里切换：

| 选项 | 数据来源 | 说明 |
|---|---|---|
| 离线（默认） | `tiles/` 下的 Protomaps 矢量瓦片（`.pmtiles`） | 不依赖外网。样式在 [`web/src/basemap.ts`](web/src/basemap.ts) 里生成 |
| 在线 | `config/cities/<城市>.json` 的 `basemap.style` | 默认是 OpenFreeMap，可换成任何 MapLibre 样式地址 |

`tiles/` 下没有可用的 `.pmtiles` 时自动用在线底图；在线底图 8 秒内加载不出来时换回本地底图；两者都不可用时显示纯色背景，动态数据照常显示。

**本地瓦片目录**（不进版本库，可以是符号链接）：

```
tiles/
  planet.pmtiles           Protomaps 全球矢量底图，z0-15，含建筑高度
  global-z9.pmtiles        只到 z9 的小档案，放大后无新细节、无建筑
  dem/{z}/{x}/{y}.png      高程瓦片（terrarium 编码，z0-8），用于山体阴影
```

- 目录里有多个 `.pmtiles` 时，页面自动选覆盖城市中心、缩放级最高的一个。
- 瓦片由网关的 `/tiles/` 提供，浏览器用 HTTP Range 从单个大文件里按需读取。瓦片放在别处时，用环境变量 `TILES_DIR` 指定目录。
- 「3D 建筑」需要档案缩放级不低于 z11，放大到 z14 以上才显示；「山体阴影」需要 `tiles/dem/`。
- 瓦片的下载方法见 Airports 项目的 `TILES.md` 和 `OFFLINE.md`。

界面样式和底图渲染方式沿用 Airports 项目。拉丁字形内嵌在 [`web/src/vendor/glyphs.ts`](web/src/vendor/glyphs.ts)（Noto Sans Regular，SIL OFL 1.1），中文标注用系统字体渲染。底图数据 © OpenStreetMap 贡献者（ODbL），出处显示在侧栏。

## 目录

```
proto/       Protobuf 数据格式
shared/      网关和模拟器共用代码（协议、坐标转换、路网）
gateway/     数据接入网关
simulator/   UDP 模拟器
web/         前端
config/      城市配置和静态数据
tiles/       本地底图瓦片（不进版本库）
scripts/     数据生成、路网下载脚本
docs/        架构和协议说明
```
