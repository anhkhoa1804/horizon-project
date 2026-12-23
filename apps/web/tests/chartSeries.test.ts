import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { prepareChartData } from "@/lib/monitoring/chartSeries";
import type { ObservationPoint } from "@/lib/monitoring/types";

const BASE = Date.parse("2026-12-23T00:00:00Z");
const MIN = 60_000;

function point(
  offsetMin: number,
  overrides: Partial<ObservationPoint> = {},
): ObservationPoint {
  const ts = new Date(BASE + offsetMin * MIN).toISOString();
  const label = `${String(Math.floor(offsetMin / 60)).padStart(2, "0")}:${String(offsetMin % 60).padStart(2, "0")}`;
  return {
    timestamp: ts,
    label,
    stationId: "STATION_01",
    waterEc: null,
    waterTemp: null,
    salinity: null,
    waterLevel: null,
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
    ...overrides,
  };
}

describe("prepareChartData preserves zero vs missing measurements", () => {
  it("preserves a genuine measured zero value", () => {
    const pts = [
      point(0, { salinity: 0.4, waterEc: 0.8 }),
      point(3, { salinity: 0, waterEc: 0.05 }),
      point(6, { salinity: 0.2, waterEc: 0.4 }),
    ];

    const { data, numericValues } = prepareChartData(pts, "salinity", { range: "24h" });
    assert.deepEqual(data.map((d) => d.value), [0.4, 0, 0.2]);
    assert.deepEqual(numericValues, [0.4, 0, 0.2]);
  });

  it("keeps explicit missing salinity measurements as null instead of dropping or zeroing them", () => {
    const pts = [
      point(0, { salinity: 2.1, waterLevel: 50 }),
      point(3, { salinity: null, waterLevel: 52 }),
      point(6, { salinity: 2.4, waterLevel: 54 }),
    ];

    const { data, numericValues } = prepareChartData(pts, "salinity", { range: "24h" });
    assert.deepEqual(data.map((d) => d.value), [2.1, null, 2.4]);
    assert.deepEqual(numericValues, [2.1, 2.4]);
  });

  it("inserts an explicit null break across a silent time interval with no readings", () => {
    const pts = [
      point(0, { salinity: 3.1 }),
      point(3, { salinity: 3.0 }),
      // 90-minute outage (exceeds 30-min default gap for 24h water metrics)
      point(93, { salinity: 1.8 }),
      point(96, { salinity: 1.9 }),
    ];

    const { data, numericValues } = prepareChartData(pts, "salinity", { range: "24h" });
    assert.deepEqual(data.map((d) => d.value), [3.1, 3.0, null, 1.8, 1.9]);
    assert.deepEqual(numericValues, [3.1, 3.0, 1.8, 1.9]);
  });

  it("ignores interleaved soil station rows so they do not break the water series", () => {
    const pts = [
      point(0, { stationId: "STATION_01", salinity: 2.0 }),
      point(1, { stationId: "STATION_02", soilMoisture: 55 }),
      point(3, { stationId: "STATION_01", salinity: 2.2 }),
    ];

    const { data, numericValues } = prepareChartData(pts, "salinity", { range: "24h" });
    assert.deepEqual(data.map((d) => d.value), [2.0, 2.2]);
    assert.deepEqual(numericValues, [2.0, 2.2]);
  });

  it("keeps daily missing buckets as null in 7d/30d ranges", () => {
    const pts = [
      { ...point(0, { stationId: undefined, salinity: 1.1 }), label: "20/12" },
      { ...point(1440, { stationId: undefined, salinity: null }), label: "21/12" },
      { ...point(2880, { stationId: undefined, salinity: 0 }), label: "22/12" },
    ];

    const { data, numericValues } = prepareChartData(pts, "salinity", { range: "7d" });
    assert.deepEqual(data.map((d) => d.value), [1.1, null, 0]);
    assert.deepEqual(numericValues, [1.1, 0]);
  });

  it("keeps hourly demo series continuous while still breaking across real outages", () => {
    const pts = [
      point(0, { salinity: 1.0 }),
      point(60, { salinity: 1.1 }),
      point(120, { salinity: 1.2 }),
      point(180, { salinity: 1.3 }),
    ];

    const { data } = prepareChartData(pts, "salinity", { range: "24h" });
    assert.deepEqual(data.map((d) => d.value), [1.0, 1.1, 1.2, 1.3]);
  });
});
