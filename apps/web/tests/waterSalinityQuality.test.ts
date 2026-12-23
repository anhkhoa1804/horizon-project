import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { waterMeasurementValue } from "@/lib/monitoring/measurementQuality";

describe("water salinity data quality contract", () => {
  it("1. preserves valid salinity = 0 with valid accompanying measurements", () => {
    const row = {
      salinity: 0,
      water_ec_ms_cm: 0.42,
      water_temp_c: 28.5,
      water_level: 299.2,
      fault_flags: 0,
      ec_probe_status: "ok",
      ultrasonic_status: "ok",
    };

    assert.equal(waterMeasurementValue(row, "salinity"), 0);
    assert.equal(waterMeasurementValue(row, "water_ec_ms_cm"), 0.42);
    assert.equal(waterMeasurementValue(row, "water_level"), 299.2);
  });

  it("2. preserves salinity = 0 when water_ec_ms_cm is missing/null (unmirrored schema)", () => {
    const row = {
      salinity: 0,
      water_ec_ms_cm: null,
      water_temp_c: null,
      water_level: 299.7,
      fault_flags: 0,
      ec_probe_status: "ok",
      ultrasonic_status: "ok",
    };

    assert.equal(waterMeasurementValue(row, "salinity"), 0);
    assert.equal(waterMeasurementValue(row, "water_ec_ms_cm"), null);
    assert.equal(waterMeasurementValue(row, "water_level"), 299.7);
  });

  it("3. rejects salinity = 0 when accompanying water_ec_ms_cm is exactly 0", () => {
    const row = {
      salinity: 0,
      water_ec_ms_cm: 0,
      water_temp_c: 27.4,
      water_level: 120,
      fault_flags: 0,
      ec_probe_status: "ok",
      ultrasonic_status: "ok",
    };

    assert.equal(waterMeasurementValue(row, "salinity"), null);
    assert.equal(waterMeasurementValue(row, "water_ec_ms_cm"), null);
    assert.equal(waterMeasurementValue(row, "water_level"), 120);
  });

  it("4. preserves salinity with valid non-zero EC", () => {
    const row = {
      salinity: 2.065,
      water_ec_ms_cm: 3.9,
      water_temp_c: 29.1,
      water_level: 299.9,
      fault_flags: 0,
      ec_probe_status: "ok",
      ultrasonic_status: "ok",
    };

    assert.equal(waterMeasurementValue(row, "salinity"), 2.065);
    assert.equal(waterMeasurementValue(row, "water_ec_ms_cm"), 3.9);
  });

  it("5. handles partial sensor packets (ultrasonic ok, EC faulted)", () => {
    const row = {
      salinity: 0,
      water_ec_ms_cm: null,
      water_temp_c: null,
      water_level: 145.3,
      fault_flags: 1,
      ec_probe_status: "fault",
      ultrasonic_status: "ok",
    };

    assert.equal(waterMeasurementValue(row, "salinity"), null);
    assert.equal(waterMeasurementValue(row, "water_level"), 145.3);
  });

  it("6. rejects all-zero packets and fault-flagged channels", () => {
    const allZero = {
      salinity: 0,
      water_ec_ms_cm: 0,
      water_temp_c: 0,
      water_level: 0,
      fault_flags: 0,
      ec_probe_status: "ok",
      ultrasonic_status: "ok",
    };
    assert.equal(waterMeasurementValue(allZero, "salinity"), null);
    assert.equal(waterMeasurementValue(allZero, "water_level"), null);

    const ultrasonicFault = {
      salinity: 1.4,
      water_ec_ms_cm: 2.6,
      water_temp_c: 28.0,
      water_level: 150,
      fault_flags: 2,
      ec_probe_status: "ok",
      ultrasonic_status: "fault",
    };
    assert.equal(waterMeasurementValue(ultrasonicFault, "salinity"), 1.4);
    assert.equal(waterMeasurementValue(ultrasonicFault, "water_level"), null);
  });

  it("7. keeps missing/non-finite measurements as null and preserves valid non-zero values", () => {
    const missing = {
      salinity: null,
      water_ec_ms_cm: undefined,
      water_temp_c: "not-a-number",
      water_level: 298.8,
      fault_flags: 0,
      ec_probe_status: "ok",
      ultrasonic_status: "ok",
    };

    assert.equal(waterMeasurementValue(missing, "salinity"), null);
    assert.equal(waterMeasurementValue(missing, "water_ec_ms_cm"), null);
    assert.equal(waterMeasurementValue(missing, "water_temp_c"), null);
    assert.equal(waterMeasurementValue(missing, "water_level"), 298.8);
  });
});
