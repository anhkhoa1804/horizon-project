"use client";

import { useEffect, useMemo, useState } from "react";
import { useLiveObservatory } from "./use-live-observatory";
import { fieldQuality } from "@/lib/monitoring/soilFaults";
import { LiveSignalIndicator, LiveSignalContext } from "./live-signal-indicator";
import { DangerHeatmap } from "./danger-heatmap";
import type { PublicRealtimeConfig } from "@/lib/monitoring/publicRealtime";
import { Check, CircleAlert, CircleHelp, Clock, CloudRain, Droplets, Eye, OctagonAlert, Sprout, Thermometer, TriangleAlert, Waves, WifiOff, Wind, Wrench, Zap } from "lucide-react";
import { MapStation, StationNetworkMap } from "@/components/dashboard/station-network-map";
import { ObservationLog } from "@/components/monitoring/observation-log";
import type { ExternalWeather } from "@/lib/external/weather";
import { useDict, useLocale } from "@/lib/i18n/client";
import type { Dictionary } from "@/lib/i18n/vi";
import { buildSignalGroups, type SignalGroup } from "@/lib/monitoring/signals";
import { contextLine, type ContextMetricKey } from "@/lib/monitoring/context";
import { mergeWeather24hSeries, weatherHistoryToObservationSeries } from "@/lib/monitoring/weatherSeries";
import { ThresholdTable } from "@/components/monitoring/threshold-table";
import { resolveSeverity, type ThresholdRow, type SoilWaterModel } from "@/lib/monitoring/thresholdTypes";
import { STATION_COORDS } from "@/lib/geo";
import type { PilotStationId } from "@/lib/publicStations";
import { statusFor, worstStatus, STATUS_SURFACE, type MetricStatus } from "@/lib/monitoring/status";
import type { DisplayTone } from "@/lib/monitoring/assessment";
import { regionVerdict, toMetricStatus, verdictFor, type MetricVerdict } from "@/lib/monitoring/displayStatus";
import type { DisplayKey } from "@/lib/monitoring/assessment";
import { LoadingFigure, ObservatoryLoadingContext, useObservatoryLoading } from "@/components/monitoring/loading-context";
import { DataScopeSection } from "@/components/monitoring/data-scope-section";
import { useNowMs } from "@/lib/monitoring/useNowMs";
import { relativeTime } from "@/components/ui/status-indicator";
import { cn } from "@/lib/utils";
import type {
  ObservationSeries,
  ObservatoryMetric,
  ObservatoryViewModel,
} from "@/lib/monitoring/types";

// ---------------------------------------------------------------------------
// The Bento — one square base cell, two explicit arrangements
// ---------------------------------------------------------------------------

/**
 * PROVENANCE IS NO LONGER MARKED ON THE VALUE.
 *
 * Every figure used to carry a superscript — `*` for an external source, `~`
 * for demo — plus a visually-hidden sentence explaining it, plus a notice
 * above the Bento explaining both. The owner's call is that the markers cost
 * the canvas more than they bought: chrome hanging off numbers whose whole
 * job is to be read at a glance.
 *
 * What remains: demo mode still says so, once, in the badge beside the page
 * title. That is the fact a reader must have. Which particular cell is
 * regional rather than local is documented on Home's chapters and in
 * docs/ASSET-SOURCES.md — not as a caption on every number.
 *
 * The model still carries each value's `DataOrigin`; only its rendering
 * here is gone.
 */

/**
 * THE OBSERVATORY BENTO.
 *
 * Ten boxes on an explicit grid — not derived from content length,
 * companion count, or data availability. The grid IS the design.
 *
 * ONE BASE CELL, THREE ARRANGEMENTS.
 *
 * The rule that makes this read as one instrument is that every region is an
 * INTEGER MULTIPLE of a square base cell, at every width. What changes
 * between breakpoints is how many columns the canvas has, and how many units
 * a region buys — never whether it is a whole number of them.
 *
 *            columns x rows      base cell @ the breakpoint's low end
 *   <md          4 x 21          ~81px  (390)
 *   md           4 x 10          ~167px (768)
 *   lg           6 x 4           ~148px (1024)
 *
 *   region      <md          md          lg
 *   BOX 0       4x2          4x1         2x1   primary: salinity + level
 *   BOX 1       4x4          4x2         3x2   the chart
 *   BOX 2       4x3          4x2         2x2   the map
 *   BOX 3       4x2          4x1         2x1   infrastructure
 *   BOX 4-7     2x2 each     1x1 each    1x1 each   regional context
 *   WATER       4x2          4x1          2x1
 *   SOIL        4x4          4x2          4x1 (four zones)
 *
 * Each of the three is a complete, non-overlapping tiling (there is a test
 * that proves it for all three). `aspect-[4/21]` / `aspect-[2/5]` /
 * `aspect-[3/2]` on the container is what makes the base cell square at any
 * width without measuring anything in JS — the ratio is columns : rows.
 *
 * WHY THE ROW COUNT CHANGES BETWEEN <md AND md. A base cell is ~81px at 390
 * and ~167px at 768, but a header plus two numerals needs an absolute
 * ~110px whatever the viewport is. So Box 0 buys two units of height at 390
 * and one at 768 — the same physical box, expressed in the unit available.
 * Giving it one unit everywhere left it 80px tall at 390 with its numerals
 * clipped; giving it two everywhere left it 342px tall at 768 holding two
 * numbers.
 *
 * THE CONTEXT CELLS: 1x4 FROM md UP, 2x2 BELOW IT. They are four readings of
 * the same kind and must always read as four EQUAL instruments — what changes
 * is only how many base cells each is made of.
 *
 * At md and above one unit is 148-193px, which comfortably holds an icon, a
 * label, a value and its interpretation, so the four sit in one row:
 * TEMPERATURE | HUMIDITY | WIND | RAIN.
 *
 * At 390 one unit is ~81px. A 1x4 row there forced 9px labels that wrapped
 * mid-word and left no room for the interpretation line at all — the row was
 * intact and the cells were unreadable. Two units square gives them 171px,
 * which is the same physical size md gets from one unit. Readability wins
 * over arrangement purity; the four stay equal either way.
 *
 * STATUS BELONGS TO THE REGION, NOT THE VALUE. Each box resolves ONE status
 * (worstStatus across whatever it holds) and tints its whole surface. The
 * previous build tinted each value separately inside a neutral parent,
 * which produced small coloured cards nested in white ones — two answers to
 * "is this fine?" in the same box, and a wall of rounded cards rather than
 * one canvas. Untinted boxes are plain white; the status boxes are the only
 * ones that carry colour.
 *
 * The fourth desktop row restores the field measurements as two grouped
 * domains: a 2×1 water surface and a 4×1 soil surface. On mobile the soil
 * surface uses a readable 2×2 internal arrangement rather than four tiny
 * cards.
 */

type ToneStatus = MetricStatus & { labelKey?: DisplayKey; tone?: DisplayTone; strength?: number };

const STATUS_LABEL: Record<MetricStatus["level"], keyof Dictionary["alerts"]> = {
  ok: "normal",
  watch: "warning",
  warn: "warning",
  critical: "critical",
};

/** One glyph per severity so status never rests on colour alone (word + glyph + tint). */
const STATUS_ICON: Record<MetricStatus["level"], typeof Check> = {
  ok: Check,
  watch: Eye,
  warn: TriangleAlert,
  critical: OctagonAlert,
};

const GRAY_REASON_ICON: Partial<Record<DisplayKey, typeof Check>> = {
  sensorFault: Wrench,
  stale: Clock,
  offline: WifiOff,
  suspect: CircleAlert,
  unknownFreshness: CircleHelp,
  unknownQuality: CircleHelp,
};

/** Reasons worth printing under a single reading (the data itself is the problem). */
const PER_READING_REASONS: ReadonlySet<DisplayKey> = new Set<DisplayKey>(["stale", "offline", "unknownFreshness", "sensorFault", "suspect", "unknownQuality"]);

const WEATHER_REFRESH_MS = 15 * 60 * 1000;

/** A box's surface: its own status tint, or plain white.
 *
 * The untinted boxes used to be a near-transparent grey wash so the page's
 * atmosphere showed through them. Against the strengthened status tints that
 * read as two greys and a colour rather than as one set of cards, so the
 * neutral boxes are now the surface white the rest of the product uses. The
 * status boxes are still the only coloured things on the canvas. */
function regionSurface(status: MetricStatus | null): string {
  return status ? STATUS_SURFACE[status.level] : "bg-surface";
}

/**
 * One measurement inside a box. Deliberately carries NO surface of its own —
 * the region it sits in owns the status colour. This is just a label and a
 * number.
 */
const VALUE_SIZE = {
  /* Primary — salinity and water level. Stepped back down from 60px: at that
     size they dominated a canvas whose other figures are just as real, and
     the owner's read was that the box had gone from confident to loud. */
  primary: "text-3xl md:text-4xl xl:text-5xl",
  /* Device health, and regional context. One tier, because they are the same
     kind of reading: supporting figures that should be comfortably legible
     rather than ranked against each other. The context cells were a step
     below this and read as an afterthought at the sizes their cells allow. */
  secondary: "text-3xl md:text-4xl",
  context: "text-3xl md:text-4xl",
} as const;

function Value({
  label,
  metric,
  dict,
  size = "secondary",
  note,
}: {
  label: string;
  metric: ObservatoryMetric | null | undefined;
  dict: Dictionary;
  size?: keyof typeof VALUE_SIZE;
  /** Optional one-line state derived from a defined band — never invented. */
  note?: string | null;
}) {
  const hasValue = !!metric && metric.value !== null;
  const loading = useObservatoryLoading();
  if (loading) {
    return (
      <div className="min-w-0">
        <p className="whitespace-nowrap text-xs font-medium uppercase tracking-[0.1em] text-foreground-subtle">{label}</p>
        <p className={cn("mt-1 leading-none", VALUE_SIZE[size])}><LoadingFigure /></p>
      </div>
    );
  }
  return (
    <div className="min-w-0">
      <p className="whitespace-nowrap text-xs font-medium uppercase tracking-[0.1em] text-foreground-subtle">{label}</p>
      <p
        className={cn(
          "mt-1 font-medium tabular-nums leading-none tracking-tight [font-family:var(--font-data)]",
          VALUE_SIZE[size],
          // Always plain foreground, never the status hue.
          //
          // The region behind this now carries a genuinely strong status tint,
          // and amber numerals on an amber surface is the one combination that
          // gets worse the better the status colour works. Contrast belongs to
          // the value; colour belongs to the surface. This also stops a reader
          // having to decode two encodings of the same fact.
          hasValue ? undefined : "text-foreground-subtle",
        )}
      >
        {hasValue ? (
          <>
            {metric!.value}
            {metric!.unit ? (
              <span className="ml-1 text-[0.4em] font-normal text-foreground-muted [font-family:inherit]">
                {metric!.unit}
              </span>
            ) : null}
          </>
        ) : (
          "—"
        )}
      </p>
      {hasValue ? (
        note ? <p className="mt-1.5 truncate text-[11px] text-foreground-subtle">{note}</p> : null
      ) : (
        <p className="mt-1.5 truncate text-[11px] text-foreground-subtle">{dict.common.noData}</p>
      )}
    </div>
  );
}

/**
 * The value half of a context cell.
 *
 * A context cell states its label in its HEADER — same as every other box in
 * the grid — so unlike `Value` this renders the number alone. The two used to
 * share one component, which meant a weather cell printed an icon, then a
 * label, then another label, then the number: three stacked lines for one
 * figure, and the reason the four of them read as a different species of card
 * from the boxes around them.
 */
function ContextValue({
  metric,
  dict,
  note,
}: {
  metric: ObservatoryMetric | null | undefined;
  dict: Dictionary;
  /**
   * A published-classification phrase, or null. Two of the four regional
   * readings have one; temperature and humidity deliberately do not, because
   * every official index that would judge them is a function of both
   * together. See lib/monitoring/context.ts.
   *
   * Shown at every width: the context cells are 2x2 units below md, which
   * gives them 171px at 390 — enough for the line without shrinking anything.
   */
  note?: string | null;
}) {
  const hasValue = !!metric && metric.value !== null;
  const loading = useObservatoryLoading();
  if (loading) return <div className="min-w-0"><p className={cn("leading-none", VALUE_SIZE.context)}><LoadingFigure /></p></div>;
  return (
    <div className="min-w-0">
    <p
      className={cn(
        "font-medium tabular-nums leading-none tracking-tight [font-family:var(--font-data)]",
        VALUE_SIZE.context,
        hasValue ? undefined : "text-foreground-subtle",
      )}
    >
      {hasValue ? (
        <>
          {metric!.value}
          {metric!.unit ? (
            <span className="ml-0.5 text-[0.4em] font-normal text-foreground-muted [font-family:inherit]">
              {metric!.unit}
            </span>
          ) : null}
        </>
      ) : (
        "—"
      )}
    </p>
    {hasValue ? (
      note ? <p className="mt-1.5 truncate text-[11px] text-foreground-subtle">{note}</p> : null
    ) : (
      <p className="mt-1.5 truncate text-[11px] text-foreground-subtle">{dict.common.noData}</p>
    )}
    </div>
  );
}

/**
 * A region's header: what the region is, and — immediately after it, on the
 * same line — what state it is in.
 *
 * The status word has now been in three places. It began on its own line
 * below the values, which gave every status-bearing box a third horizontal
 * band and made the word read as a caption floating under the numbers. It
 * then moved to the far right of the title row, which fixed the band but
 * split the statement across ~300px of empty space: at a glance the eye read
 * "QUAN TRẮC" and "CẢNH BÁO" as two separate labels that happened to share a
 * row. Set directly after the title with a separator, they read as one
 * phrase — QUAN TRẮC · CẢNH BÁO — which is what it is.
 *
 * The word is plain foreground, never the status hue: it sits ON the status
 * surface, where same-hue text gives back exactly the contrast the strong
 * tint just bought. Colour is the at-a-glance signal; the word is the
 * accessible, non-colour-dependent one.
 */
function RegionHeader({
  icon: Icon,
  title,
  status,
  grayReason = null,
  dict,
}: {
  icon: typeof Waves;
  title: string;
  status: ToneStatus | null;
  /** Why the region is neutral when that is a data problem (old data, sensor fault ...). */
  grayReason?: DisplayKey | null;
  dict: Dictionary;
}) {
  // Assessed statuses name their own reason; demo/device statuses fall back to the alert word.
  const statusText = status ? (status.labelKey ? dict.assessment[status.labelKey] : dict.alerts[STATUS_LABEL[status.level]]) : null;
  const loading = useObservatoryLoading();
  if (loading) { status = null; grayReason = null; }
  const StatusIcon = status ? STATUS_ICON[status.level] : null;
  const GrayIcon = grayReason ? (GRAY_REASON_ICON[grayReason] ?? CircleHelp) : null;
  const isFault = grayReason === "sensorFault";
  return (
    <div className="region-heading flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-foreground-muted">
      <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
      <span className="region-heading-title text-[11px] font-medium uppercase tracking-[0.06em]">{title}</span><LiveSignalIndicator />
      {status ? (
        <>
          <span aria-hidden className="shrink-0 text-[11px] opacity-50">
            ·
          </span>
          {StatusIcon ? <StatusIcon className={cn("h-3 w-3 shrink-0", status.tone === "white" && "text-foreground-subtle")} aria-hidden /> : null}
          <span
            title={`${statusText} · ${dict.monitoring.statusBasis[status.basis]}`}
            aria-label={`${statusText} · ${dict.monitoring.statusBasis[status.basis]}`}
            className={cn(
              "region-heading-status text-[10px] font-medium leading-tight",
              status.tone === "white" ? "text-foreground-subtle" : "text-foreground",
            )}
          >
            {statusText}
          </span>
        </>
      ) : grayReason ? (
        <>
          <span aria-hidden className="shrink-0 text-[11px] opacity-50">
            ·
          </span>
          {GrayIcon ? <GrayIcon className={cn("h-3 w-3 shrink-0", isFault ? "text-[var(--h-fault)]" : "text-foreground-subtle")} aria-hidden /> : null}
          <span
            data-gray-reason={grayReason}
            className={cn(
              "region-heading-status text-[10px] font-medium leading-tight",
              isFault ? "text-[var(--h-fault)]" : "text-foreground-subtle",
            )}
          >
            {dict.assessment[grayReason]}
          </span>
        </>
      ) : null}
    </div>
  );
}

/**
 * ONE component for every single-figure card — the four regional weather readings AND the two soil
 * signals (bulk EC, soil temperature). Same header grammar (icon, label, status word + glyph when a
 * registry status exists), same value block, same padding and surface rules, so the six can never
 * drift apart. Status tints the surface only when the threshold registry gives one; otherwise the card
 * keeps its domain tint and shows no status word.
 */
function MetricCell({
  icon: Icon,
  label,
  metric,
  dict,
  status = null,
  external = false,
  tone,
  placement,
  note,
}: {
  icon: typeof Waves;
  label: string;
  metric: ObservatoryMetric | null | undefined;
  dict: Dictionary;
  status?: MetricStatus | null;
  external?: boolean;
  tone: string;
  placement: string;
  note?: string | null;
}) {
  return (
    <div data-status={status?.level ?? "none"} data-tone={(status as ToneStatus | null | undefined)?.tone} data-strength={(status as ToneStatus | null | undefined)?.strength} className={cn("status-card rounded-xl border border-border", "flex flex-col justify-between p-[var(--bento-pad)]", "gap-1", status ? regionSurface(status) : tone, placement)}>
      <div className="flex min-w-0 items-start gap-1.5 text-foreground-subtle">
        <Icon className="h-3.5 w-3.5 shrink-0 translate-y-px" aria-hidden />
        <span className="min-w-0 text-[11px] font-semibold uppercase leading-[1.3] tracking-[0.1em]">{label}</span>
        <LiveSignalIndicator external={external} />
      </div>
      {status ? (
        <p className="flex items-center gap-1 text-[10px] font-medium text-foreground">
          {(() => { const StatusIcon = STATUS_ICON[status.level]; return <StatusIcon className="h-3 w-3 shrink-0" aria-hidden />; })()}
          <span title={dict.monitoring.statusBasis[status.basis]}>{dict.alerts[STATUS_LABEL[status.level]]}</span>
        </p>
      ) : null}
      <ContextValue metric={metric} dict={dict} note={note} />
    </div>
  );
}

/**
 * A 2x1 soil card: two readings under one header, one status for the card.
 * Status comes only from the threshold registry (worst of the two); a reading without a
 * registry band stays neutral. Stale values keep their number but are labelled; a missing
 * value shows an em dash and "no data", never zero.
 */
function SoilPairCard({
  icon: Icon,
  title,
  readings,
  status,
  grayReason = null,
  dict,
  placement,
  testId,
}: {
  icon: typeof Waves;
  title: string;
  readings: { label: string; metric: ObservatoryMetric | null | undefined; status: MetricStatus | null; reason?: DisplayKey | null; fault?: boolean }[];
  status: ToneStatus | null;
  grayReason?: DisplayKey | null;
  dict: Dictionary;
  placement: string;
  testId: string;
}) {
  const loading = useObservatoryLoading();
  const nowMs = useNowMs();
  const locale = useLocale();
  return (
    <div
      data-testid={testId}
      data-status={status?.level ?? "none"} data-tone={(status as ToneStatus | null | undefined)?.tone} data-strength={(status as ToneStatus | null | undefined)?.strength}
      className={cn("status-card rounded-xl border border-border", "flex flex-col justify-between gap-2 p-[var(--bento-pad)]", status ? regionSurface(status) : "bg-[var(--h-domain-soil)]", placement)}
    >
      <RegionHeader icon={Icon} title={title} status={status} grayReason={grayReason} dict={dict} />
      <div className="grid grid-cols-2 gap-x-6 md:gap-x-10">
        {readings.map((r, i) => {
          const has = !!r.metric && r.metric.value !== null;
          if (loading) {
            return (
              <div key={r.label} className="min-w-0">
                <p className="truncate text-[11px] font-semibold uppercase leading-[1.3] tracking-[0.08em] text-foreground-subtle">{r.label}</p>
                <p className="status-value mt-1.5 leading-none text-3xl md:text-4xl"><LoadingFigure /></p>
              </div>
            );
          }
          const stale = has && r.metric!.provenance.origin === "historical";
          return (
            <div key={r.label} className="min-w-0" data-status={r.status?.level ?? "none"}>
              <p className="truncate text-[11px] font-semibold uppercase leading-[1.3] tracking-[0.08em] text-foreground-subtle">{r.label}</p>
              <p className={cn("status-value mt-1.5 font-medium tabular-nums leading-none tracking-tight [font-family:var(--font-data)] text-3xl md:text-4xl", has ? undefined : "text-foreground-subtle")}>
                {has ? (
                  <>
                    {r.metric!.value}
                    {r.metric!.unit ? <span className="ml-1 text-[0.4em] font-normal text-foreground-muted [font-family:inherit]">{r.metric!.unit}</span> : null}
                  </>
                ) : "—"}
              </p>
              <p className="mt-1.5 truncate text-[11px] text-foreground-subtle">
                {(() => {
                  if (!has) return r.fault || r.reason === "sensorFault" ? dict.assessment.sensorFault : dict.common.noData;
                  const reason = r.reason && PER_READING_REASONS.has(r.reason) ? dict.assessment[r.reason] : stale ? dict.freshness.stale : null;
                  // Old data says HOW old ("Dữ liệu cũ · 1 ngày trước"), so a reader can judge it rather than guess.
                  const old = r.reason === "stale" || r.reason === "offline" || (!r.reason && stale);
                  const at = r.metric!.provenance.observedAt;
                  return reason && old && at && nowMs !== null ? `${reason} · ${relativeTime(at, locale)}` : reason;
                })()}
              </p>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ObservatoryBento({
  groups,
  dict,
  isDemo,
  salinityThreshold,
  thresholds,
  series,
  mapStations,
}: {
  groups: SignalGroup[];
  dict: Dictionary;
  isDemo: boolean;
  salinityThreshold: { warningLevel: number; criticalLevel: number } | null;
  thresholds: ThresholdRow[];
  series: ObservatoryViewModel["series"];
  mapStations: MapStation[];
}) {
  const water = groups.find((g) => g.domain === "water");
  const soil = groups.find((g) => g.domain === "soil");
  const context = groups.find((g) => g.domain === "context");

  const status = (metric: ObservatoryMetric | null | undefined) =>
    metric
      ? statusFor(metric.labelKey, metric.value !== null ? Number(metric.value) : null, {
          salinity: salinityThreshold,
          isDemo,
        })
      : null;

  // Four independent layers (freshness, quality, threshold, history) are combined in
  // lib/monitoring/displayStatus.ts. Before the browser knows the time (first render) nothing
  // is coloured: guessing freshness would be the very claim this layer exists to avoid.
  const nowMs = useNowMs();
  const soilFault = (quantity: string) => !isDemo && fieldQuality(quantity, soil?.station?.faultFlags ?? null) === "error";
  const verdictOf = (metric: ObservatoryMetric | null | undefined, quantity: string, group: SignalGroup | undefined): MetricVerdict | null =>
    isDemo ? null : verdictFor(metric, quantity, { rows: thresholds, nowMs, stationQuality: group?.station?.quality ?? null, faultFlags: group?.station?.faultFlags ?? null, probeStatus: group?.station?.probeStatus ?? null, series: series["24h"]?.points, history: series.year?.points ?? series["30d"]?.points });
  const advisoryStatus = (metric: ObservatoryMetric | null | undefined, quantity: string, group?: SignalGroup): MetricStatus | null =>
    toMetricStatus(verdictOf(metric, quantity, group));

  const salinity = water?.primary;
  const waterLevel = water?.secondary[0];
  const soilMoisture = soil?.primary;
  const soilPh = soil?.secondary.find((m) => m.labelKey === "ph");
  const contextMetric = (key: string) => context?.secondary.find((m) => m.labelKey === key);
  // The two soil signals not already in the Soil box (moisture + pH): bulk
  // EC and soil temperature, both from the ES-SM-THEC-01 probe. `secondary`
  // of the soil group holds soil-domain metrics only; air temperature lives
  // in its own group, so "temperature" here cannot be the SHT30.
  const soilEc = soil?.secondary.find((m) => m.labelKey === "ec");
  const soilTemp = soil?.secondary.find((m) => m.labelKey === "temperature");

  // One status per region — see the note above ObservatoryBento.
  const waterRegion = regionVerdict([verdictOf(salinity, "water_salinity", water), verdictOf(waterLevel, "water_level", water)]);
  const primaryStatus = isDemo ? worstStatus([status(salinity), status(waterLevel)]) : waterRegion.status;
  const primaryGrayReason = isDemo ? null : waterRegion.grayReason;
  // Colour comes ONLY from the threshold registry (OPERATIONAL / SITE_VALIDATED
  // rows). No band is seeded for bulk EC or soil temperature (docs/
  // SCIENTIFIC_REFERENCES.md: bulk EC is not ECe; no sourced single-variable
  // alarm for probe-depth temperature), so until someone configures one these
  // stay neutral and say so, rather than borrowing a band that does not apply.
  const soilConditionsRegion = regionVerdict([verdictOf(soilMoisture, "soil_moisture", soil), verdictOf(soilTemp, "soil_temp", soil)]);
  const soilChemistryRegion = regionVerdict([verdictOf(soilEc, "soil_ec_bulk", soil), verdictOf(soilPh, "soil_ph", soil)]);

  // Every cell, without exception: same corner, same hairline, same inset.
  // A box differs from its neighbours only in what it spans and what colour
  // its status gives it — never in its construction.
  const cell = "rounded-xl border border-border";
  const padded = "flex flex-col justify-between p-[var(--bento-pad)]";

  return (
    <><div
      className={cn(
        "observatory-bento grid gap-[var(--bento-gap)]",
        "aspect-[4/19] grid-cols-4 grid-rows-[repeat(19,minmax(0,1fr))]",
        "md:aspect-[4/9] md:grid-rows-[repeat(9,minmax(0,1fr))]",
        "lg:aspect-[3/2] lg:grid-cols-6 lg:grid-rows-4",
      )}
    >
      {/* BOX 0 — primary. Salinity and water level side by side, no divider,
          no nested card: one region, one surface, one status. */}
      <div
        data-status={primaryStatus?.level ?? "none"} data-tone={(primaryStatus as ToneStatus | null | undefined)?.tone} data-strength={(primaryStatus as ToneStatus | null | undefined)?.strength}
        className={cn(
          cell,
          "status-card",
          padded,
          primaryStatus ? regionSurface(primaryStatus) : "bg-[var(--h-domain-water)]",
          "col-start-1 col-end-5 row-start-1 row-end-3",
          "md:col-start-1 md:col-end-5 md:row-start-1 md:row-end-2",
          "lg:col-start-1 lg:col-end-3 lg:row-start-1 lg:row-end-2",
        )}
      >
        {/* "QUAN TRẮC", not "NƯỚC": this box is the observatory's primary
            observation surface, not one domain among several. */}
        <RegionHeader icon={Waves} title={dict.nav.monitoring} status={primaryStatus} grayReason={primaryGrayReason} dict={dict} />
        {/* `auto auto`, not `grid-cols-2`.
            Equal halves gave each value exactly 170px at 1440 — and "1.24‰"
            at 60px measures 173px, so the pair collided while "48cm" left
            71px of its own half empty. Content-sized columns spend the width
            where the digits actually are: the same two values now occupy
            304px of 355px, which is what lets the primary numerals be the
            size they should be instead of the size equal halves allowed. */}
        {/* TWO EQUAL HALVES, matching the two square cells this 1x2 region is
            made of. Each value sits at the start of its own half, so the pair
            lines up with the grid the box is built on.
            `grid-cols-2`, not `1fr auto`: that variant pushed the second value
            to the far right edge, which detached it from its own square and
            made the box read as two things flung apart rather than two
            readings side by side. */}
        <div className="mt-auto grid grid-cols-2 items-baseline gap-x-4 gap-y-2 pt-[var(--bento-header-gap)]">
          <Value label={dict.metricLabels.salinity} metric={salinity} dict={dict} size="primary" />
          <Value label={dict.metricLabels.waterLevel} metric={waterLevel} dict={dict} size="primary" />
        </div>
      </div>

      {/* BOX 1 — the chart. Widest and tallest region in the grid. It carries
          no extra height floor of its own: the row tracks decide how tall it
          is, and a floor taller than the track pushed the plot down through
          the box's bottom edge. */}
      <div
        className={cn(
          cell,
          "min-w-0 overflow-hidden bg-surface p-[var(--bento-pad)] ring-1 ring-[var(--h-domain-water)]",
          "col-start-1 col-end-5 row-start-3 row-end-7",
          "md:col-start-1 md:col-end-5 md:row-start-2 md:row-end-4",
          "lg:col-start-3 lg:col-end-6 lg:row-start-1 lg:row-end-3",
        )}
      >
        <ObservationLog series={series} />
      </div>

      {/* BOX 3a / 3b — bulk soil EC and soil temperature (ES-SM-THEC-01), each one base cell and
          built by the SAME MetricCell as the four weather readings. They replaced the gateway signal /
          battery pair, which no current firmware reports. Colour comes ONLY from the threshold registry:
          none is seeded for bulk EC or probe-depth temperature (docs/SCIENTIFIC_REFERENCES.md), so these
          stay neutral until someone configures one. Nothing is invented here. */}
      <SoilPairCard
        testId="soil-card-chemistry"
        icon={Zap}
        title={dict.monitoring.soilChemistry}
        readings={[
          { label: dict.monitoring.bulkEc, metric: soilEc, status: advisoryStatus(soilEc, "soil_ec_bulk", soil), reason: verdictOf(soilEc, "soil_ec_bulk", soil)?.display.key, fault: soilFault("soil_ec_bulk") },
          { label: dict.metricLabels.ph, metric: soilPh, status: advisoryStatus(soilPh, "soil_ph", soil), reason: verdictOf(soilPh, "soil_ph", soil)?.display.key, fault: soilFault("soil_ph") },
        ]}
        status={soilChemistryRegion.status}
        grayReason={soilChemistryRegion.grayReason}
        dict={dict}
        placement="col-start-1 col-end-5 row-start-9 row-end-11 md:col-start-3 md:col-end-5 md:row-start-4 md:row-end-5 lg:col-start-5 lg:col-end-7 lg:row-start-3 lg:row-end-4"
      />

      {/* BOX 4-7 — the four regional figures, each one base cell, each a
          secondary context layer.

          They use the SAME header grammar as every other box — icon, then a
          short uppercase label — with no status word, because there is none
          to give: statusFor() has no threshold for weather, so these can only
          ever render neutral. Their `*` marker is what says these come from
          outside the HORIZON network; the honest distinction here is
          provenance, not colour.

          `justify-between` rather than `justify-center` is what keeps the
          four aligned with each other: the header sits on the top edge and
          the value on the bottom, so a label that wraps to two lines in the
          narrowest cell (LƯỢNG MƯA at 390) pushes nothing — all four values
          still share one baseline. */}
      {(
        [
          { icon: Thermometer, label: dict.metricLabels.temperature, key: "temperature", cell: "col-start-1 col-end-3 row-start-11 row-end-13 md:col-start-1 md:col-end-2 md:row-start-5 md:row-end-6 lg:col-start-6 lg:col-end-7 lg:row-start-1 lg:row-end-2" },
          { icon: Droplets, label: dict.metricLabels.humidity, key: "humidity", cell: "col-start-3 col-end-5 row-start-11 row-end-13 md:col-start-2 md:col-end-3 md:row-start-5 md:row-end-6 lg:col-start-6 lg:col-end-7 lg:row-start-2 lg:row-end-3" },
          { icon: Wind, label: dict.metricLabels.wind, key: "wind", cell: "col-start-1 col-end-3 row-start-13 row-end-15 md:col-start-3 md:col-end-4 md:row-start-5 md:row-end-6 lg:col-start-1 lg:col-end-2 lg:row-start-4 lg:row-end-5" },
          { icon: CloudRain, label: dict.metricLabels.precipitation, key: "precipitation", cell: "col-start-3 col-end-5 row-start-13 row-end-15 md:col-start-4 md:col-end-5 md:row-start-5 md:row-end-6 lg:col-start-2 lg:col-end-3 lg:row-start-4 lg:row-end-5" },
        ] as const
      ).map(({ icon, label, key, cell: placement }) => (
        <MetricCell
          key={key}
          icon={icon}
          label={label}
          metric={contextMetric(key)}
          dict={dict}
          external
          tone="bg-[var(--h-domain-weather)]"
          placement={placement}
          note={contextLine(key as ContextMetricKey, contextMetric(key)?.value ?? null, dict)}
        />
      ))}

      {/* ROW 4 — two observation domains, each a single parent surface. */}
      <SoilPairCard
        testId="soil-card-conditions"
        icon={Sprout}
        title={dict.monitoring.soilConditions}
        readings={[
          { label: dict.metricLabels.moisture, metric: soilMoisture, status: advisoryStatus(soilMoisture, "soil_moisture", soil), reason: verdictOf(soilMoisture, "soil_moisture", soil)?.display.key, fault: soilFault("soil_moisture") },
          { label: dict.metricLabels.soilTemp, metric: soilTemp, status: advisoryStatus(soilTemp, "soil_temp", soil), reason: verdictOf(soilTemp, "soil_temp", soil)?.display.key, fault: soilFault("soil_temp") },
        ]}
        status={soilConditionsRegion.status}
        grayReason={soilConditionsRegion.grayReason}
        dict={dict}
        placement="col-start-1 col-end-5 row-start-7 row-end-9 md:col-start-1 md:col-end-3 md:row-start-4 md:row-end-5 lg:col-start-3 lg:col-end-5 lg:row-start-3 lg:row-end-4"
      />

      <div
        className={cn(
          cell,
          "bg-surface risk-calendar-box",
          "col-start-1 col-end-5 row-start-15 row-end-17 flex flex-col p-[var(--bento-pad)]",
          "md:col-start-1 md:col-end-5 md:row-start-6 md:row-end-8",
          "lg:col-start-3 lg:col-end-7 lg:row-start-4 lg:row-end-5",
        )}
      >
        <DangerHeatmap series={series.year ?? series["30d"]} thresholds={thresholds} salinityThreshold={salinityThreshold} demo={isDemo} />
      </div>

      {/* BOX 2 — the map. It IS the region: edge to edge, no header bar, no
          inner padding.

          It previously carried a "VỊ TRÍ CÁC TRẠM" title strip above it, which
          cost the map ~10% of its height to state something the map already
          says — a reader looking at markers on a coastline does not need to be
          told it is a map. Losing the strip is what lets this read as
          geographic space rather than as a card that happens to contain a map.
          The region is labelled for assistive tech by the map's own
          `role="img"` + aria-label. */}
      <div
        className={cn(
          cell,
          "relative overflow-hidden bg-surface",
          "col-start-1 col-end-5 row-start-17 row-end-20",
          "md:col-start-1 md:col-end-5 md:row-start-8 md:row-end-10",
          "lg:col-start-1 lg:col-end-3 lg:row-start-2 lg:row-end-4",
        )}
      >
        {/* `basemapOnly` in demo: the island is real geography, the demo
            stations have no coordinates, and drawing the first without the
            second is exactly the honest combination. See the prop's own note. */}
        <StationNetworkMap stations={mapStations} variant="grid" basemapOnly={isDemo} />
      </div>


    </div></>
  );
}

// ---------------------------------------------------------------------------
// Canvas
// ---------------------------------------------------------------------------

export function ObservatoryCanvas({
  model: initialModel,
  realtime = null,
  weather: initialWeather = null,
  thresholds = [],
  soilModels = [],
  loading = false,
}: {
  /** Placeholder render while the data streams in: real layout, shimmering figures. */
  loading?: boolean;
  model: ObservatoryViewModel;
  realtime?: PublicRealtimeConfig | null;
  /** The threshold registry (migration 023), loaded on the server. */
  thresholds?: ThresholdRow[];
  soilModels?: SoilWaterModel[];
  /** External regional context. Shares the canvas, never the provenance. */
  weather?: ExternalWeather | null;
}) {
  const dict = useDict();
  const { model, connected } = useLiveObservatory(initialModel, realtime);
  const [weather, setWeather] = useState<ExternalWeather | null>(initialWeather);
  const [weatherSeries24h, setWeatherSeries24h] = useState<ObservationSeries | null>(null);

  useEffect(() => {
    let active = true;

    async function refreshWeatherHistory() {
      try {
        const response = await fetch("/api/public/weather/history", { cache: "no-store" });
        if (!response.ok) return;

        const payload = await response.json();
        const series = weatherHistoryToObservationSeries(payload.latest ?? null);
        if (active) setWeatherSeries24h(series);
      } catch {
        // Keep the last server-rendered chart series if external history is unavailable.
      }
    }

    if (loading) return () => { active = false; };
    const id = window.setInterval(refreshWeatherHistory, WEATHER_REFRESH_MS);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, [loading]);

  const series = useMemo(() => {
    if (!weatherSeries24h) return model.series;

    return {
      ...model.series,
      "24h": mergeWeather24hSeries(model.series["24h"], weatherSeries24h),
    };
  }, [model.series, weatherSeries24h]);

  useEffect(() => {
    let active = true;

    async function refreshWeather() {
      try {
        const response = await fetch("/api/public/weather", { cache: "no-store" });
        if (!response.ok) {
          if (active) setWeather(null);
          return;
        }

        const payload = await response.json();
        if (active) setWeather(payload.latest ?? null);
      } catch {
        if (active) setWeather(null);
      }
    }

    if (loading) return () => { active = false; };
    const id = window.setInterval(refreshWeather, WEATHER_REFRESH_MS);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, [loading]);

  // Domain-grouped, not station-grouped — see lib/monitoring/signals.ts for
  // why this is the information architecture rather than a layout choice.
  // Weather joins the SAME canvas here rather than being rendered as its own
  // block below it; buildSignalGroups keeps its provenance distinct.
  const signalGroups = buildSignalGroups(model, weather, null);
  // Status colour is only permitted where a threshold genuinely exists. The
  // model carries the configured salinity levels; every other environmental
  // metric has no basis in this system and renders neutral by design.
  const salinityThreshold = model.salinityThreshold;

  // Real coordinates only. `buildObservatory` falls back to lat/lng 0 for a
  // station with no snapshot row, and 0,0 is a real place in the Gulf of
  // Guinea — plotting three markers there would be inventing geography, not
  // reporting it. Filtering here keeps the map's own honest empty state as
  // the thing a reader sees until real coordinates arrive.
  // Positions come from lib/geo.ts, NOT from the station rows.
  //
  // That file is explicit that it is the authority: a database row is
  // operational state that can be edited, seeded, or left at a 0,0 default —
  // and 0,0 is a real place in the Gulf of Guinea. The previous version read
  // `s.lat`/`s.lng` off the row and then filtered out 0,0, so on a database
  // whose rows carry no coordinates the map correctly refused to invent
  // geography and drew nothing at all. Home already read from geo.ts; this is
  // the same fix applied to the observatory, so both surfaces plot the same
  // three surveyed points.
  //
  // Memoised so the array identity is stable across the polling re-renders
  // above; without that the map re-initialises on every tick.
  const mapStations: MapStation[] = useMemo(
    () =>
      model.mode === "real"
        ? model.stations.flatMap((s) => {
            const point = STATION_COORDS[s.id as PilotStationId];
            if (!point) return [];
            return [{ id: s.id, name: s.name, lat: point.lat, lng: point.lng, freshness: s.freshness }];
          })
        : [],
    [model.mode, model.stations],
  );

  return (
    <ObservatoryLoadingContext.Provider value={loading}><LiveSignalContext.Provider value={{ connected, demo: model.mode === "demo" }}><div className={cn("space-y-10 md:space-y-14", loading && "observatory-is-loading")} aria-busy={loading || undefined}>
      {/* The observatory: the Bento, and nothing above it.
          Two bands used to sit here — a demo notice explaining the `*` and
          `~` markers, and a "MẠNG LƯỚI · 2/3 ĐANG GỬI DỮ LIỆU" summary. The
          markers are gone, which left the notice explaining nothing; and the
          summary now titles the infrastructure box, where the reader is
          already looking at the network's signal and battery. Demo mode is
          still declared, once, by the badge beside the page title. */}
      {/* THE DEEP-LINK TARGET.
          `/dashboard#observatory` is what a QR code printed on a station in
          the field resolves to, and it is where `/s/:id` now redirects. The
          landing has to put the Bento under the reader's eyes, not under the
          sticky header — hence `scroll-mt`, sized against --header-h plus a
          little air rather than a guessed constant. */}
      <section id="observatory" className="instrument-in relative scroll-mt-[calc(var(--header-h)+1.5rem)]">
        <ObservatoryBento
          groups={signalGroups}
          dict={dict}
          isDemo={model.mode === "demo"}
          salinityThreshold={salinityThreshold}
          thresholds={thresholds}
          series={series}
          mapStations={mapStations}
        />
      </section>

      {/* Scope and limits sit directly under the instrument, */}
      <DataScopeSection dict={dict} />

      <section className="instrument-in-2 space-y-6">
        <div>
          <p className="text-[11px] font-medium uppercase tracking-[0.18em] text-accent">
            {dict.monitoring.referenceEyebrow}
          </p>
          <h2 className="mt-2 text-xl font-semibold tracking-tight md:text-2xl">{dict.monitoring.referenceTitle}</h2>
        </div>
        {/* One registry, one disclosure grammar. Every public reference here
            is attached to a quantity, quality condition or active device
            interpretation — there is no separate editorial list with a
            different authority signal. */}
        <p className="text-sm text-muted">{dict.monitoring.gateAdviceBasis}</p>
        {thresholds.length > 0 ? (
          <ThresholdTable rows={thresholds} soilModels={soilModels} />
        ) : null}
      </section>
    </div></LiveSignalContext.Provider></ObservatoryLoadingContext.Provider>
  );
}
