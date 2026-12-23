// src/config.ts
function resolveIngestConfig(env = process.env) {
  return {
    allowedContractVersion: env.DEFAULT_CONTRACT_VERSION ?? "v1",
    maxTimestampDriftSeconds: Number(env.MAX_TIMESTAMP_DRIFT_SECONDS ?? "300"),
    lowBatteryVoltage: Number(env.LOW_BATTERY_VOLTAGE ?? "3.6"),
    lowSignalStrengthDbm: Number(env.LOW_SIGNAL_STRENGTH_DBM ?? "-95"),
    gatewayIngestToken: env.GATEWAY_INGEST_TOKEN
  };
}

// src/canonical.ts
function timingSafeEqualHex(a, b) {
  if (a.length !== b.length) {
    return false;
  }
  let mismatch = 0;
  for (let i = 0; i < a.length; i += 1) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

// src/ingest.ts
function inRange(value, min, max) {
  return value >= min && value <= max;
}
function readingKind(payload) {
  return payload.reading_kind === "soil" ? "soil" : "water";
}
function hasBaseRequiredFields(payload) {
  return Boolean(
    payload.contract_version && payload.device_id && payload.message_id && Number.isFinite(payload.timestamp) && payload.firmware_version && Number.isFinite(payload.fault_flags)
  );
}
function hasRequiredReadingFields(payload) {
  if (readingKind(payload) === "soil") {
    const soil = payload.soil;
    if (!soil) {
      return false;
    }
    const hasMeasurement = [soil.air_temp_c, soil.air_humidity_pct, soil.soil_temp_c, soil.soil_moisture_pct, soil.soil_ec_ms_cm, soil.soil_ph].some(
      (v) => typeof v === "number" && Number.isFinite(v)
    );
    const hasHealth = typeof payload.battery_voltage === "number" || typeof payload.battery_percent === "number" || typeof payload.signal_strength_dbm === "number";
    return hasMeasurement || hasHealth;
  }
  return Boolean(
    payload.sensor_status?.ec_probe && payload.sensor_status?.ultrasonic && (Number.isFinite(payload.salinity) || Number.isFinite(payload.water_level) || Number.isFinite(payload.distance_cm) || typeof payload.battery_voltage === "number" || typeof payload.battery_percent === "number" || typeof payload.signal_strength_dbm === "number")
  );
}
function hasWaterSensorFault(payload) {
  if (readingKind(payload) === "soil") {
    return false;
  }
  return payload.fault_flags > 0;
}
function soilValuesInRange(payload) {
  const soil = payload.soil;
  if (!soil) {
    return false;
  }
  const checks = [
    [soil.air_temp_c, -10, 60],
    [soil.air_humidity_pct, 0, 100],
    [soil.soil_temp_c, -10, 60],
    [soil.soil_moisture_pct, 0, 100],
    [soil.soil_ec_ms_cm, 0, 20],
    [soil.soil_ec_us_cm ?? null, 0, 2e4],
    [soil.soil_salinity ?? null, 0, 1e5],
    [soil.soil_tds ?? null, 0, 1e5],
    [soil.soil_ph, 0, 14]
  ];
  return checks.every(([value, min, max]) => value === null || inRange(value, min, max));
}
function optionalInRange(value, min, max) {
  return typeof value !== "number" || inRange(value, min, max);
}
function auditRow(payload, status, reason, timestamp) {
  return {
    message_id: payload.message_id ?? "",
    device_id: payload.device_id ?? "",
    status,
    reason,
    timestamp
  };
}
function soilSensorFaults(soil, faultFlags) {
  const flags = Number.isFinite(faultFlags) ? Math.trunc(faultFlags) : 0;
  const affected = [];
  const thecChecks = [
    ["soil_temp_c", soil.soil_temp_c, 4],
    ["soil_moisture_pct", soil.soil_moisture_pct, 8],
    ["soil_ec_ms_cm", soil.soil_ec_ms_cm, 16]
  ];
  const missingThec = thecChecks.filter(([, value, bit]) => value === null || (flags & bit) !== 0).map(([name]) => name);
  if (missingThec.length > 0) {
    affected.push({ sensor: "ES-SM-THEC-01", missing_fields: missingThec });
  }
  const sht30Checks = [
    ["air_temp_c", soil.air_temp_c, 1],
    ["air_humidity_pct", soil.air_humidity_pct, 2]
  ];
  const missingSht30 = sht30Checks.filter(([, value, bit]) => value === null || (flags & bit) !== 0).map(([name]) => name);
  if (missingSht30.length > 0) {
    affected.push({ sensor: "SHT30", missing_fields: missingSht30 });
  }
  if (soil.soil_ph === null || (flags & 128) !== 0) {
    affected.push({ sensor: "ES-PH-SOIL-01", missing_fields: ["soil_ph"] });
  }
  return affected;
}
function faultSignature(fault) {
  if (!fault) return "";
  return [...fault.missing_fields].sort().join(",");
}
function isSensorRecoveredConstraintError(error) {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return message.includes("23514") || message.includes("environmental_events_event_type_check");
}
async function emitAlertEvents(db, payload, config, nowEpochSeconds) {
  const lowBatteryVoltage = config.lowBatteryVoltage ?? 3.6;
  const lowSignalStrengthDbm = config.lowSignalStrengthDbm ?? -95;
  const events = [];
  if (hasWaterSensorFault(payload)) {
    events.push({
      station_id: payload.device_id,
      event_type: "SENSOR_FAULT",
      severity: "critical",
      message_id: payload.message_id,
      details: { fault_flags: payload.fault_flags, sensor_status: payload.sensor_status },
      timestamp: nowEpochSeconds
    });
  }
  if (readingKind(payload) === "soil" && payload.soil) {
    const flags = Number.isFinite(payload.fault_flags) ? Math.trunc(payload.fault_flags) : 0;
    const currentFaults = soilSensorFaults(payload.soil, flags);
    const currentBySensor = new Map(currentFaults.map((f) => [f.sensor, f]));
    const stateContext = db.getSoilStateContext ? await db.getSoilStateContext(payload.device_id, payload.timestamp).catch(() => ({ previous: null, hasNewer: false })) : { previous: null, hasNewer: false };
    if (!stateContext.hasNewer) {
      const prevFaults = stateContext.previous ? soilSensorFaults(stateContext.previous.soil, stateContext.previous.fault_flags) : [];
      const prevBySensor = new Map(prevFaults.map((f) => [f.sensor, f]));
      const allSensors = /* @__PURE__ */ new Set([...currentBySensor.keys(), ...prevBySensor.keys()]);
      const newlyFaulted = [];
      const recoveredSensors = [];
      const remainingFaults = [];
      for (const sensor of allSensors) {
        const cur = currentBySensor.get(sensor);
        const prev = prevBySensor.get(sensor);
        const curSig = faultSignature(cur);
        const prevSig = faultSignature(prev);
        if (cur && curSig !== prevSig) {
          newlyFaulted.push(cur);
        }
        if (prev && !cur) {
          recoveredSensors.push({ sensor, previous_missing_fields: prev.missing_fields });
        }
        if (cur) {
          remainingFaults.push(cur);
        }
      }
      if (newlyFaulted.length > 0) {
        const thecFault = currentBySensor.get("ES-SM-THEC-01");
        const severity = thecFault && thecFault.missing_fields.length === 3 ? "critical" : "warning";
        events.push({
          station_id: payload.device_id,
          event_type: "SENSOR_FAULT",
          severity,
          message_id: payload.message_id,
          details: {
            transition: stateContext.previous ? "fault_changed_or_entered" : "fault_entered",
            sensors: currentFaults,
            newly_faulted: newlyFaulted,
            recovered_sensors: recoveredSensors,
            fault_flags: flags
          },
          timestamp: nowEpochSeconds
        });
      }
      if (stateContext.previous && recoveredSensors.length > 0) {
        events.push({
          station_id: payload.device_id,
          event_type: "SENSOR_RECOVERED",
          severity: "info",
          message_id: payload.message_id,
          details: {
            transition: remainingFaults.length > 0 ? "partial_recovery" : "recovered",
            recovered_sensors: recoveredSensors,
            remaining_faults: remainingFaults,
            fault_flags: flags
          },
          timestamp: nowEpochSeconds
        });
      }
    }
  }
  if (typeof payload.battery_voltage === "number" && payload.battery_voltage < lowBatteryVoltage) {
    events.push({
      station_id: payload.device_id,
      event_type: "LOW_BATTERY",
      severity: "warning",
      message_id: payload.message_id,
      details: { battery_voltage: payload.battery_voltage, threshold: lowBatteryVoltage },
      timestamp: nowEpochSeconds
    });
  }
  if (typeof payload.signal_strength_dbm === "number" && payload.signal_strength_dbm < lowSignalStrengthDbm) {
    events.push({
      station_id: payload.device_id,
      event_type: "OFFLINE",
      severity: "info",
      message_id: payload.message_id,
      details: { signal_strength_dbm: payload.signal_strength_dbm, threshold: lowSignalStrengthDbm },
      timestamp: nowEpochSeconds
    });
  }
  for (const event of events) {
    try {
      await db.insertEvent(event);
    } catch (error) {
      if (event.event_type === "SENSOR_RECOVERED" && isSensorRecoveredConstraintError(error)) {
        continue;
      }
      throw error;
    }
  }
}
async function ingestTelemetry(request, db, config, nowEpochSeconds = Math.floor(Date.now() / 1e3)) {
  try {
    const payload = request.payload;
    const kind = readingKind(payload);
    if (!hasBaseRequiredFields(payload)) {
      await db.insertAuditLog(auditRow(payload, "missing_field", "required field missing", nowEpochSeconds));
      return { ok: false, error_code: "MISSING_FIELD", message: "required field missing", retryable: false };
    }
    if (payload.contract_version !== config.allowedContractVersion) {
      await db.insertAuditLog(auditRow(payload, "contract_mismatch", "unsupported contract version", nowEpochSeconds));
      return { ok: false, error_code: "MISSING_FIELD", message: "unsupported contract version", retryable: false };
    }
    const headerContractVersion = request.headers["x-contract-version"];
    if (headerContractVersion && headerContractVersion !== payload.contract_version) {
      await db.insertAuditLog(auditRow(payload, "contract_mismatch", "x-contract-version header does not match payload.contract_version", nowEpochSeconds));
      return { ok: false, error_code: "MISSING_FIELD", message: "x-contract-version header does not match payload.contract_version", retryable: false };
    }
    const gatewayToken = request.headers["x-gateway-token"] ?? "";
    const isGatewayTokenAuthorized = Boolean(config.gatewayIngestToken) && timingSafeEqualHex(gatewayToken, config.gatewayIngestToken ?? "");
    if (!isGatewayTokenAuthorized) {
      await db.insertAuditLog(auditRow(payload, "invalid_signature", "gateway token is missing or invalid", nowEpochSeconds));
      return { ok: false, error_code: "INVALID_SIGNATURE", message: "gateway token is missing or invalid", retryable: false };
    }
    if (!await db.isDeviceRegistered(payload.device_id)) {
      await db.insertAuditLog(auditRow(payload, "device_not_registered", "attributed station is not a known, active device", nowEpochSeconds));
      return { ok: false, error_code: "DEVICE_NOT_REGISTERED", message: "attributed station is not a known, active device", retryable: false };
    }
    const isPayloadValid = Math.abs(nowEpochSeconds - payload.timestamp) <= config.maxTimestampDriftSeconds;
    if (!isPayloadValid) {
      await db.insertAuditLog(auditRow(payload, "expired_timestamp", "payload timestamp is outside allowed drift window", nowEpochSeconds));
      return {
        ok: false,
        error_code: "TIMESTAMP_OUT_OF_WINDOW",
        message: "payload timestamp is outside allowed drift window",
        retryable: false
      };
    }
    if (!hasRequiredReadingFields(payload)) {
      await db.insertAuditLog(auditRow(payload, "missing_field", "required reading field missing", nowEpochSeconds));
      return { ok: false, error_code: "MISSING_FIELD", message: "required reading field missing", retryable: false };
    }
    const valuesInRange = kind === "soil" ? soilValuesInRange(payload) : optionalInRange(payload.salinity, 0, 50) && optionalInRange(payload.water_level, -100, 1e3) && optionalInRange(payload.salinity_ppm, 0, 1e5) && optionalInRange(payload.sensor_height_cm, 0, 1e4) && optionalInRange(payload.distance_cm, -100, 1e4) && optionalInRange(payload.ec_ms_cm, 0, 20) && optionalInRange(payload.ec_us_cm, 0, 2e4) && optionalInRange(payload.temperature_c, -10, 80) && optionalInRange(payload.tds_ppm, 0, 1e5) && (typeof payload.battery_voltage !== "number" || inRange(payload.battery_voltage, 2.5, 18)) && optionalInRange(payload.battery_percent, 0, 100) && (typeof payload.signal_strength_dbm !== "number" || inRange(payload.signal_strength_dbm, -130, -30));
    if (!valuesInRange) {
      await db.insertAuditLog(auditRow(payload, "value_out_of_range", "value out of accepted range", nowEpochSeconds));
      return { ok: false, error_code: "VALUE_OUT_OF_RANGE", message: "value out of accepted range", retryable: false };
    }
    const status = kind === "soil" ? await db.insertSoilReading({
      message_id: payload.message_id,
      station_id: payload.device_id,
      air_temp_c: payload.soil?.air_temp_c ?? null,
      air_humidity_pct: payload.soil?.air_humidity_pct ?? null,
      soil_temp_c: payload.soil?.soil_temp_c ?? null,
      soil_moisture_pct: payload.soil?.soil_moisture_pct ?? null,
      soil_ec_ms_cm: payload.soil?.soil_ec_ms_cm ?? null,
      soil_ec_us_cm: payload.soil?.soil_ec_us_cm ?? null,
      soil_salinity: payload.soil?.soil_salinity ?? null,
      soil_tds: payload.soil?.soil_tds ?? null,
      soil_ph: payload.soil?.soil_ph ?? null,
      sequence: payload.sequence ?? null,
      summary_minutes: payload.summary_minutes ?? null,
      crop: payload.crop ?? null,
      fault_flags: payload.fault_flags,
      timestamp: payload.timestamp,
      raw_station_payload: payload.raw_station_payload ?? null
    }) : await db.insertEnvironmental({
      message_id: payload.message_id,
      station_id: payload.device_id,
      salinity: payload.salinity ?? null,
      salinity_ppm: payload.salinity_ppm ?? null,
      water_level: payload.water_level ?? null,
      sensor_height_cm: payload.sensor_height_cm ?? null,
      distance_cm: payload.distance_cm ?? null,
      ec_ms_cm: payload.ec_ms_cm ?? null,
      ec_us_cm: payload.ec_us_cm ?? null,
      temperature_c: payload.temperature_c ?? null,
      tds_ppm: payload.tds_ppm ?? null,
      sequence: payload.sequence ?? null,
      summary_minutes: payload.summary_minutes ?? null,
      fault_flags: payload.fault_flags,
      ec_probe_status: payload.sensor_status.ec_probe,
      ultrasonic_status: payload.sensor_status.ultrasonic,
      timestamp: payload.timestamp,
      raw_station_payload: payload.raw_station_payload ?? null
    });
    if (status === "inserted") {
      try {
        if (typeof payload.battery_voltage === "number" || typeof payload.battery_percent === "number" || typeof payload.signal_strength_dbm === "number") {
          await db.insertHealth({
            station_id: payload.device_id,
            battery_voltage: payload.battery_voltage ?? null,
            battery_percent: payload.battery_percent ?? null,
            signal_strength_dbm: payload.signal_strength_dbm ?? null,
            firmware_version: payload.firmware_version,
            timestamp: payload.timestamp
          });
        }
        await db.touchDeviceSeen(payload.device_id, payload.firmware_version, nowEpochSeconds);
        await emitAlertEvents(db, payload, config, nowEpochSeconds);
        await db.insertAuditLog(auditRow(payload, "accepted", "payload inserted", nowEpochSeconds));
      } catch (sideEffectError) {
        const message = sideEffectError instanceof Error ? sideEffectError.message : "unexpected error";
        await db.insertAuditLog(auditRow(payload, "accepted", `payload inserted; side effect failed: ${message}`, nowEpochSeconds)).catch(() => void 0);
      }
    } else {
      await db.insertAuditLog(auditRow(payload, "duplicate", "duplicate message_id ignored", nowEpochSeconds));
    }
    const ota = await db.getActiveOta(payload.device_id).catch(() => ({ update_available: false }));
    return {
      ok: true,
      status,
      station_id: payload.device_id,
      message_id: payload.message_id,
      server_timestamp: nowEpochSeconds,
      ota
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "unexpected error";
    await db.insertAuditLog({
      message_id: request.payload.message_id ?? "",
      device_id: request.payload.device_id ?? "",
      status: "internal_error",
      reason: message,
      timestamp: nowEpochSeconds
    }).catch(() => void 0);
    return { ok: false, error_code: "INTERNAL_ERROR", message, retryable: true };
  }
}

// src/httpHandler.ts
function valueType(value) {
  return value === null ? "null" : typeof value;
}
function hasOwnField(payload, field) {
  return Object.prototype.hasOwnProperty.call(payload, field);
}
function baseFieldDiagnostic(payload) {
  const payloadIsObject = payload !== null && typeof payload === "object" && !Array.isArray(payload);
  const fields = payloadIsObject ? payload : {};
  const contractVersion = fields.contract_version;
  const deviceId = fields.device_id;
  const messageId = fields.message_id;
  const timestamp = fields.timestamp;
  const firmwareVersion = fields.firmware_version;
  const faultFlags = fields.fault_flags;
  return {
    payload_is_object: payloadIsObject,
    contract_version_present: hasOwnField(fields, "contract_version"),
    contract_version_type: valueType(contractVersion),
    contract_version_nonempty: Boolean(contractVersion),
    device_id_present: hasOwnField(fields, "device_id"),
    device_id_type: valueType(deviceId),
    device_id_nonempty: Boolean(deviceId),
    message_id_present: hasOwnField(fields, "message_id"),
    message_id_type: valueType(messageId),
    message_id_nonempty: Boolean(messageId),
    timestamp_present: hasOwnField(fields, "timestamp"),
    timestamp_type: valueType(timestamp),
    timestamp_finite: typeof timestamp === "number" && Number.isFinite(timestamp),
    firmware_version_present: hasOwnField(fields, "firmware_version"),
    firmware_version_type: valueType(firmwareVersion),
    firmware_version_nonempty: Boolean(firmwareVersion),
    fault_flags_present: hasOwnField(fields, "fault_flags"),
    fault_flags_type: valueType(faultFlags),
    fault_flags_finite: typeof faultFlags === "number" && Number.isFinite(faultFlags)
  };
}
function isBaseFieldFailure(response) {
  return response.status === 400 && response.body.error_code === "MISSING_FIELD" && response.body.message === "required field missing";
}
async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
async function gatewayAuthDiagnostic(receivedContractVersion, receivedToken) {
  return {
    received_contract_version: receivedContractVersion,
    received_token_present: receivedToken.length > 0,
    received_token_length: receivedToken.length,
    received_token_fingerprint: receivedToken.length > 0 ? await sha256Hex(receivedToken) : null
  };
}
function ingestResponseToHttp(result) {
  if (!result.ok) {
    const statusByCode = {
      MISSING_FIELD: 400,
      INVALID_SIGNATURE: 401,
      TIMESTAMP_OUT_OF_WINDOW: 400,
      DEVICE_NOT_REGISTERED: 404,
      VALUE_OUT_OF_RANGE: 400,
      SENSOR_FAULT: 422,
      INTERNAL_ERROR: 500
    };
    return { status: statusByCode[result.error_code], body: { ...result } };
  }
  return { status: 200, body: { ...result } };
}
async function handleIngestRequest(payload, headers, db, config, nowEpochSeconds = Math.floor(Date.now() / 1e3)) {
  const request = {
    headers: {
      "x-contract-version": headers["x-contract-version"] ?? "",
      "x-gateway-token": headers["x-gateway-token"] ?? ""
    },
    payload
  };
  const result = await ingestTelemetry(request, db, config, nowEpochSeconds);
  return ingestResponseToHttp(result);
}
async function handleIngestFromEnv(payload, headers, db, env, nowEpochSeconds = Math.floor(Date.now() / 1e3)) {
  const response = await handleIngestRequest(payload, headers, db, resolveIngestConfig(env), nowEpochSeconds);
  if (env.GATEWAY_INGEST_DIAGNOSTICS === "1" && isBaseFieldFailure(response)) {
    return {
      ...response,
      body: {
        ...response.body,
        base_field_diagnostic: baseFieldDiagnostic(payload)
      }
    };
  }
  if (env.GATEWAY_AUTH_DIAGNOSTICS === "1" && response.status === 401 && response.body.error_code === "INVALID_SIGNATURE") {
    return {
      ...response,
      body: {
        ...response.body,
        auth_diagnostic: await gatewayAuthDiagnostic(
          headers["x-contract-version"] ?? "",
          headers["x-gateway-token"] ?? ""
        )
      }
    };
  }
  return response;
}

// src/supabaseDb.ts
var SupabaseDb = class _SupabaseDb {
  constructor(supabaseUrl, serviceRoleKey) {
    this.supabaseUrl = supabaseUrl;
    this.serviceRoleKey = serviceRoleKey;
  }
  static fromEnv(env = process.env) {
    const url = env.SUPABASE_URL;
    const key = env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) {
      throw new Error("Missing Supabase env vars");
    }
    return new _SupabaseDb(url.replace(/\/$/, ""), key);
  }
  async request(table, method, body, query = "") {
    const headers = {
      apikey: this.serviceRoleKey,
      Authorization: `Bearer ${this.serviceRoleKey}`,
      Accept: "application/json"
    };
    if (body !== void 0) {
      headers["Content-Type"] = "application/json";
    }
    const response = await fetch(`${this.supabaseUrl}/rest/v1/${table}${query}`, {
      method,
      headers,
      body: body === void 0 ? void 0 : JSON.stringify(body)
    });
    return { ok: response.ok, status: response.status, text: await response.text() };
  }
  async isDeviceRegistered(deviceId) {
    const result = await this.request(
      "devices",
      "GET",
      void 0,
      `?device_id=eq.${encodeURIComponent(deviceId)}&select=status&limit=1`
    );
    if (!result.ok) {
      return false;
    }
    const rows = JSON.parse(result.text);
    if (!Array.isArray(rows) || rows.length === 0) {
      return false;
    }
    return !rows[0].status || rows[0].status === "active";
  }
  async insertEnvironmental(row) {
    const result = await this.request("environmental_readings", "POST", {
      message_id: row.message_id,
      station_id: row.station_id,
      salinity: row.salinity,
      salinity_ppm: row.salinity_ppm,
      water_level: row.water_level,
      sensor_height_cm: row.sensor_height_cm,
      distance_cm: row.distance_cm,
      ec_ms_cm: row.ec_ms_cm,
      // Public/Admin reading repositories use the water-qualified columns.
      // Keep these canonical projections in step with the ingest contract's
      // shorter firmware names; otherwise accepted EC/temperature disappear
      // from the authoritative Admin read model.
      water_ec_ms_cm: row.ec_ms_cm,
      ec_us_cm: row.ec_us_cm,
      temperature_c: row.temperature_c,
      water_temp_c: row.temperature_c,
      tds_ppm: row.tds_ppm,
      sequence: row.sequence,
      summary_minutes: row.summary_minutes,
      fault_flags: row.fault_flags,
      ec_probe_status: row.ec_probe_status,
      ultrasonic_status: row.ultrasonic_status,
      timestamp: new Date(row.timestamp * 1e3).toISOString(),
      raw_station_payload: row.raw_station_payload
    });
    if (result.ok) {
      return "inserted";
    }
    if (result.status === 409 || result.text.includes("duplicate") || result.text.includes("23505")) {
      return "duplicate_ignored";
    }
    throw new Error(result.text || `insert failed with status ${result.status}`);
  }
  async insertSoilReading(row) {
    const result = await this.request("soil_readings", "POST", {
      message_id: row.message_id,
      station_id: row.station_id,
      air_temp_c: row.air_temp_c,
      air_humidity_pct: row.air_humidity_pct,
      soil_temp_c: row.soil_temp_c,
      soil_moisture_pct: row.soil_moisture_pct,
      soil_ec_ms_cm: row.soil_ec_ms_cm,
      soil_ec_us_cm: row.soil_ec_us_cm,
      soil_salinity: row.soil_salinity,
      soil_tds: row.soil_tds,
      soil_ph: row.soil_ph,
      sequence: row.sequence,
      summary_minutes: row.summary_minutes,
      crop: row.crop,
      fault_flags: row.fault_flags,
      timestamp: new Date(row.timestamp * 1e3).toISOString(),
      raw_station_payload: row.raw_station_payload
    });
    if (result.ok) {
      return "inserted";
    }
    if (result.status === 409 || result.text.includes("duplicate") || result.text.includes("23505")) {
      return "duplicate_ignored";
    }
    throw new Error(result.text || `insert failed with status ${result.status}`);
  }
  async insertEvent(row) {
    const result = await this.request("environmental_events", "POST", {
      station_id: row.station_id,
      event_type: row.event_type,
      severity: row.severity,
      message_id: row.message_id,
      details: row.details ?? {},
      timestamp: new Date(row.timestamp * 1e3).toISOString()
    });
    if (!result.ok) {
      throw new Error(result.text || `event insert failed with status ${result.status}`);
    }
  }
  async getLatestEvent(stationId, eventType) {
    const result = await this.request(
      "environmental_events",
      "GET",
      void 0,
      `?station_id=eq.${encodeURIComponent(stationId)}&event_type=eq.${encodeURIComponent(eventType)}&select=timestamp,details&order=timestamp.desc&limit=1`
    );
    if (!result.ok) {
      return null;
    }
    const rows = JSON.parse(result.text);
    if (!Array.isArray(rows) || rows.length === 0 || !rows[0].timestamp) {
      return null;
    }
    const ms = Date.parse(rows[0].timestamp);
    if (!Number.isFinite(ms)) {
      return null;
    }
    return {
      timestamp: Math.floor(ms / 1e3),
      details: rows[0].details
    };
  }
  async getSoilStateContext(stationId, readingTimestamp) {
    const iso = new Date(readingTimestamp * 1e3).toISOString();
    const [prevRes, newerRes] = await Promise.all([
      this.request(
        "soil_readings",
        "GET",
        void 0,
        `?station_id=eq.${encodeURIComponent(stationId)}&timestamp=lt.${encodeURIComponent(iso)}&select=timestamp,fault_flags,air_temp_c,air_humidity_pct,soil_temp_c,soil_moisture_pct,soil_ec_ms_cm,soil_ph&order=timestamp.desc&limit=1`
      ),
      this.request(
        "soil_readings",
        "GET",
        void 0,
        `?station_id=eq.${encodeURIComponent(stationId)}&timestamp=gt.${encodeURIComponent(iso)}&select=timestamp&limit=1`
      )
    ]);
    const newerRows = newerRes.ok ? JSON.parse(newerRes.text) : [];
    const hasNewer = Array.isArray(newerRows) && newerRows.length > 0;
    if (!prevRes.ok) {
      return { previous: null, hasNewer };
    }
    const prevRows = JSON.parse(prevRes.text);
    const latest = Array.isArray(prevRows) ? prevRows[0] : void 0;
    if (!latest?.timestamp) {
      return { previous: null, hasNewer };
    }
    const ms = Date.parse(latest.timestamp);
    if (!Number.isFinite(ms)) {
      return { previous: null, hasNewer };
    }
    return {
      previous: {
        timestamp: Math.floor(ms / 1e3),
        fault_flags: Number.isFinite(latest.fault_flags) ? Number(latest.fault_flags) : 0,
        soil: {
          air_temp_c: latest.air_temp_c ?? null,
          air_humidity_pct: latest.air_humidity_pct ?? null,
          soil_temp_c: latest.soil_temp_c ?? null,
          soil_moisture_pct: latest.soil_moisture_pct ?? null,
          soil_ec_ms_cm: latest.soil_ec_ms_cm ?? null,
          soil_ph: latest.soil_ph ?? null
        }
      },
      hasNewer
    };
  }
  async insertAuditLog(row) {
    await this.request("ingestion_audit_logs", "POST", {
      message_id: row.message_id,
      device_id: row.device_id,
      status: row.status,
      reason: row.reason,
      timestamp: new Date(row.timestamp * 1e3).toISOString()
    }).catch(() => void 0);
  }
  async insertHealth(row) {
    const result = await this.request("station_health_logs", "POST", {
      station_id: row.station_id,
      battery_voltage: row.battery_voltage,
      battery_percent: row.battery_percent,
      signal_strength_dbm: row.signal_strength_dbm,
      firmware_version: row.firmware_version,
      timestamp: new Date(row.timestamp * 1e3).toISOString()
    });
    if (!result.ok) {
      throw new Error(result.text || `health insert failed with status ${result.status}`);
    }
  }
  async touchDeviceSeen(deviceId, firmwareVersion, seenAt) {
    await this.request(
      "devices",
      "PATCH",
      { last_seen_at: new Date(seenAt * 1e3).toISOString(), firmware_version: firmwareVersion },
      `?device_id=eq.${encodeURIComponent(deviceId)}`
    ).catch(() => void 0);
  }
  async getActiveOta(deviceId) {
    const result = await this.request(
      "firmware_updates",
      "GET",
      void 0,
      `?device_id=eq.${encodeURIComponent(deviceId)}&active=eq.true&select=target_version,binary_url,sha256,size_bytes&limit=1`
    );
    if (!result.ok) {
      return { update_available: false };
    }
    const rows = JSON.parse(result.text);
    if (!Array.isArray(rows) || rows.length === 0) {
      return { update_available: false };
    }
    return {
      update_available: true,
      target_version: rows[0].target_version,
      binary_url: rows[0].binary_url,
      sha256: rows[0].sha256,
      size_bytes: rows[0].size_bytes
    };
  }
};

// src/edgeEntry.ts
async function processIngestHttp(payload, headers, env, nowEpochSeconds = Math.floor(Date.now() / 1e3)) {
  const db = SupabaseDb.fromEnv(env);
  return handleIngestFromEnv(payload, headers, db, env, nowEpochSeconds);
}
export {
  processIngestHttp
};
