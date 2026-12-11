# 网关到前端的 WebSocket 协议

地址：`ws://<网关>:8080/ws?city=<city_id>`。文本帧是 JSON，二进制帧是位置数据。

## 连接后

依次收到：`hello`、全量 `dict`、一个全量位置帧、`stations`（如有）。之后每 `PUSH_MS`（默认 500 毫秒）收到一次增量位置帧。

## JSON 消息

| t | 内容 |
|---|---|
| `hello` | `{ city, pushMs }` |
| `dict` | `items: [[idx, entityId, sourceId, entityType], ...]`，新实体出现时下发，idx 是网关分配的整数编号 |
| `stations` | `items: [[stationId, total, available, queue, powerKw], ...]`，约每 2 秒一次 |
| `stats` | 每个数据源的包速率、丢包率、延迟等，每秒一次 |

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

其他接口：`GET /api/cities`、`/api/cities/<id>`、`/api/cities/<id>/stations`、`/api/cities/<id>/stores`、`/api/entity?city=<id>&idx=<n>`（单个实体完整状态）、`/api/stats`。
