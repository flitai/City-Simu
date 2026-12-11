// 坐标工具：GCJ-02 / BD-09 转 WGS84，以及城市局部平面坐标（米）。
const PI = Math.PI;
const A = 6378245.0;
const EE = 0.00669342162296594323;

function outOfChina(lon: number, lat: number): boolean {
  return lon < 72.004 || lon > 137.8347 || lat < 0.8293 || lat > 55.8271;
}
function tLat(x: number, y: number): number {
  let r = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  r += ((20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2) / 3;
  r += ((20 * Math.sin(y * PI) + 40 * Math.sin((y / 3) * PI)) * 2) / 3;
  r += ((160 * Math.sin((y / 12) * PI) + 320 * Math.sin((y * PI) / 30)) * 2) / 3;
  return r;
}
function tLon(x: number, y: number): number {
  let r = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  r += ((20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2) / 3;
  r += ((20 * Math.sin(x * PI) + 40 * Math.sin((x / 3) * PI)) * 2) / 3;
  r += ((150 * Math.sin((x / 12) * PI) + 300 * Math.sin((x / 30) * PI)) * 2) / 3;
  return r;
}
function wgsToGcj(lon: number, lat: number): [number, number] {
  if (outOfChina(lon, lat)) return [lon, lat];
  let dLat = tLat(lon - 105, lat - 35);
  let dLon = tLon(lon - 105, lat - 35);
  const radLat = (lat / 180) * PI;
  let magic = Math.sin(radLat);
  magic = 1 - EE * magic * magic;
  const sq = Math.sqrt(magic);
  dLat = (dLat * 180) / (((A * (1 - EE)) / (magic * sq)) * PI);
  dLon = (dLon * 180) / ((A / sq) * Math.cos(radLat) * PI);
  return [lon + dLon, lat + dLat];
}
/** GCJ-02 转 WGS84（迭代法，误差约 1 厘米以内） */
export function gcj02ToWgs84(lon: number, lat: number): [number, number] {
  if (outOfChina(lon, lat)) return [lon, lat];
  let wLon = lon, wLat = lat;
  for (let i = 0; i < 5; i++) {
    const [gLon, gLat] = wgsToGcj(wLon, wLat);
    wLon -= gLon - lon;
    wLat -= gLat - lat;
  }
  return [wLon, wLat];
}
/** BD-09 转 WGS84 */
export function bd09ToWgs84(lon: number, lat: number): [number, number] {
  const xPi = (PI * 3000.0) / 180.0;
  const x = lon - 0.0065, y = lat - 0.006;
  const z = Math.sqrt(x * x + y * y) - 0.00002 * Math.sin(y * xPi);
  const th = Math.atan2(y, x) - 0.000003 * Math.cos(x * xPi);
  return gcj02ToWgs84(z * Math.cos(th), z * Math.sin(th));
}

/** 以城市中心为原点的局部平面投影（等距矩形，城市尺度误差可忽略） */
export class LocalProjection {
  readonly mPerDegLon: number;
  readonly mPerDegLat = 110540;
  constructor(readonly lon0: number, readonly lat0: number) {
    this.mPerDegLon = 111320 * Math.cos((lat0 * PI) / 180);
  }
  toXY(lon: number, lat: number): [number, number] {
    return [(lon - this.lon0) * this.mPerDegLon, (lat - this.lat0) * this.mPerDegLat];
  }
  toLonLat(x: number, y: number): [number, number] {
    return [this.lon0 + x / this.mPerDegLon, this.lat0 + y / this.mPerDegLat];
  }
}
