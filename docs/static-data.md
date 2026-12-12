# 静态数据配置格式

每个城市的静态数据放在 `config/cities/<city_id>/` 下，由城市配置文件的 `static` 字段引用。坐标统一为 WGS84。

## 充电站 `stations.json`

```json
{
  "version": 1,
  "city_id": "beijing",
  "stations": [
    {
      "id": "ST0001",              // 必填，与实时数据 StationStatus.station_id 对应
      "name": "某某充电站",          // 必填
      "lon": 116.483063,           // 必填
      "lat": 39.904013,            // 必填
      "ports": 8,                  // 必填，充电桩数量
      "max_power_kw": 120,         // 必填，单桩最大功率
      "operator": "某运营商"         // 可选
    }
  ]
}
```

## 门店 `stores.json`

```json
{
  "version": 1,
  "city_id": "beijing",
  "stores": [
    {
      "id": "SO00001",             // 必填
      "name": "某某餐厅",            // 必填
      "lon": 116.40,               // 必填
      "lat": 39.91,                // 必填
      "category": "restaurant",    // 必填：restaurant / cafe / convenience / supermarket / pharmacy，可自行扩展
      "zone_id": "Z5-6"            // 可选，所属商圈或配送区域
    }
  ]
}
```

修改后刷新浏览器即可生效，不需要重启网关。

## 派单演示用的门店 `stores-dispatch.json`

可选。城市配置的 `static.stores_dispatch` 指向它，格式与 `stores.json` 相同，多两个字段：`group`（需求模型里的品类：meal、fast、drink、retail）和 `source`（`osm` 来自本地瓦片里的兴趣点，`synthetic` 是按用地补采样的，不是真实门店）。

由 `npm run gen:dispatch-stores -- [场景名]` 从外卖需求模型生成，与实验里骑手取餐的门店是同一批。瓦片里的兴趣点多数没有名字，名字用"类别 + 编号"代替。改了需求参数（`demand.json` 的 `delivery` 部分）或场景的门店种子之后要重新生成。前端在派单演示时通过 `/api/cities/<id>/stores?set=dispatch` 取它。
