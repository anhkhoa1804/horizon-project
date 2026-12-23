import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handleIngestFromEnv, handleIngestRequest } from "../src/httpHandler.js";
import { ingestTelemetry } from "../src/ingest.js";
import { MockDb } from "../src/mockDb.js";
import type { IngestConfig } from "../src/ingest.js";
import type { IngestRequest, TelemetryPayloadV1 } from "../src/types.js";

const DEVICE_SECRET = "station-secret-01";
const NOW = 1_700_000_000;

const config: IngestConfig = {
  allowedContractVersion: "v1",
  maxTimestampDriftSeconds: 300,
  lowBatteryVoltage: 3.6,
  lowSignalStrengthDbm: -95,
  gatewayIngestToken: "gateway-token-01",
};

const otaCatalog = {
  STATION_01: { update_available: false },
};

function basePayload(overrides: Partial<TelemetryPayloadV1> = {}): TelemetryPayloadV1 {
  return {
    contract_version: "v1",
    device_id: "STATION_01",
    message_id: "contract-test-message-001",
    timestamp: NOW,
    salinity: 1.1,
    water_level: 50,
    fault_flags: 0,
    sensor_status: { ec_probe: "ok", ultrasonic: "ok" },
    battery_voltage: 3.9,
    signal_strength_dbm: -85,
    firmware_version: "1.0.2",
    ...overrides,
  };
}

function buildRequest(payload: TelemetryPayloadV1): IngestRequest {
  return {
    headers: {
      "x-gateway-token": "gateway-token-01",
      "x-contract-version": payload.contract_version,
    },
    payload,
  };
}

describe("ingest contract", () => {
  it("accepts a valid bearer-authenticated payload", async () => {
    const db = new MockDb({ STATION_01: DEVICE_SECRET }, otaCatalog);
    const payload = basePayload();
    const response = await ingestTelemetry(buildRequest(payload), db, config, NOW);

    assert.equal(response.ok, true);
    if (response.ok) {
      assert.equal(response.status, "inserted");
      assert.equal(response.station_id, "STATION_01");
    }

    const snapshot = db.getSnapshot();
    assert.equal(snapshot.environmentalReadings.length, 1);
    assert.equal(snapshot.auditLogs.at(-1)?.status, "accepted");
  });

  it("accepts a water station powered by a 4S LiFePO4 pack", async () => {
    const db = new MockDb({ STATION_01: DEVICE_SECRET }, otaCatalog);
    const payload = basePayload({
      message_id: "contract-test-4s-pack-001",
      battery_voltage: 13.2,
      battery_percent: 82.5,
    });

    const response = await ingestTelemetry(buildRequest(payload), db, config, NOW);

    assert.equal(response.ok, true);
    assert.equal(db.getSnapshot().healthLogs.at(-1)?.battery_voltage, 13.2);
  });

  it("ignores duplicate message_id", async () => {
    const db = new MockDb({ STATION_01: DEVICE_SECRET }, otaCatalog);
    const payload = basePayload({ message_id: "contract-test-duplicate-001" });
    const request = buildRequest(payload);

    const first = await ingestTelemetry(request, db, config, NOW);
    const second = await ingestTelemetry(request, db, config, NOW + 1);

    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    if (first.ok && second.ok) {
      assert.equal(first.status, "inserted");
      assert.equal(second.status, "duplicate_ignored");
    }

    assert.equal(db.getSnapshot().environmentalReadings.length, 1);
    assert.equal(db.getSnapshot().auditLogs.filter((row) => row.status === "duplicate").length, 1);
  });

  it("still reports success when the health insert fails after a successful reading insert", async () => {
    // Regression test for the failure mode where a health/event/audit
    // side-effect error after a successful insert used to become a
    // retryable INTERNAL_ERROR. A gateway retry with the same message_id
    // would then hit "duplicate_ignored" and permanently skip ever
    // recording health/events for that reading — see ingest.ts's comment
    // at the health/event block for the full reasoning.
    const db = new MockDb({ STATION_01: DEVICE_SECRET }, otaCatalog);
    const originalInsertHealth = db.insertHealth.bind(db);
    db.insertHealth = async () => {
      throw new Error("simulated transient health-insert failure");
    };

    const payload = basePayload({ message_id: "contract-test-health-failure-001" });
    const response = await ingestTelemetry(await buildRequest(payload), db, config, NOW);

    assert.equal(response.ok, true);
    if (response.ok) {
      assert.equal(response.status, "inserted");
    }

    const snapshot = db.getSnapshot();
    assert.equal(snapshot.environmentalReadings.length, 1, "the reading itself must still be stored");
    assert.equal(snapshot.healthLogs.length, 0, "the failed health insert must not silently succeed");
    assert.equal(
      snapshot.auditLogs.at(-1)?.status,
      "accepted",
      "audit log must still record acceptance, with the side-effect failure noted in the reason",
    );
    assert.match(snapshot.auditLogs.at(-1)?.reason ?? "", /side effect failed/);

    db.insertHealth = originalInsertHealth;
  });

  it("rejects a request whose x-contract-version header does not match payload.contract_version", async () => {
    const db = new MockDb({ STATION_01: DEVICE_SECRET }, otaCatalog);
    const payload = basePayload({ message_id: "contract-test-header-mismatch-001" });
    const request = await buildRequest(payload);
    request.headers["x-contract-version"] = "v2";

    const response = await ingestTelemetry(request, db, config, NOW);

    assert.equal(response.ok, false);
    if (!response.ok) {
      assert.equal(response.error_code, "MISSING_FIELD");
    }

    assert.equal(db.getSnapshot().environmentalReadings.length, 0);
    assert.equal(db.getSnapshot().auditLogs.at(-1)?.status, "contract_mismatch");
  });

  it("accepts a request with no x-contract-version header at all (backward compatible)", async () => {
    const db = new MockDb({ STATION_01: DEVICE_SECRET }, otaCatalog);
    const payload = basePayload({ message_id: "contract-test-header-absent-001" });
    const request = await buildRequest(payload);
    request.headers["x-contract-version"] = "";

    const response = await ingestTelemetry(request, db, config, NOW);

    assert.equal(response.ok, true);
  });

  it("rejects an invalid gateway token", async () => {
    const db = new MockDb({ STATION_01: DEVICE_SECRET }, otaCatalog);
    const payload = basePayload({ message_id: "contract-test-bad-signature-001" });
    const response = await ingestTelemetry({ ...buildRequest(payload), headers: { "x-gateway-token": "wrong-token", "x-contract-version": payload.contract_version } }, db, config, NOW);

    assert.equal(response.ok, false);
    if (!response.ok) {
      assert.equal(response.error_code, "INVALID_SIGNATURE");
    }

    assert.equal(db.getSnapshot().environmentalReadings.length, 0);
    assert.equal(db.getSnapshot().auditLogs.at(-1)?.status, "invalid_signature");
  });

  it("emits only a received-token fingerprint when the guarded auth diagnostic is enabled", async () => {
    const db = new MockDb({ STATION_01: DEVICE_SECRET }, otaCatalog);
    const payload = basePayload({ message_id: "contract-test-auth-diagnostic-001" });
    const response = await handleIngestFromEnv(
      payload,
      { "x-gateway-token": "wrong-token", "x-contract-version": payload.contract_version },
      db,
      {
        DEFAULT_CONTRACT_VERSION: "v1",
        MAX_TIMESTAMP_DRIFT_SECONDS: "300",
        GATEWAY_INGEST_TOKEN: "gateway-token-01",
        GATEWAY_AUTH_DIAGNOSTICS: "1",
      },
      NOW,
    );

    assert.equal(response.status, 401);
    assert.deepEqual(response.body.auth_diagnostic, {
      received_contract_version: "v1",
      received_token_present: true,
      received_token_length: 11,
      received_token_fingerprint: "5645a758e6a8f12b6a2715cc22565a9f68d1ed73d98d33a1c5adf99277cd0b73",
    });
    assert.equal(JSON.stringify(response.body).includes("gateway-token-01"), false);
  });

  it("does not emit authentication diagnostics while the feature flag is disabled", async () => {
    const db = new MockDb({ STATION_01: DEVICE_SECRET }, otaCatalog);
    const payload = basePayload({ message_id: "contract-test-auth-diagnostic-off-001" });
    const response = await handleIngestFromEnv(
      payload,
      { "x-gateway-token": "wrong-token", "x-contract-version": payload.contract_version },
      db,
      {
        DEFAULT_CONTRACT_VERSION: "v1",
        MAX_TIMESTAMP_DRIFT_SECONDS: "300",
        GATEWAY_INGEST_TOKEN: "gateway-token-01",
      },
      NOW,
    );

    assert.equal(response.status, 401);
    assert.equal("auth_diagnostic" in response.body, false);
  });

  it("identifies a missing base firmware_version only when guarded ingest diagnostics are enabled", async () => {
    const db = new MockDb({ STATION_01: DEVICE_SECRET }, otaCatalog);
    const payload = basePayload({ message_id: "contract-test-base-diagnostic-firmware-001" });
    delete (payload as Partial<TelemetryPayloadV1>).firmware_version;
    const response = await handleIngestFromEnv(
      payload,
      { "x-gateway-token": "gateway-token-01", "x-contract-version": "v1" },
      db,
      {
        DEFAULT_CONTRACT_VERSION: "v1",
        MAX_TIMESTAMP_DRIFT_SECONDS: "300",
        GATEWAY_INGEST_TOKEN: "gateway-token-01",
        GATEWAY_INGEST_DIAGNOSTICS: "1",
        GATEWAY_AUTH_DIAGNOSTICS: "1",
      },
      NOW,
    );

    assert.equal(response.status, 400);
    assert.deepEqual(response.body.base_field_diagnostic, {
      payload_is_object: true,
      contract_version_present: true, contract_version_type: "string", contract_version_nonempty: true,
      device_id_present: true, device_id_type: "string", device_id_nonempty: true,
      message_id_present: true, message_id_type: "string", message_id_nonempty: true,
      timestamp_present: true, timestamp_type: "number", timestamp_finite: true,
      firmware_version_present: false, firmware_version_type: "undefined", firmware_version_nonempty: false,
      fault_flags_present: true, fault_flags_type: "number", fault_flags_finite: true,
    });
    assert.equal("auth_diagnostic" in response.body, false, "base failures must not disclose auth diagnostics");
  });

  it("reports a string timestamp as non-finite without returning its value", async () => {
    const db = new MockDb({ STATION_01: DEVICE_SECRET }, otaCatalog);
    const payload = basePayload({ message_id: "contract-test-base-diagnostic-timestamp-001" }) as unknown as Record<string, unknown>;
    payload.timestamp = "1700000000";
    const response = await handleIngestFromEnv(
      payload as unknown as TelemetryPayloadV1,
      { "x-gateway-token": "gateway-token-01", "x-contract-version": "v1" },
      db,
      {
        DEFAULT_CONTRACT_VERSION: "v1",
        MAX_TIMESTAMP_DRIFT_SECONDS: "300",
        GATEWAY_INGEST_TOKEN: "gateway-token-01",
        GATEWAY_INGEST_DIAGNOSTICS: "1",
      },
      NOW,
    );

    assert.equal(response.status, 400);
    const diagnostic = response.body.base_field_diagnostic as Record<string, unknown>;
    assert.equal(diagnostic.timestamp_present, true);
    assert.equal(diagnostic.timestamp_type, "string");
    assert.equal(diagnostic.timestamp_finite, false);
    assert.equal(JSON.stringify(response.body).includes("1700000000"), false);
  });

  it("identifies a missing base fault_flags field", async () => {
    const db = new MockDb({ STATION_01: DEVICE_SECRET }, otaCatalog);
    const payload = basePayload({ message_id: "contract-test-base-diagnostic-fault-flags-001" });
    delete (payload as Partial<TelemetryPayloadV1>).fault_flags;
    const response = await handleIngestFromEnv(
      payload,
      { "x-gateway-token": "gateway-token-01", "x-contract-version": "v1" },
      db,
      {
        DEFAULT_CONTRACT_VERSION: "v1",
        MAX_TIMESTAMP_DRIFT_SECONDS: "300",
        GATEWAY_INGEST_TOKEN: "gateway-token-01",
        GATEWAY_INGEST_DIAGNOSTICS: "1",
      },
      NOW,
    );

    assert.equal(response.status, 400);
    const diagnostic = response.body.base_field_diagnostic as Record<string, unknown>;
    assert.equal(diagnostic.fault_flags_present, false);
    assert.equal(diagnostic.fault_flags_type, "undefined");
    assert.equal(diagnostic.fault_flags_finite, false);
  });

  it("keeps the legacy base-field response when ingest diagnostics are disabled", async () => {
    const db = new MockDb({ STATION_01: DEVICE_SECRET }, otaCatalog);
    const payload = basePayload({ message_id: "contract-test-base-diagnostic-off-001" });
    delete (payload as Partial<TelemetryPayloadV1>).firmware_version;
    const response = await handleIngestFromEnv(
      payload,
      { "x-gateway-token": "gateway-token-01", "x-contract-version": "v1" },
      db,
      {
        DEFAULT_CONTRACT_VERSION: "v1",
        MAX_TIMESTAMP_DRIFT_SECONDS: "300",
        GATEWAY_INGEST_TOKEN: "gateway-token-01",
      },
      NOW,
    );

    assert.deepEqual(response.body, {
      ok: false,
      error_code: "MISSING_FIELD",
      message: "required field missing",
      retryable: false,
    });
  });

  it("never exposes a gateway header or token in a base-field diagnostic", async () => {
    const db = new MockDb({ STATION_01: DEVICE_SECRET }, otaCatalog);
    const payload = basePayload({ message_id: "contract-test-base-diagnostic-secret-001" });
    delete (payload as Partial<TelemetryPayloadV1>).firmware_version;
    const response = await handleIngestFromEnv(
      payload,
      { "x-gateway-token": "test-token-must-not-appear", "x-contract-version": "v1" },
      db,
      {
        DEFAULT_CONTRACT_VERSION: "v1",
        MAX_TIMESTAMP_DRIFT_SECONDS: "300",
        GATEWAY_INGEST_TOKEN: "gateway-token-01",
        GATEWAY_INGEST_DIAGNOSTICS: "1",
      },
      NOW,
    );

    const serialized = JSON.stringify(response.body);
    assert.equal(response.status, 400);
    assert.equal(serialized.includes("test-token-must-not-appear"), false);
    assert.equal(serialized.includes("x-gateway-token"), false);
    assert.equal(serialized.includes("auth_diagnostic"), false);
  });

  it("does not decorate a valid request when guarded ingest diagnostics are enabled", async () => {
    const db = new MockDb({ STATION_01: DEVICE_SECRET }, otaCatalog);
    const payload = basePayload({ message_id: "contract-test-base-diagnostic-valid-001" });
    const response = await handleIngestFromEnv(
      payload,
      { "x-gateway-token": "gateway-token-01", "x-contract-version": "v1" },
      db,
      {
        DEFAULT_CONTRACT_VERSION: "v1",
        MAX_TIMESTAMP_DRIFT_SECONDS: "300",
        GATEWAY_INGEST_TOKEN: "gateway-token-01",
        GATEWAY_INGEST_DIAGNOSTICS: "1",
      },
      NOW,
    );

    assert.equal(response.status, 200);
    assert.equal("base_field_diagnostic" in response.body, false);
  });

  it("stores sensor fault payloads and records a fault event", async () => {
    const db = new MockDb({ STATION_01: DEVICE_SECRET }, otaCatalog);
    const payload = basePayload({
      message_id: "contract-test-sensor-fault-001",
      fault_flags: 1,
      sensor_status: { ec_probe: "fault", ultrasonic: "ok" },
    });
    const response = await ingestTelemetry(await buildRequest(payload), db, config, NOW);

    assert.equal(response.ok, true);
    const snapshot = db.getSnapshot();
    assert.equal(snapshot.environmentalReadings.length, 1);
    assert.equal(snapshot.environmentalReadings[0]?.ec_probe_status, "fault");
    assert.equal(snapshot.auditLogs.at(-1)?.status, "accepted");
    assert.equal(snapshot.environmentalEvents.some((event) => event.event_type === "SENSOR_FAULT"), true);
  });

  it("rejects replay attack with timestamp too old", async () => {
    const db = new MockDb({ STATION_01: DEVICE_SECRET }, otaCatalog);
    const staleTimestamp = NOW - 600;
    const payload = basePayload({
      message_id: "contract-test-replay-old-001",
      timestamp: staleTimestamp,
    });
    const response = await ingestTelemetry(await buildRequest(payload), db, config, NOW);

    assert.equal(response.ok, false);
    if (!response.ok) {
      assert.equal(response.error_code, "TIMESTAMP_OUT_OF_WINDOW");
    }
    assert.equal(db.getSnapshot().auditLogs.at(-1)?.status, "expired_timestamp");
  });

  it("rejects replay attack with timestamp too far in the future", async () => {
    const db = new MockDb({ STATION_01: DEVICE_SECRET }, otaCatalog);
    const futureTimestamp = NOW + 600;
    const payload = basePayload({
      message_id: "contract-test-replay-future-001",
      timestamp: futureTimestamp,
    });
    const response = await ingestTelemetry(await buildRequest(payload), db, config, NOW);

    assert.equal(response.ok, false);
    if (!response.ok) {
      assert.equal(response.error_code, "TIMESTAMP_OUT_OF_WINDOW");
    }
    assert.equal(db.getSnapshot().auditLogs.at(-1)?.status, "expired_timestamp");
  });
});

describe("firmware gateway contract", () => {
  const tokenConfig: IngestConfig = { ...config, gatewayIngestToken: "gateway-token-01" };

  it("accepts the canonical STATION_01 payload emitted by the QoS1 gateway path", async () => {
    const db = new MockDb({}, otaCatalog, ["STATION_01"]);
    // Matches gateway.ino's S1 serializer field-for-field after the cellular
    // receipt timestamp replaces the RECEIPT marker. Keep this explicit: a
    // convenient base payload can hide a firmware/backend shape mismatch.
    const payload: TelemetryPayloadV1 = {
      contract_version: "v1", reading_kind: "water", device_id: "STATION_01",
      firmware_version: "simple-qos1-wire", message_id: "STATION_01-7-5C0F62A1E941907D", timestamp: NOW,
      fault_flags: 0, sequence: 7, summary_minutes: 5, sensor_height_cm: 350,
      distance_cm: 228.6, water_level: 121.4, ec_ms_cm: 0.106, ec_us_cm: 106,
      temperature_c: 29.5, tds_ppm: 53, salinity: 0.055, salinity_ppm: 55,
      battery_voltage: 3.92, battery_percent: 82,
      sensor_status: { ec_probe: "ok", ultrasonic: "ok" },
      raw_station_payload: { wire_protocol: "S1|...|CRC16", gateway_id: "GATEWAY_01", timestamp_semantics: "gateway_network_receipt_time" },
    };
    const response = await handleIngestRequest(payload, { "x-gateway-token": "gateway-token-01" }, db, tokenConfig, NOW);
    assert.equal(response.status, 200);
    const row = db.getSnapshot().environmentalReadings[0];
    assert.equal(row?.station_id, "STATION_01");
    assert.equal(row?.water_level, 121.4);
    assert.equal(row?.ec_us_cm, 106);
    assert.equal(row?.raw_station_payload?.gateway_id, "GATEWAY_01");
    assert.equal("signal_strength_dbm" in payload, false);
  });

  it("stores a partial STATION_01 canonical payload when the EC probe is unavailable", async () => {
    const db = new MockDb({}, otaCatalog, ["STATION_01"]);
    const payload = {
      contract_version: "v1",
      reading_kind: "water",
      device_id: "STATION_01",
      firmware_version: "simple-qos1-wire",
      message_id: "STATION_01-partial-1",
      timestamp: NOW,
      fault_flags: 1,
      sequence: 2,
      summary_minutes: 1,
      sensor_height_cm: 350,
      distance_cm: 262.6,
      water_level: 87.4,
      ec_ms_cm: null,
      ec_us_cm: null,
      temperature_c: null,
      tds_ppm: null,
      salinity: null,
      salinity_ppm: null,
      battery_voltage: 13.2,
      battery_percent: 81.5,
      sensor_status: { ec_probe: "fault", ultrasonic: "ok" },
      raw_station_payload: { wire_protocol: "S1|...|CRC16", gateway_id: "GATEWAY_01", timestamp_semantics: "gateway_network_receipt_time" },
    } as unknown as TelemetryPayloadV1;

    const response = await handleIngestRequest(payload, { "x-gateway-token": "gateway-token-01" }, db, tokenConfig, NOW);

    assert.equal(response.status, 200);
    const snapshot = db.getSnapshot();
    const row = snapshot.environmentalReadings[0];
    assert.equal(row?.salinity, null);
    assert.equal(row?.ec_probe_status, "fault");
    assert.equal(row?.water_level, 87.4);
    assert.equal(snapshot.environmentalEvents.some((event) => event.event_type === "SENSOR_FAULT"), true);
  });

  it("accepts the canonical STATION_02 soil payload emitted by the QoS1 gateway path", async () => {
    const db = new MockDb({}, otaCatalog, ["STATION_02"]);
    // Matches gateway.ino's S2 serializer field-for-field after receipt-time
    // attachment. Null fields remain sensor non-reports, never zero values.
    const payload: TelemetryPayloadV1 = {
      contract_version: "v1", reading_kind: "soil", device_id: "STATION_02", message_id: "STATION_02-8-5C0F62A1E941907D", timestamp: NOW,
      firmware_version: "simple-qos1-wire", fault_flags: 0, sequence: 8, summary_minutes: 5, crop: "grapefruit",
      soil: { air_temp_c: null, air_humidity_pct: null, soil_temp_c: 29.9, soil_moisture_pct: 43.7, soil_ec_ms_cm: 0.11, soil_ec_us_cm: 110, soil_salinity: 60, soil_tds: 55, soil_ph: 7 },
      battery_voltage: 3.87, battery_percent: 77,
      raw_station_payload: { wire_protocol: "S2|...|CRC16", gateway_id: "GATEWAY_01", timestamp_semantics: "gateway_network_receipt_time" },
    };
    const response = await handleIngestRequest(payload, { "x-gateway-token": "gateway-token-01" }, db, tokenConfig, NOW);
    assert.equal(response.status, 200);
    const row = db.getSnapshot().soilReadings[0];
    assert.equal(row?.station_id, "STATION_02");
    assert.equal(row?.soil_ec_us_cm, 110);
    assert.equal(row?.air_temp_c, null);
    assert.equal(row?.raw_station_payload?.gateway_id, "GATEWAY_01");
  });

  it("rejects the retired envelope rather than promoting it with server time", async () => {
    const db = new MockDb({}, otaCatalog, ["STATION_01"]);
    const response = await handleIngestRequest({ gateway_id: "GATEWAY_01", uptime_ms: 12345, raw_station_payload: {} } as unknown as TelemetryPayloadV1, { "x-gateway-token": "gateway-token-01" }, db, tokenConfig, NOW);
    assert.equal(response.status, 400);
    assert.equal(response.body.error_code, "MISSING_FIELD");
  });
});

describe("gateway bearer authentication", () => {
  it("accepts a registered relayed station with the gateway bearer", async () => {
    const db = new MockDb({}, otaCatalog, ["STATION_02"]);
    const payload = basePayload({ device_id: "STATION_02", message_id: "gateway-bearer-001" });
    const response = await ingestTelemetry(buildRequest(payload), db, config, NOW);
    assert.equal(response.ok, true);
  });

  it("rejects an invalid gateway bearer", async () => {
    const db = new MockDb({}, otaCatalog);
    const payload = basePayload({ message_id: "gateway-bearer-002" });
    const response = await ingestTelemetry({ ...buildRequest(payload), headers: { "x-gateway-token": "wrong-token", "x-contract-version": "v1" } }, db, config, NOW);
    assert.equal(response.ok, false);
    if (!response.ok) assert.equal(response.error_code, "INVALID_SIGNATURE");
  });

  it("rejects a bearer-authenticated reading for an unregistered station", async () => {
    const db = new MockDb({}, otaCatalog, []);
    const payload = basePayload({ device_id: "STATION_99", message_id: "gateway-bearer-003" });
    const response = await ingestTelemetry(buildRequest(payload), db, config, NOW);
    assert.equal(response.ok, false);
    if (!response.ok) assert.equal(response.error_code, "DEVICE_NOT_REGISTERED");
  });
});

describe("optional health fields", () => {
  it("accepts a payload with no battery_voltage or signal_strength_dbm and skips the health log", async () => {
    const db = new MockDb({ STATION_01: DEVICE_SECRET }, otaCatalog);
    const payload = basePayload({ message_id: "no-health-001" });
    delete payload.battery_voltage;
    delete payload.signal_strength_dbm;

    const response = await ingestTelemetry(await buildRequest(payload), db, config, NOW);

    assert.equal(response.ok, true);
    const snapshot = db.getSnapshot();
    assert.equal(snapshot.environmentalReadings.length, 1);
    assert.equal(snapshot.healthLogs.length, 0);
    // No fabricated LOW_BATTERY/OFFLINE alert from fields that were never reported.
    assert.equal(snapshot.environmentalEvents.some((e) => e.event_type === "LOW_BATTERY" || e.event_type === "OFFLINE"), false);
  });

  it("still records a health log when only one of battery/signal is present", async () => {
    const db = new MockDb({ STATION_01: DEVICE_SECRET }, otaCatalog);
    const payload = basePayload({ message_id: "partial-health-001" });
    delete payload.signal_strength_dbm;

    const response = await ingestTelemetry(await buildRequest(payload), db, config, NOW);

    assert.equal(response.ok, true);
    const snapshot = db.getSnapshot();
    assert.equal(snapshot.healthLogs.length, 1);
    assert.equal(snapshot.healthLogs[0]?.battery_voltage, 3.9);
    assert.equal(snapshot.healthLogs[0]?.signal_strength_dbm, null);
  });
});

describe("soil readings (reading_kind: soil)", () => {
  const SOIL_SECRET = "station-secret-02";

  function soilPayload(overrides: Partial<TelemetryPayloadV1> = {}): TelemetryPayloadV1 {
    return {
      contract_version: "v1",
      reading_kind: "soil",
      device_id: "STATION_02",
      message_id: "soil-test-001",
      timestamp: NOW,
      fault_flags: 0,
      soil: {
        air_temp_c: 29.4,
        air_humidity_pct: 78.2,
        soil_temp_c: 27.1,
        soil_moisture_pct: 41.5,
        soil_ec_ms_cm: 1.08,
        soil_ph: 6.2,
      },
      firmware_version: "station2-grapefruit-soil-0.1.0",
      ...overrides,
    };
  }

  function buildSoilRequest(payload: TelemetryPayloadV1): IngestRequest {
    return {
      headers: {
        "x-gateway-token": "gateway-token-01",
        "x-contract-version": payload.contract_version,
      },
      payload,
    };
  }

  it("accepts a valid soil payload and stores it in soil_readings, not environmental_readings", async () => {
    const db = new MockDb({ STATION_02: SOIL_SECRET }, otaCatalog);
    const payload = soilPayload();
    const response = await ingestTelemetry(buildSoilRequest(payload), db, config, NOW);

    assert.equal(response.ok, true);
    const snapshot = db.getSnapshot();
    assert.equal(snapshot.soilReadings.length, 1);
    assert.equal(snapshot.environmentalReadings.length, 0);
    assert.equal(snapshot.soilReadings[0]?.soil_moisture_pct, 41.5);
    assert.equal(snapshot.soilReadings[0]?.soil_ec_ms_cm, 1.08);
  });

  it("accepts a soil payload with some sensors null, preserving null (not 0) for the ones that faulted", async () => {
    const db = new MockDb({ STATION_02: SOIL_SECRET }, otaCatalog);
    const payload = soilPayload({
      message_id: "soil-test-002",
      soil: {
        air_temp_c: 29.4,
        air_humidity_pct: 78.2,
        soil_temp_c: null,
        soil_moisture_pct: 41.5,
        soil_ec_ms_cm: 1.08,
        soil_ph: null, // pH probe faulted — must not become 0
      },
    });

    const response = await ingestTelemetry(await buildSoilRequest(payload), db, config, NOW);

    assert.equal(response.ok, true);
    const row = db.getSnapshot().soilReadings[0];
    assert.equal(row?.soil_ph, null);
    assert.equal(row?.soil_temp_c, null);
    assert.equal(row?.soil_moisture_pct, 41.5);
  });

  it("accepts a soil heartbeat where every sensor is null but station health is present", async () => {
    const db = new MockDb({ STATION_02: SOIL_SECRET }, otaCatalog);
    const payload = soilPayload({
      message_id: "soil-test-003",
      battery_voltage: 13.1,
      battery_percent: 78.4,
      soil: {
        air_temp_c: null,
        air_humidity_pct: null,
        soil_temp_c: null,
        soil_moisture_pct: null,
        soil_ec_ms_cm: null,
        soil_ph: null,
      },
    });

    const response = await ingestTelemetry(await buildSoilRequest(payload), db, config, NOW);

    assert.equal(response.ok, true);
    const snapshot = db.getSnapshot();
    assert.equal(snapshot.soilReadings.length, 1);
    assert.equal(snapshot.soilReadings[0]?.soil_moisture_pct, null);
    assert.equal(snapshot.soilReadings[0]?.soil_ph, null);
    assert.equal(snapshot.healthLogs[0]?.battery_voltage, 13.1);
  });

  it("rejects a soil payload where every sensor and health field is null", async () => {
    const db = new MockDb({ STATION_02: SOIL_SECRET }, otaCatalog);
    const payload = soilPayload({
      message_id: "soil-test-003-empty",
      soil: {
        air_temp_c: null,
        air_humidity_pct: null,
        soil_temp_c: null,
        soil_moisture_pct: null,
        soil_ec_ms_cm: null,
        soil_ph: null,
      },
    });

    const response = await ingestTelemetry(await buildSoilRequest(payload), db, config, NOW);

    assert.equal(response.ok, false);
    if (!response.ok) {
      assert.equal(response.error_code, "MISSING_FIELD");
    }
  });

  it("rejects a soil payload with an invalid gateway token", async () => {
    const db = new MockDb({ STATION_02: SOIL_SECRET }, otaCatalog);
    const payload = soilPayload({ message_id: "soil-test-004" });
    const request: IngestRequest = {
      headers: {
        "x-gateway-token": "wrong-token",
        "x-contract-version": payload.contract_version,
      },
      payload,
    };

    const response = await ingestTelemetry(request, db, config, NOW);
    assert.equal(response.ok, false);
    if (!response.ok) {
      assert.equal(response.error_code, "INVALID_SIGNATURE");
    }
  });

  it("still rejects a water payload with no water fields or health when reading_kind is absent", async () => {
    const db = new MockDb({ STATION_01: DEVICE_SECRET }, otaCatalog);
    const payload = soilPayload({
      device_id: "STATION_01",
      message_id: "soil-test-005",
      reading_kind: undefined,
    });
    delete (payload as Partial<TelemetryPayloadV1>).soil;

    const response = await ingestTelemetry(await buildSoilRequest({ ...payload, device_id: "STATION_01" }), db, config, NOW);

    assert.equal(response.ok, false);
    if (!response.ok) {
      assert.equal(response.error_code, "MISSING_FIELD");
    }
  });

  it("soil values out of physical range are rejected", async () => {
    const db = new MockDb({ STATION_02: SOIL_SECRET }, otaCatalog);
    const payload = soilPayload({
      message_id: "soil-test-006",
      soil: {
        air_temp_c: 29.4,
        air_humidity_pct: 78.2,
        soil_temp_c: 27.1,
        soil_moisture_pct: 41.5,
        soil_ec_ms_cm: 1.08,
        soil_ph: 25, // impossible pH
      },
    });

    const response = await ingestTelemetry(await buildSoilRequest(payload), db, config, NOW);

    assert.equal(response.ok, false);
    if (!response.ok) {
      assert.equal(response.error_code, "VALUE_OUT_OF_RANGE");
    }
  });
});

/**
 * Water readings preserve partial station data too. A null salinity means the
 * EC/salinity probe did not report, not that salinity was zero.
 */
describe("signed v1 water payload validation", () => {
  it("accepts a valid water_level when salinity is null and records the EC fault", async () => {
    const db = new MockDb({ STATION_01: DEVICE_SECRET }, otaCatalog);
    const payload = basePayload({
      message_id: "water-ec-blocker-001",
      fault_flags: 1,
      salinity: undefined,
      water_level: 51.0,
      sensor_status: { ec_probe: "fault", ultrasonic: "ok" },
    });

    const response = await ingestTelemetry(await buildRequest(payload), db, config, NOW);

    assert.equal(response.ok, true);
    const snapshot = db.getSnapshot();
    assert.equal(snapshot.environmentalReadings.length, 1);
    assert.equal(snapshot.environmentalReadings[0]?.salinity, null);
    assert.equal(snapshot.environmentalReadings[0]?.water_level, 51.0);
    assert.equal(snapshot.environmentalEvents.some((event) => event.event_type === "SENSOR_FAULT"), true);
  });

  it("stores sensor fault status without rejecting the whole water row", async () => {
    const db = new MockDb({ STATION_01: DEVICE_SECRET }, otaCatalog);
    const payload = basePayload({
      message_id: "water-ec-blocker-002",
      fault_flags: 1,
      salinity: 1.1,
      water_level: 51.0,
      sensor_status: { ec_probe: "fault", ultrasonic: "ok" },
    });

    const response = await ingestTelemetry(await buildRequest(payload), db, config, NOW);

    assert.equal(response.ok, true);
    const snapshot = db.getSnapshot();
    assert.equal(snapshot.environmentalReadings.length, 1);
    assert.equal(snapshot.environmentalReadings[0]?.ec_probe_status, "fault");
    assert.equal(snapshot.environmentalEvents.some((event) => event.event_type === "SENSOR_FAULT"), true);
  });

  it("contrasts with soil, which deliberately preserves a partial reading", async () => {
    // The soil helpers are scoped to the soil suite, so this builds its own
    // payload — the point is the contrast, and stating it explicitly here
    // keeps the comparison readable without reaching across suites.
    const soilSecret = "station-secret-02";
    const db = new MockDb({ STATION_02: soilSecret }, otaCatalog);

    // Five of six soil sensors silent — still accepted, because soil models
    // per-sensor nullability (ingest.ts:38-48) while water does not.
    const payload: TelemetryPayloadV1 = {
      contract_version: "v1",
      reading_kind: "soil",
      device_id: "STATION_02",
      message_id: "water-ec-blocker-003",
      timestamp: NOW,
      fault_flags: 0,
      soil: {
        air_temp_c: null,
        air_humidity_pct: null,
        soil_temp_c: null,
        soil_moisture_pct: 41.5,
        soil_ec_ms_cm: null,
        soil_ph: null,
      },
      firmware_version: "station2-grapefruit-soil-0.1.0",
    };

    const request: IngestRequest = {
      headers: {
        "x-gateway-token": "gateway-token-01",
        "x-contract-version": payload.contract_version,
      },
      payload,
    };

    const response = await ingestTelemetry(request, db, config, NOW);

    assert.equal(response.ok, true, "one working sensor is enough for soil");
    assert.equal(db.getSnapshot().soilReadings.length, 1);
  });

  it("emits SENSOR_FAULT events when ES-SM-THEC-01 or SHT30 stops reporting", async () => {
    const db = new MockDb({}, otaCatalog, ["STATION_02"]);
    const payload: TelemetryPayloadV1 = {
      contract_version: "v1",
      reading_kind: "soil",
      device_id: "STATION_02",
      message_id: "soil-fault-detect-001",
      timestamp: NOW,
      fault_flags: 1 | 2 | 4 | 8 | 16 | 32 | 64,
      soil: {
        air_temp_c: null,
        air_humidity_pct: null,
        soil_temp_c: null,
        soil_moisture_pct: null,
        soil_ec_ms_cm: null,
        soil_ph: 6.4,
      },
      firmware_version: "simple-qos1-wire",
    };

    const response = await ingestTelemetry(
      { headers: { "x-gateway-token": "gateway-token-01", "x-contract-version": "v1" }, payload },
      db,
      config,
      NOW,
    );

    assert.equal(response.ok, true);
    const events = db.getSnapshot().environmentalEvents.filter((e) => e.event_type === "SENSOR_FAULT");
    assert.equal(events.length, 1, "must emit one consolidated SENSOR_FAULT event per reading");
    const fault = events[0];
    assert.equal(fault.severity, "critical");
    assert.deepEqual(fault.details?.sensors, [
      { sensor: "ES-SM-THEC-01", missing_fields: ["soil_temp_c", "soil_moisture_pct", "soil_ec_ms_cm"] },
      { sensor: "SHT30", missing_fields: ["air_temp_c", "air_humidity_pct"] },
    ]);

    // Repeating the same fault state within the 6h cooldown must not flood environmental_events.
    const repeat = await ingestTelemetry(
      {
        headers: { "x-gateway-token": "gateway-token-01", "x-contract-version": "v1" },
        payload: { ...payload, message_id: "soil-fault-detect-002", timestamp: NOW + 120 },
      },
      db,
      config,
      NOW + 120,
    );
    assert.equal(repeat.ok, true);
    assert.equal(
      db.getSnapshot().environmentalEvents.filter((e) => e.event_type === "SENSOR_FAULT").length,
      1,
      "same fault_flags inside cooldown must be suppressed",
    );

    // A changed fault_flags (e.g. pH also drops) emits immediately.
    const changed = await ingestTelemetry(
      {
        headers: { "x-gateway-token": "gateway-token-01", "x-contract-version": "v1" },
        payload: {
          ...payload,
          message_id: "soil-fault-detect-003",
          timestamp: NOW + 240,
          fault_flags: 255,
          battery_voltage: 12.8,
          soil: { ...payload.soil!, soil_ph: null },
        },
      },
      db,
      config,
      NOW + 240,
    );
    assert.equal(changed.ok, true);
    assert.equal(
      db.getSnapshot().environmentalEvents.filter((e) => e.event_type === "SENSOR_FAULT").length,
      2,
      "changed fault_flags must emit immediately",
    );
  });

  it("handles full soil sensor state transitions without 6h suppression", async () => {
    const db = new MockDb({}, otaCatalog, ["STATION_02"]);
    const headers = { "x-gateway-token": "gateway-token-01", "x-contract-version": "v1" };
    const healthySoil = {
      air_temp_c: 29.1,
      air_humidity_pct: 78.2,
      soil_temp_c: 28.0,
      soil_moisture_pct: 55.4,
      soil_ec_ms_cm: 1.2,
      soil_ph: 6.4,
    };
    const thecFaultFlags = 4 | 8 | 16;
    const thecFaultSoil = {
      ...healthySoil,
      soil_temp_c: null,
      soil_moisture_pct: null,
      soil_ec_ms_cm: null,
    };
    const shtAndThecFaultFlags = 1 | 2 | 4 | 8 | 16;
    const shtAndThecFaultSoil = {
      ...thecFaultSoil,
      air_temp_c: null,
      air_humidity_pct: null,
    };
    const send = (id: string, ts: number, fault_flags: number, soil: NonNullable<TelemetryPayloadV1["soil"]>) =>
      ingestTelemetry(
        {
          headers,
          payload: {
            contract_version: "v1",
            reading_kind: "soil",
            device_id: "STATION_02",
            message_id: id,
            timestamp: ts,
            fault_flags,
            soil,
            firmware_version: "simple-qos1-wire",
          },
        },
        db,
        config,
        ts,
      );

    // 1. Healthy baseline
    assert.equal((await send("tr-1", NOW, 0, healthySoil)).ok, true);
    assert.equal(db.getSnapshot().environmentalEvents.length, 0);

    // 2. Healthy -> Fault A (THEC) emits SENSOR_FAULT
    assert.equal((await send("tr-2", NOW + 60, thecFaultFlags, thecFaultSoil)).ok, true);
    assert.equal(db.getSnapshot().environmentalEvents.filter((e) => e.event_type === "SENSOR_FAULT").length, 1);

    // 3. Repeated identical Fault A does not spam events
    assert.equal((await send("tr-3", NOW + 120, thecFaultFlags, thecFaultSoil)).ok, true);
    assert.equal(db.getSnapshot().environmentalEvents.filter((e) => e.event_type === "SENSOR_FAULT").length, 1);

    // 4. Duplicate packet does not emit duplicate transitions
    assert.equal((await send("tr-3", NOW + 120, thecFaultFlags, thecFaultSoil)).ok, true);
    assert.equal(db.getSnapshot().environmentalEvents.filter((e) => e.event_type === "SENSOR_FAULT").length, 1);

    // 5. Fault A -> Fault A + B (SHT30 also faults) emits updated SENSOR_FAULT
    assert.equal((await send("tr-4", NOW + 180, shtAndThecFaultFlags, shtAndThecFaultSoil)).ok, true);
    assert.equal(db.getSnapshot().environmentalEvents.filter((e) => e.event_type === "SENSOR_FAULT").length, 2);

    // 6. Partial recovery (SHT30 recovers, THEC still faulty) emits SENSOR_RECOVERED with remaining_faults
    assert.equal((await send("tr-5", NOW + 240, thecFaultFlags, thecFaultSoil)).ok, true);
    const partialRecover = db.getSnapshot().environmentalEvents.filter((e) => e.event_type === "SENSOR_RECOVERED");
    assert.equal(partialRecover.length, 1);
    assert.equal(partialRecover[0].severity, "info");
    assert.equal(partialRecover[0].details?.transition, "partial_recovery");
    assert.equal((partialRecover[0].details?.remaining_faults as unknown[]).length, 1);

    // 7. Full recovery (THEC recovers) emits SENSOR_RECOVERED with transition=recovered
    assert.equal((await send("tr-6", NOW + 300, 0, healthySoil)).ok, true);
    const allRecover = db.getSnapshot().environmentalEvents.filter((e) => e.event_type === "SENSOR_RECOVERED");
    assert.equal(allRecover.length, 2);
    assert.equal(allRecover[1].details?.transition, "recovered");
    assert.deepEqual(allRecover[1].details?.remaining_faults, []);

    // 8. Healthy -> SAME Fault A again within 6 hours MUST emit a new SENSOR_FAULT
    assert.equal((await send("tr-7", NOW + 360, thecFaultFlags, thecFaultSoil)).ok, true);
    assert.equal(db.getSnapshot().environmentalEvents.filter((e) => e.event_type === "SENSOR_FAULT").length, 3);

    // 9. Out-of-order historical healthy packet (timestamp earlier than tr-7) must NOT reverse state
    assert.equal((await send("tr-ooo", NOW + 320, 0, healthySoil)).ok, true);
    assert.equal(db.getSnapshot().environmentalEvents.filter((e) => e.event_type === "SENSOR_RECOVERED").length, 2);
    assert.equal(db.getSnapshot().environmentalEvents.filter((e) => e.event_type === "SENSOR_FAULT").length, 3);
  });

  it("ignores legacy CHECK constraint rejection for SENSOR_RECOVERED before migration 037", async () => {
    const db = new MockDb({}, otaCatalog, ["STATION_02"]);
    const originalInsertEvent = db.insertEvent.bind(db);
    db.insertEvent = async (row) => {
      if (row.event_type === "SENSOR_RECOVERED") {
        throw new Error('new row for relation "environmental_events" violates check constraint "environmental_events_event_type_check" (23514)');
      }
      return originalInsertEvent(row);
    };
    const headers = { "x-gateway-token": "gateway-token-01", "x-contract-version": "v1" };
    const healthySoil = {
      air_temp_c: 29.0,
      air_humidity_pct: 75.0,
      soil_temp_c: 28.0,
      soil_moisture_pct: 52.0,
      soil_ec_ms_cm: 1.1,
      soil_ph: 6.3,
    };
    const faultSoil = { ...healthySoil, soil_ph: null };

    assert.equal(
      (await ingestTelemetry(
        {
          headers,
          payload: {
            contract_version: "v1",
            reading_kind: "soil",
            device_id: "STATION_02",
            message_id: "legacy-1",
            timestamp: NOW,
            fault_flags: 128,
            soil: faultSoil,
            firmware_version: "simple-qos1-wire",
          },
        },
        db,
        config,
        NOW,
      )).ok,
      true,
    );

    const recovered = await ingestTelemetry(
      {
        headers,
        payload: {
          contract_version: "v1",
          reading_kind: "soil",
          device_id: "STATION_02",
          message_id: "legacy-2",
          timestamp: NOW + 60,
          fault_flags: 0,
          soil: healthySoil,
          firmware_version: "simple-qos1-wire",
        },
      },
      db,
      config,
      NOW + 60,
    );
    assert.equal(recovered.ok, true);
    assert.equal(db.getSnapshot().soilReadings.length, 2);
  });
});
