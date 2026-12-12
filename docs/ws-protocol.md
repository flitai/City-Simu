# 网关到前端的 WebSocket 协议

地址：`ws://<网关>:8080/ws?city=<city_id>`。文本帧是 JSON，二进制帧是位置数据。

## 连接后

依次收到：`hello`、全量 `dict`、一个全量位置帧、`stations`（如有）、全量 `orders`（如有）、各业务线最近一次的 `kpi`（如有）。之后每 `PUSH_MS`（默认 500 毫秒）收到一次增量位置帧。

## JSON 消息

| t | 内容 |
|---|---|
| `hello` | `{ city, pushMs }` |
| `dict` | `items: [[idx, entityId, sourceId, entityType], ...]`，新实体出现时下发，idx 是网关分配的整数编号 |
| `stations` | `items: [[stationId, total, available, queue, powerKw], ...]`，约每 2 秒一次 |
| `stats` | 每个数据源的包速率、丢包率、延迟等，每秒一次。`cityOrders` 是各城市当前的未完成订单数，`expiredOrders` 是因为没有刷新而被网关按已结束处理的订单累计数 |
| `orders` | 未完成订单的增量，有变化时随位置帧的节奏下发，只有派单演示的数据源会产生。`full` 为真时先清空已有订单（新连接的第一条）；`upsert: [[oid, service, status, lon, lat, destLon, destLat, createdS, orderId], ...]` 是新订单和状态变了的订单；`remove: [oid, ...]` 是已结束的订单。`oid` 是网关分配的整数编号；`service` 1 网约车、2 外卖；`status` 1 等待指派、2 已指派（乘客还没上车或餐还没取走）；经纬度是 WGS84；`createdS` 是数据源业务时钟上的下单时刻（当日 0 点起的秒数） |
| `kpi` | 一个业务线的运营指标快照，约每秒一次，只有派单演示的数据源会产生。`{ service, policy, simTime, speed, ts, items }`：`service` 是 `ridehail` 或 `delivery`；`simTime` 是数据源的业务时钟（当日 0 点起的秒数），`speed` 是它相对真实时间的倍速；`items: [[key, value, label, unit, digits], ...]`，显示名、单位和小数位数由数据源给出，前端照此显示，新增指标不用改前端 |

## 二进制位置帧（小端序）

头部 20 字节：

| 偏移 | 类型 | 内容 |
|---|---|---|
| 0 | u8 | 消息类型，1 = 位置 |
| 4 | f64 | 服务器时间（毫秒） |
| 12 | u32 | 更新条数 N |
| 16 | u32 | 下线条数 M |

随后 N 条记录，每条 28 字节：

| 偏移 | 类型 | 内容 |
|---|---|---|
| 0 | u32 | idx |
| 4 | f64 | 经度（WGS84） |
| 12 | f64 | 纬度（WGS84） |
| 20 | u16 | 速度，0.1 米/秒 |
| 22 | u16 | 航向，0.1 度 |
| 24 | u8 | 实体类型 |
| 25 | u8 | 状态（同 telemetry.proto 的 EntityState） |
| 26 | u8 | 电量百分比（电动车） |
| 27 | u8 | 手上订单数（骑手） |

最后 M 个 u32，为下线实体的 idx。

实体状态除了原有的几种，派单演示还会用到 14（接驾）、15（载客）、16（调度空驶，车辆和骑手共用）。

其他接口：`GET /api/cities`、`/api/cities/<id>`、`/api/cities/<id>/stations`、`/api/cities/<id>/stores`（加 `?set=dispatch` 取派单演示用的门店，没有那份文件时返回普通门店）、`/api/cities/<id>/kpi`（各业务线最近一次的指标快照）、`/api/entity?city=<id>&idx=<n>`（单个实体完整状态）、`/api/stats`。
