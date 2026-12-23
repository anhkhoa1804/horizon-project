import type { ObservationPoint, TrendMetric, TrendRange } from "./types";

export interface ChartDatum {
  label: string;
  value: number | null;
}

const WATER_STATION_METRICS: ReadonlySet<TrendMetric> = new Set([
  "salinity",
  "waterLevel",
  "waterEc",
  "waterTemp",
]);

const SOIL_STATION_METRICS: ReadonlySet<TrendMetric> = new Set([
  "soilMoisture",
  "soilEc",
  "soilPh",
  "soilTemp",
  "airTemp",
  "airHumidity",
]);

const WEATHER_METRICS: ReadonlySet<TrendMetric> = new Set([
  "weatherTemp",
  "weatherHumidity",
  "weatherWind",
  "weatherPrecipitation",
]);

/** Maximum silent gap between valid observations before breaking the line. */
export function defaultMaxGapMs(metric: TrendMetric, range: TrendRange): number | null {
  if (range !== "24h") return null;
  if (WATER_STATION_METRICS.has(metric)) return 30 * 60_000; // 30 min (10× the 3-min cadence)
  if (WEATHER_METRICS.has(metric)) return 2 * 60 * 60_000; // 2 hours
  if (SOIL_STATION_METRICS.has(metric)) return 12 * 60 * 60_000; // 12 hours (soil reports ~8h)
  return null;
}

function belongsToMetricSource(point: ObservationPoint, metric: TrendMetric): boolean {
  if (point[metric] !== null && point[metric] !== undefined) return true;
  if (WATER_STATION_METRICS.has(metric)) {
    return point.stationId === "STATION_01" || (
      !point.stationId && (
        point.waterLevel !== null ||
        point.waterEc !== null ||
        point.waterTemp !== null ||
        point.salinity !== null
      )
    );
  }
  if (SOIL_STATION_METRICS.has(metric)) {
    return point.stationId === "STATION_02" || (
      !point.stationId && (
        point.soilMoisture !== null ||
        point.soilEc !== null ||
        point.soilPh !== null ||
        point.soilTemp !== null ||
        point.airTemp !== null ||
        point.airHumidity !== null
      )
    );
  }
  return (
    point.weatherTemp !== null ||
    point.weatherHumidity !== null ||
    point.weatherWind !== null ||
    point.weatherPrecipitation !== null
  );
}

function resolveAdaptiveMaxGapMs(
  sourcePoints: readonly ObservationPoint[],
  metric: TrendMetric,
  range: TrendRange,
): number | null {
  const floor = defaultMaxGapMs(metric, range);
  if (floor === null) return null;

  const timestamps = sourcePoints
    .filter((p) => typeof p[metric] === "number" && Number.isFinite(p[metric]))
    .map((p) => (p.timestamp ? Date.parse(p.timestamp) : Number.NaN))
    .filter((t) => Number.isFinite(t));

  if (timestamps.length < 3) return floor;

  const deltas: number[] = [];
  for (let i = 1; i < timestamps.length; i += 1) {
    const delta = timestamps[i] - timestamps[i - 1];
    if (delta > 0) deltas.push(delta);
  }
  if (deltas.length === 0) return floor;

  deltas.sort((a, b) => a - b);
  const medianDelta = deltas[Math.floor(deltas.length / 2)];
  return Math.max(floor, medianDelta * 2.5);
}

/**
 * Prepare time-series rows for Recharts without turning missing measurements into
 * zero or drawing continuous lines across outages.
 *
 * - Genuine measured `0` values are preserved as `0`.
 * - Missing measurements (`null`, `undefined`, non-finite) for the metric's own
 *   source station are kept as `null` so `connectNulls={false}` leaves a gap.
 * - Unrelated station rows interleaved into the shared 24h array are ignored so
 *   they never create false breaks.
 * - Silent time intervals longer than `maxGapMs` receive an explicit `null`
 *   marker between the surrounding valid points.
 */
export function prepareChartData(
  points: readonly ObservationPoint[],
  metric: TrendMetric,
  options: { range: TrendRange; maxGapMs?: number | null } = { range: "24h" },
): { data: ChartDatum[]; numericValues: number[] } {
  // In daily buckets (7d/30d), every point represents one calendar day, so keep all rows.
  const sourcePoints =
    options.range === "24h"
      ? points.filter((p) => belongsToMetricSource(p, metric))
      : points;

  const maxGapMs =
    options.maxGapMs === undefined
      ? resolveAdaptiveMaxGapMs(sourcePoints, metric, options.range)
      : options.maxGapMs;

  const data: ChartDatum[] = [];
  const numericValues: number[] = [];
  let prevValidTimestamp: number | null = null;
  let prevWasNull = false;

  for (const point of sourcePoints) {
    const raw = point[metric];
    const value = typeof raw === "number" && Number.isFinite(raw) ? raw : null;
    const ts = point.timestamp ? Date.parse(point.timestamp) : Number.NaN;

    if (
      value !== null &&
      maxGapMs !== null &&
      Number.isFinite(ts) &&
      prevValidTimestamp !== null &&
      !prevWasNull &&
      ts - prevValidTimestamp > maxGapMs
    ) {
      data.push({ label: "", value: null });
    }

    data.push({ label: point.label, value });

    if (value !== null) {
      numericValues.push(value);
      if (Number.isFinite(ts)) prevValidTimestamp = ts;
      prevWasNull = false;
    } else {
      prevWasNull = true;
    }
  }

  return { data, numericValues };
}
