import { freshnessStatus, SOIL_FRESHNESS_THRESHOLDS } from "@/components/ui/status-indicator";
import { soilQualityFromFlags } from "./soilFaults";
import { resolveTelemetryOrigin } from "@/lib/dataState";
import { waterQuality } from "@/lib/stationProfile";
import type { ObservationPoint, ObservatoryMetric, ObservatoryViewModel, TrendMetric } from "./types";
import {
  finiteNumber,
  soilMeasurementValue,
  waterMeasurementValue,
  type SoilMeasurementField,
  type WaterMeasurementField,
} from "./measurementQuality";
export interface LiveReading {
  station_id: "STATION_01" | "STATION_02";
  kind: "water" | "soil";
  observation_id: string;
  timestamp: string;
  measurements: Record<string, unknown>;
}

export function parseLiveReading(value: unknown): LiveReading | null {
  if (!value || typeof value !== "object") return null;
  const row = value as LiveReading;
  if ((row.station_id !== "STATION_01" || row.kind !== "water") && (row.station_id !== "STATION_02" || row.kind !== "soil")) return null;
  if (typeof row.observation_id !== "string" || typeof row.timestamp !== "string" || !Number.isFinite(Date.parse(row.timestamp))) return null;
  if (!row.measurements || typeof row.measurements !== "object" || Array.isArray(row.measurements)) return null;
  return row;
}

const WATER = { salinity: ["salinity", 2], waterLevel: ["water_level", 0], waterEc: ["water_ec_ms_cm", 3], waterTemp: ["water_temp_c", 1] } as const;
const SOIL = { moisture: ["soil_moisture_pct", 1], ec: ["soil_ec_ms_cm", 2], ph: ["soil_ph", 1], temperature: ["soil_temp_c", 1], humidity: ["air_humidity_pct", 1] } as const;


export function applyLiveReading(
  model: ObservatoryViewModel,
  row: LiveReading,
): ObservatoryViewModel {
  if (model.mode !== "real") return model;

  const target = model.stations.find(
    (station) => station.id === row.station_id,
  );

  // Reconnect snapshots and late packets must not roll an instrument backwards.
  if (
    !target ||
    (target.timestamp &&
      Date.parse(row.timestamp) < Date.parse(target.timestamp))
  ) {
    return model;
  }

  const freshness = freshnessStatus(
    row.timestamp,
    target.kind === "soil"
      ? { thresholds: SOIL_FRESHNESS_THRESHOLDS }
      : {},
  );

  const readMetric = (field: string): number | null => {
    if (row.kind === "water") {
      return waterMeasurementValue(
        row.measurements,
        field as WaterMeasurementField,
      );
    }

    return soilMeasurementValue(
      row.measurements,
      field as SoilMeasurementField,
    );
  };

  const updateMetric = (
    metric: ObservatoryMetric,
    domain?: string,
  ): ObservatoryMetric => {
    const mapping = row.kind === "water" ? WATER : SOIL;

    const spec = metric.labelKey
      ? (mapping[
          metric.labelKey as keyof typeof mapping
        ] as readonly [string, number] | undefined)
      : undefined;

    if (!spec) return metric;

    const field =
      domain === "air" && metric.labelKey === "temperature"
        ? "air_temp_c"
        : spec[0];

    const value = readMetric(field);

    // An invalid/missing new sample must not overwrite the last
    // meaningful value already displayed for this metric.
    if (value === null) return metric;

    return {
      ...metric,
      value: value.toFixed(spec[1]),
      provenance: {
        origin: resolveTelemetryOrigin(freshness, true),
        source:
          row.kind === "water"
            ? "environmental_readings"
            : "soil_readings",
        observedAt: row.timestamp,
      },
    };
  };

  const quality =
    row.kind === "water"
      ? waterQuality(
          row.measurements.fault_flags,
          row.measurements.ec_probe_status,
          row.measurements.ultrasonic_status,
        )
      : soilQualityFromFlags(row.measurements.fault_flags);

  const stations = model.stations.map((station) =>
    station.id !== row.station_id
      ? station
      : {
          ...station,
          timestamp: row.timestamp,
          freshness,
          quality,
          faultFlags: finiteNumber(row.measurements.fault_flags),

          probeStatus:
            row.kind === "water"
              ? {
                  ec:
                    (row.measurements.ec_probe_status as
                      | string
                      | null
                      | undefined) ?? null,
                  ultrasonic:
                    (row.measurements.ultrasonic_status as
                      | string
                      | null
                      | undefined) ?? null,
                }
              : station.probeStatus,

          primary: updateMetric(station.primary),

          environment: station.environment.map((group) => ({
            ...group,
            metrics: group.metrics.map((metric) =>
              updateMetric(metric, group.domain),
            ),
          })),
        },
  );

  const point: ObservationPoint = {
    timestamp: row.timestamp,
    stationId: row.station_id,

    label: new Intl.DateTimeFormat("vi-VN", {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "Asia/Ho_Chi_Minh",
    }).format(new Date(row.timestamp)),

    salinity: null,
    waterLevel: null,
    waterEc: null,
    waterTemp: null,
    soilMoisture: null,
    soilEc: null,
    soilPh: null,
    soilTemp: null,
    airTemp: null,
    airHumidity: null,
    weatherTemp: null,
    weatherHumidity: null,
    weatherWind: null,
    weatherPrecipitation: null,
  };

  const fields: Partial<Record<TrendMetric, string>> =
    row.kind === "water"
      ? {
          salinity: "salinity",
          waterLevel: "water_level",
          waterEc: "water_ec_ms_cm",
          waterTemp: "water_temp_c",
        }
      : {
          soilMoisture: "soil_moisture_pct",
          soilEc: "soil_ec_ms_cm",
          soilPh: "soil_ph",
          soilTemp: "soil_temp_c",
          airTemp: "air_temp_c",
          airHumidity: "air_humidity_pct",
        };

  // Charts receive null for invalid samples. They never inherit the
  // previous value, so a sensor outage remains visible as a gap.
  for (const [metric, field] of Object.entries(fields)) {
    point[metric as TrendMetric] = readMetric(field);
  }

  const since = Date.now() - 86400000;

  const points = [
    ...model.series["24h"].points.filter(
      (existing) =>
        (!existing.timestamp ||
          Date.parse(existing.timestamp) >= since) &&
        !(
          existing.timestamp === row.timestamp &&
          existing.stationId === row.station_id
        ),
    ),

    ...(Date.parse(row.timestamp) >= since ? [point] : []),
  ].sort(
    (a, b) =>
      Date.parse(a.timestamp ?? row.timestamp) -
      Date.parse(b.timestamp ?? row.timestamp),
  );

  const availableMetrics = [
    ...new Set([
      ...model.series["24h"].availableMetrics,
      ...(Object.keys(fields) as TrendMetric[]),
    ]),
  ].filter((key) => points.some((point) => point[key] !== null));

  const lastObservationAt =
    stations
      .map((station) => station.timestamp)
      .filter((timestamp): timestamp is string => !!timestamp)
      .sort()
      .at(-1) ?? null;

  return {
    ...model,

    stations,

    network: {
      ...model.network,
      lastObservationAt,
      live: stations.filter((station) =>
        ["live", "recent"].includes(station.freshness),
      ).length,
      offline: stations.filter((station) =>
        ["stale", "offline"].includes(station.freshness),
      ).length,
      noData: stations.filter((station) => !station.timestamp).length,
    },

    series: {
      ...model.series,
      "24h": {
        ...model.series["24h"],
        points,
        availableMetrics,
      },
    },
  };
}
