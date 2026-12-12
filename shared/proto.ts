import protobuf from 'protobufjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = protobuf.loadSync(path.join(here, '../proto/citysimu/v1/telemetry.proto'));

export const Envelope = root.lookupType('citysimu.v1.Envelope');
export const SCHEMA_VERSION = 1;

// 与 telemetry.proto 中的枚举保持一致
export const CoordSystem = { UNSPECIFIED: 0, WGS84: 1, GCJ02: 2, BD09: 3 } as const;
export const EntityType = { UNSPECIFIED: 0, ELECTRIC_VEHICLE: 1, DELIVERY_RIDER: 2 } as const;
export const EntityState = {
  UNSPECIFIED: 0, OFFLINE: 1, IDLE: 2,
  DRIVING: 10, SEEKING_CHARGER: 11, QUEUING: 12, CHARGING: 13,
  TO_PASSENGER: 14, WITH_PASSENGER: 15, REPOSITIONING: 16,
  TO_PICKUP: 20, AT_PICKUP: 21, DELIVERING: 22,
} as const;

export const OrderService = { UNSPECIFIED: 0, RIDE_HAILING: 1, FOOD_DELIVERY: 2 } as const;
export const OrderStatus = { UNSPECIFIED: 0, WAITING: 1, ASSIGNED: 2, CLOSED: 3 } as const;

/** 解码后的对象（camelCase 字段，int64 转为 number） */
export interface EnvelopeObj {
  schemaVersion: number; sourceId: string; seq: number; sentAtMs: number;
  cityId: string; coordSystem: number;
  payload?: 'positions' | 'stations' | 'heartbeat' | 'orders' | 'kpi';
  positions?: { items: PositionObj[] };
  stations?: { items: StationStatusObj[] };
  heartbeat?: { onlineEntities: number };
  orders?: { items: OrderObj[] };
  kpi?: KpiObj;
}
export interface OrderObj {
  orderId: string; service: number; status: number; tsMs: number;
  lonE7: number; latE7: number; destLonE7: number; destLatE7: number; createdS: number;
}
export interface KpiObj {
  service: string; tsMs: number; simTimeS: number; speed: number; policy: string;
  items: { key: string; value: number; label: string; unit: string; digits: number }[];
}
export interface PositionObj {
  entityId: string; entityType: number; tsMs: number; lonE7: number; latE7: number;
  speedDmps: number; headingDdeg: number; state: number;
  detail?: 'ev' | 'rider';
  ev?: { socPct: number; rangeKm: number; stationId: string };
  rider?: { activeOrders: number; zoneId: string; vehicleKind: number };
}
export interface StationStatusObj {
  stationId: string; tsMs: number; totalPorts: number; availablePorts: number;
  queueLength: number; powerKw: number;
}

export function encodeEnvelope(obj: Partial<EnvelopeObj>): Uint8Array {
  return Envelope.encode(Envelope.create(obj)).finish();
}
export function decodeEnvelope(buf: Uint8Array): EnvelopeObj {
  const msg = Envelope.decode(buf);
  return Envelope.toObject(msg, { longs: Number, enums: Number, defaults: true, oneofs: true }) as EnvelopeObj;
}
