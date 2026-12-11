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
