// 打开本地 PMTiles 档案：在 tiles/ 下找覆盖城市中心、缩放级最高的一个。
// 写法与 scripts/extract-roads.ts 相同，供新脚本复用。
import fs from 'node:fs';
import path from 'node:path';
import { PMTiles, type RangeResponse, type Source } from 'pmtiles';
import { CONFIG_DIR, type CityConfig } from '../../shared/config.ts';

class FileSource implements Source {
  constructor(readonly fd: number, private key: string) {}
  getKey() { return this.key; }
  async getBytes(offset: number, length: number): Promise<RangeResponse> {
    const buf = Buffer.alloc(length);
    const bytesRead = fs.readSync(this.fd, buf, 0, length, offset);
    return { data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + bytesRead) as ArrayBuffer };
  }
}

export async function openCityTiles(city: CityConfig): Promise<{ pm: PMTiles; name: string; maxZoom: number }> {
  const dir = path.resolve(process.env.TILES_DIR ?? path.join(CONFIG_DIR, '../tiles'));
  let names: string[] = [];
  try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.pmtiles')); } catch { /* 目录不存在 */ }
  const [cLon, cLat] = city.center;
  let best: { pm: PMTiles; name: string; maxZoom: number; fd: number } | null = null;
  for (const name of names) {
    let fd = -1;
    try {
      fd = fs.openSync(path.join(dir, name), 'r');
      const pm = new PMTiles(new FileSource(fd, name));
      const h = await pm.getHeader();
      const covers = cLon >= h.minLon && cLon <= h.maxLon && cLat >= h.minLat && cLat <= h.maxLat;
      if (covers && h.maxZoom > (best?.maxZoom ?? -1)) {
        if (best) fs.closeSync(best.fd);
        best = { pm, name, maxZoom: h.maxZoom, fd }; fd = -1;
      }
    } catch { /* 断开的符号链接或不是 PMTiles 文件：跳过 */ }
    if (fd >= 0) fs.closeSync(fd);
  }
  if (!best) throw new Error(`${dir} 下没有覆盖 ${city.name} 的 .pmtiles 文件`);
  return best;
}
