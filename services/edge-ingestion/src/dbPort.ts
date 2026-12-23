import type {
  EnvironmentalEventRow,
  EnvironmentalReadingRow,
  IngestionAuditLogRow,
  OtaInfo,
  SoilMeasurements,
  SoilReadingRow,
  StationHealthRow,
} from "./types.js";

export interface SoilStateContext {
  previous: {
    timestamp: number;
    fault_flags: number;
    soil: SoilMeasurements;
  } | null;
  hasNewer: boolean;
}

export interface DbPort {
  /** Whether a device_id is a known, active row — used to check the attributed station is real even when a different device (a relaying gateway) authenticates the request. */
  isDeviceRegistered(deviceId: string): Promise<boolean>;
  insertEnvironmental(row: EnvironmentalReadingRow): Promise<"inserted" | "duplicate_ignored">;
  insertSoilReading(row: SoilReadingRow): Promise<"inserted" | "duplicate_ignored">;
  insertEvent(row: EnvironmentalEventRow): Promise<void>;
  /** Optional lookup for alert deduplication/cooldown when a fault persists. */
  getLatestEvent?(
    stationId: string,
    eventType: EnvironmentalEventRow["event_type"],
  ): Promise<{ timestamp: number; details?: Record<string, unknown> } | null>;
  /** Optional lookup of persisted soil reading state around `readingTimestamp` for transition detection. */
  getSoilStateContext?(stationId: string, readingTimestamp: number): Promise<SoilStateContext>;
  insertAuditLog(row: IngestionAuditLogRow): Promise<void>;
  insertHealth(row: StationHealthRow): Promise<void>;
  touchDeviceSeen(deviceId: string, firmwareVersion: string, seenAt: number): Promise<void>;
  getActiveOta(deviceId: string): Promise<OtaInfo>;
}
