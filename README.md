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
| gateway | 数据接入网关：收 UDP、解码、去重、推送 | UDP 9000，HTTP/WebSocket 8080 |
| sim | 模拟器：6000 辆电动车 + 6000 名骑手，每秒上报 | 发往 UDP 9000 |
| web | 前端开发服务器 | 5173 |

只想接真实数据、不要模拟器时，分别运行 `npm run gateway` 和 `npm run web`。

## 常用参数

模拟器（环境变量）：

```bash
EV_COUNT=10000 RIDER_COUNT=10000 npm run sim     # 调整规模
LOSS=0.05 REORDER=0.02 npm run sim               # 模拟 5% 丢包、2% 乱序
```

网关：`UDP_PORT`（默认 9000）、`HTTP_PORT`（默认 8080）、`PUSH_MS`（推送间隔，默认 500 毫秒）、`OFFLINE_MS`（多久没数据算离线，默认 30000 毫秒）。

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

模拟器默认使用按北京环路大致尺寸生成的方格示意路网，所以车辆会穿过底图上的建筑。运行下面的命令可以从 OpenStreetMap 下载北京真实主干路网，之后模拟器自动改用它：

```bash
npm run fetch:roads -- beijing
```

真实数据接入后，车辆位置来自外部系统，与路网无关。

## 切换或新增城市

1. 复制 `config/cities/beijing.json` 为 `config/cities/<新城市>.json`，修改 `city_id`、`name`、`center`、`bounds`。
2. 在 `config/cities/<新城市>/` 下放该城市的 `stations.json`、`stores.json`（可先用 `npm run gen:static -- <新城市>` 生成示例）。
3. 页面左上角的城市下拉框会自动出现新城市，或访问 `http://localhost:5173/?city=<新城市>`。

## 底图

默认使用 OpenFreeMap 的在线矢量底图（免费、无需密钥），在 `config/cities/<城市>.json` 的 `basemap.style` 中可换成任何 MapLibre 样式地址。底图加载失败时会自动切换为纯色背景，动态数据照常显示。

## 目录

```
proto/       Protobuf 数据格式
shared/      网关和模拟器共用代码（协议、坐标转换、路网）
gateway/     数据接入网关
simulator/   UDP 模拟器
web/         前端
config/      城市配置和静态数据
scripts/     数据生成、路网下载脚本
docs/        架构和协议说明
```
