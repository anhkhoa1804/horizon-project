
export type WaterMeasurementField =
  | "salinity"
  | "water_level"
  | "water_ec_ms_cm"
  | "water_temp_c";

export type SoilMeasurementField =
  | "air_temp_c"
  | "air_humidity_pct"
  | "soil_temp_c"
  | "soil_moisture_pct"
  | "soil_ec_ms_cm"
  | "soil_ph";

type ReadingRow = Record<string, unknown>;

export function finiteNumber(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

function hasFaultBit(row: ReadingRow, bit: number): boolean {
  const flags = finiteNumber(row.fault_flags);

  return flags !== null &&
    (Math.trunc(flags) & bit) !== 0;
}

/**
 * A packet containing several numeric environmental readings that are
 * all exactly zero is treated as a likely sensor/power failure.
 *
 * A single zero is NOT enough to reject a packet: water level and
 * soil moisture can legitimately be zero.
 */
function isAllZeroPacket(
  row: ReadingRow,
  fields: readonly string[],
): boolean {
  const values = fields
    .map((field) => finiteNumber(row[field]))
    .filter((value): value is number => value !== null);

  return values.length >= 3 && values.every((value) => value === 0);
}

const WATER_FIELDS = [
  "salinity",
  "water_level",
  "water_ec_ms_cm",
  "water_temp_c",
] as const;

const SOIL_FIELDS = [
  "air_temp_c",
  "air_humidity_pct",
  "soil_temp_c",
  "soil_moisture_pct",
  "soil_ec_ms_cm",
  "soil_ph",
] as const;

export function waterMeasurementValue(
  row: ReadingRow,
  field: WaterMeasurementField,
): number | null {
  const value = finiteNumber(row[field]);

  if (value === null) return null;

  if (isAllZeroPacket(row, WATER_FIELDS)) return null;

  // EC probe: bit 0. Ultrasonic: bit 1.
  const faultBit = field === "water_level" ? 2 : 1;

  if (hasFaultBit(row, faultBit)) return null;

  const sensorStatus =
    field === "water_level"
      ? row.ultrasonic_status
      : row.ec_probe_status;

  if (sensorStatus === "fault") return null;

  // An exact zero EC or water temperature is treated as a failed
  // probe reading in this pilot, not as a valid environmental value.
  if (
    (field === "water_ec_ms_cm" || field === "water_temp_c") &&
    value === 0
  ) {
    return null;
  }

  // Salinity = 0 can be genuine freshwater. However, if the same
  // EC probe reports exactly zero conductivity, treat its salinity
  // register as unreliable too.
  if (
    field === "salinity" &&
    finiteNumber(row.water_ec_ms_cm ?? row.ec_ms_cm) === 0
  ) {
    return null;
  }

  // water_level = 0 is deliberately preserved when the ultrasonic
  // sensor reports no fault.
  return value;
}

const SOIL_FAULT_BITS: Record<SoilMeasurementField, number> = {
  air_temp_c: 1,
  air_humidity_pct: 2,
  soil_temp_c: 4,
  soil_moisture_pct: 8,
  soil_ec_ms_cm: 16,
  soil_ph: 128,
};

export function soilMeasurementValue(
  row: ReadingRow,
  field: SoilMeasurementField,
): number | null {
  const value = finiteNumber(row[field]);

  if (value === null) return null;

  if (isAllZeroPacket(row, SOIL_FIELDS)) return null;

  if (hasFaultBit(row, SOIL_FAULT_BITS[field])) return null;

  // In the Cồn Hô pilot, exact zero from these channels is treated
  // as a sensor failure/sentinel. Soil moisture is excluded because
  // a value of 0% can be a genuine dry-soil observation.
  const zeroIsInvalid =
    field !== "soil_moisture_pct";

  if (zeroIsInvalid && value === 0) return null;

  return value;
}
