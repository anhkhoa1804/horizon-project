import { getPublicRealtimeConfig, getPublicLiveSnapshot } from "@/lib/monitoring/publicRealtime";
import { applyLiveReading } from "@/lib/monitoring/liveReadings";
import { unstable_cache } from "next/cache";
import { Suspense } from "react";
import { FlaskConical } from "lucide-react";
import { getObservatoryViewModel } from "@/lib/monitoring/buildObservatory";
import { getExternalWeather } from "@/lib/external/weather";
import { applyDevSoilFixture } from "@/lib/dev/soilFixture";
import { getI18n } from "@/lib/i18n/server";
import { getDictionary, type Locale } from "@/lib/i18n";
import { ObservatoryCanvas } from "@/components/monitoring/observatory-canvas";
import { loadThresholdRegistry, loadSoilWaterModels } from "@/lib/monitoring/thresholds";
import { HashScroll } from "@/components/ui/hash-scroll";
import { PublicShell } from "@/components/layout/public-shell";
import { ToolPageHeading } from "@/components/layout/tool-page-heading";
import { ObservatoryLoading } from "@/components/monitoring/observatory-loading";

export const revalidate = 60;

// Cache the heavy multi-month real observatory snapshot briefly so repeat visits
// do not re-paginate raw telemetry on every request. Fresh latest readings from
// `observatory_live_readings` are still fetched uncached and overlaid on top.
const getCachedRealObservatory = unstable_cache(
  async (locale: Locale) => getObservatoryViewModel("real", getDictionary(locale)),
  ["observatory-real-model-v1"],
  { revalidate: 120 },
);

// Demo mode: ?mode=demo. Never activated silently — it takes an explicit,
// visible query param, defaults to real, makes no repository calls
// (buildDemoObservatory() is pure local data), and carries no persistent
// state. It exists for design review, presentations, and visual QA of what
// the observatory looks like with telemetry flowing; the canvas renders an
// unmissable banner whenever it is active.
function resolveMode(raw: string | string[] | undefined): "real" | "demo" {
  return raw === "demo" ? "demo" : "real";
}

async function MonitoringContent({ mode }: { mode: "real" | "demo" }) {
  const { dict, locale } = await getI18n();
  // Fetch the model, live snapshot, external weather, and threshold registry in
  // one flat Promise.all — no sequential waves.
  const [snapshot, weather, latest, thresholds, soilModels] = await Promise.all([
    mode === "real" ? getCachedRealObservatory(locale) : getObservatoryViewModel(mode, dict),
    getExternalWeather(),
    mode === "real" ? getPublicLiveSnapshot() : Promise.resolve([]),
    loadThresholdRegistry(),
    loadSoilWaterModels(),
  ]);
  // Development-only STATION_02 soil fixture (flag OFF by default, impossible in production, real data wins).
  const { model } = applyDevSoilFixture(latest.reduce(applyLiveReading, snapshot));

  return (
    <>
    <ObservatoryCanvas
      model={model}
      realtime={mode === "real" ? getPublicRealtimeConfig() : null}
      weather={weather}
      thresholds={thresholds}
      soilModels={soilModels}
    />
    </>
  );
}

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ mode?: string | string[] }>;
}) {
  const params = await searchParams;
  const mode = resolveMode(params.mode);
  const { dict } = await getI18n();

  return (
    <PublicShell activePath="/dashboard">
      {/* The PWA install prompt used to open this page: a full Card, above
          the title, advertising the app before the reader had seen a single
          measurement. It now lives on Home — the page a first-time visitor
          actually arrives on — as a compact bar. Monitoring opens on its
          subject. */}

      {/* Same hero grammar as About and Report. This page previously used a
          smaller title tier and a tighter eyebrow than the other three, which
          is what made Monitoring read as a utility screen rather than a
          sibling of the pages that link to it.

          No `actions` at all now. "Gửi báo cáo hiện trường" was the last one
          standing, and it went for the same reason "Về dự án" did before it:
          Báo cáo is in the header on every viewport, so the button bought
          nothing and cost the observatory a screen. On a monitoring page the
          measurements should be the first thing a reader reaches, not the
          fourth. The demo flag stays — it changes how every number below
          should be read, which is the bar `aside` has to clear. */}
      {/* `/dashboard#observatory` is the QR deep-link target and where
          /s/:id redirects. The Bento streams in behind Suspense, so the
          browser's own one-shot hash resolution finds nothing — see
          HashScroll. */}
      <HashScroll />

      <ToolPageHeading title={dict.monitoring.title} description={dict.home.subtitle} className="h-text" aside={mode === "demo" ? (
          <span className="inline-flex min-h-11 items-center gap-1.5 border-b-2 border-watch px-1 text-xs font-semibold text-watch">
            <FlaskConical className="h-4 w-4" aria-hidden />{dict.monitoring.demoBannerTitle}
          </span>
        ) : null} />

      <Suspense fallback={<ObservatoryLoading />}>
        <MonitoringContent mode={mode} />
      </Suspense>
    </PublicShell>
  );
}
