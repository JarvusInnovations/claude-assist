import { useEffect, useMemo, useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router";
import { ChevronDown, ChevronRight, Globe, MapPin, Smartphone } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Skeleton } from "@/components/ui/skeleton";
import { TrackerMap, type MapEstimate, type MapFix } from "@/components/TrackerMap";
import { trackersApi } from "@/api/trackers";
import { cn } from "@/lib/utils";
import {
  BASIS_LABEL,
  ESTIMATE_COLOR,
  REPORTER_COLOR,
  REPORTER_LABEL,
  TIME_WINDOWS,
  WINDOW_LABEL,
  estimateSince,
  fixLabel,
  fixesSince,
  formatAgeSeconds,
  parseWindow,
  splitTrackers,
  styleFixes,
  type TimeWindow,
} from "@/lib/trackers-view";
import { TRAIL_COLOR, TRAIL_TICK_MS, toMapTrails } from "@/lib/trackers-trail";
import type { TrackerEstimate, TrackerMotion, TrackerSummary } from "@/types/api";

const EVERYTHING = "all";
const FIX_LIMIT = 1000;
const MOTION_REFETCH_MS = 60_000;

/** A clock that ticks every `intervalMs`, so a trail keeps fading while the page is open. */
function useTickingNow(intervalMs: number): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return nowMs;
}

/**
 * Trackers: the list, one tracker's scatter on a street map, and an
 * "everything" view of each watched tracker's estimate
 * (specs/modules/trackers.md, "The map screen"). Reads only the module's
 * GET routes.
 */
export function TrackersPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const selected = searchParams.get("tracker") ?? EVERYTHING;
  const timeWindow = parseWindow(searchParams.get("window"));
  // One clock for the page visit, so the time-window queries keep stable keys.
  const [now] = useState(() => new Date());

  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(searchParams);
    if (value === null) next.delete(key);
    else next.set(key, value);
    setSearchParams(next);
  };

  const list = useQuery({ queryKey: ["trackers"], queryFn: trackersApi.list, refetchInterval: 60_000 });
  // One call for every tracker's last hour: which are moving, and their trails.
  const motion = useQuery({
    queryKey: ["trackers", "motion"],
    queryFn: trackersApi.motion,
    refetchInterval: MOTION_REFETCH_MS,
  });
  const motionList = motion.data?.trackers ?? EMPTY_MOTION;
  const nowMs = useTickingNow(TRAIL_TICK_MS);
  const { watched, rest } = useMemo(() => splitTrackers(list.data?.trackers ?? []), [list.data]);
  const current = list.data?.trackers.find((t) => t.id === selected);
  const tiles = list.data?.map;

  return (
    <div className="p-4 md:p-6 space-y-4">
      <div>
        <h1 className="text-2xl font-semibold">Trackers</h1>
        <p className="text-muted-foreground text-sm">
          Where some phone was when it heard each tracker. A fix is not where the thing is now.
        </p>
      </div>

      <div className="grid gap-4 lg:grid-cols-[20rem_1fr]">
        <Card className="py-0 gap-0">
          <CardContent className="p-2">
            {list.isLoading ? (
              <div className="space-y-2 p-2">
                {[1, 2, 3].map((i) => (
                  <Skeleton key={i} className="h-12 w-full" />
                ))}
              </div>
            ) : (
              <TrackerList
                watched={watched}
                rest={rest}
                selected={selected}
                onSelect={(id) => setParam("tracker", id)}
              />
            )}
          </CardContent>
        </Card>

        <div className="space-y-3 min-w-0">
          {tiles && selected === EVERYTHING && (
            <EverythingView
              trackers={watched}
              motion={motionList}
              nowMs={nowMs}
              tileUrl={tiles.tile_url}
              attribution={tiles.attribution}
            />
          )}
          {tiles && current && (
            <TrackerView
              tracker={current}
              timeWindow={timeWindow}
              now={now}
              onWindow={(w) => setParam("window", w === "episode" ? null : w)}
              motion={motionList}
              nowMs={nowMs}
              tileUrl={tiles.tile_url}
              attribution={tiles.attribution}
            />
          )}
          {list.data && selected !== EVERYTHING && !current && (
            <p className="text-muted-foreground text-sm">That tracker is not in the list.</p>
          )}
        </div>
      </div>
    </div>
  );
}

function TrackerList({
  watched,
  rest,
  selected,
  onSelect,
}: {
  watched: TrackerSummary[];
  rest: TrackerSummary[];
  selected: string;
  onSelect: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-1">
      <button
        type="button"
        onClick={() => onSelect(EVERYTHING)}
        className={cn(
          "flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm hover:bg-accent",
          selected === EVERYTHING && "bg-accent font-medium"
        )}
      >
        <Globe className="h-4 w-4" /> Everything
      </button>
      {watched.length === 0 && (
        <p className="px-3 py-2 text-xs text-muted-foreground">No watched trackers. The rules file lists them.</p>
      )}
      {watched.map((t) => (
        <TrackerRow key={t.id} tracker={t} active={t.id === selected} onSelect={onSelect} />
      ))}
      {rest.length > 0 && (
        <Collapsible open={open} onOpenChange={setOpen}>
          <CollapsibleTrigger className="flex w-full items-center gap-1 px-3 py-2 text-xs text-muted-foreground hover:text-foreground">
            {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
            {rest.length} not watched
          </CollapsibleTrigger>
          <CollapsibleContent className="space-y-1">
            {rest.map((t) => (
              <TrackerRow key={t.id} tracker={t} active={t.id === selected} onSelect={onSelect} />
            ))}
          </CollapsibleContent>
        </Collapsible>
      )}
    </div>
  );
}

function TrackerRow({
  tracker,
  active,
  onSelect,
}: {
  tracker: TrackerSummary;
  active: boolean;
  onSelect: (id: string) => void;
}) {
  const fix = tracker.last_fix;
  return (
    <button
      type="button"
      onClick={() => onSelect(tracker.id)}
      className={cn(
        "flex w-full flex-col gap-1 rounded-md px-3 py-2 text-left hover:bg-accent",
        active && "bg-accent"
      )}
    >
      <span className="flex items-center gap-2 text-sm font-medium">
        {tracker.is_reporter ? <Smartphone className="h-4 w-4 shrink-0" /> : <MapPin className="h-4 w-4 shrink-0" />}
        <span className="truncate">{tracker.name}</span>
      </span>
      <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        {fix ? (
          <>
            <span>{formatAgeSeconds(fix.age_seconds)} ago</span>
            <span aria-hidden>·</span>
            <span className="inline-flex items-center gap-1">
              <span className="inline-block h-2 w-2 rounded-full" style={{ background: REPORTER_COLOR[fix.reporter_class] }} />
              {REPORTER_LABEL[fix.reporter_class]}
            </span>
          </>
        ) : (
          <span>no fix yet</span>
        )}
        {tracker.open_conditions.map((c) => (
          <Badge key={c.id} variant={c.priority === "interrupt" ? "destructive" : "secondary"} className="text-[10px]">
            {c.rule}
          </Badge>
        ))}
      </span>
    </button>
  );
}

function TrackerView({
  tracker,
  timeWindow,
  now,
  onWindow,
  motion,
  nowMs,
  tileUrl,
  attribution,
}: {
  tracker: TrackerSummary;
  timeWindow: TimeWindow;
  now: Date;
  onWindow: (w: TimeWindow) => void;
  motion: TrackerMotion[];
  nowMs: number;
  tileUrl: string;
  attribution: string;
}) {
  const estSince = estimateSince(timeWindow, now);
  const estimate = useQuery({
    queryKey: ["trackers", tracker.id, "estimate", estSince ?? "none"],
    queryFn: () => trackersApi.estimate(tracker.id, estSince),
  });
  const since = fixesSince(timeWindow, now, estimate.data);
  const fixes = useQuery({
    queryKey: ["trackers", tracker.id, "fixes", since ?? "none"],
    queryFn: () => trackersApi.fixes(tracker.id, { ...(since ? { since } : {}), limit: FIX_LIMIT }),
    enabled: since !== null,
  });

  const mapFixes: MapFix[] = useMemo(() => {
    const list = fixes.data?.fixes ?? [];
    const styles = styleFixes(list, estimate.data);
    return list.map((f) => {
      const s = styles.get(f.id)!;
      return {
        id: f.id,
        latitude: f.latitude,
        longitude: f.longitude,
        accuracyMeters: f.accuracy_meters,
        color: s.color,
        opacity: s.opacity,
        filled: s.filled,
        dashed: s.dashed,
        focus: s.role === "used",
        label: fixLabel(f, s.role),
      };
    });
  }, [fixes.data, estimate.data]);

  const mapEstimates: MapEstimate[] = useMemo(() => {
    const e = estimate.data;
    return e ? toMapEstimate(e, false) : [];
  }, [estimate.data]);

  const trails = useMemo(() => toMapTrails(motion, new Set([tracker.id])), [motion, tracker.id]);

  const e = estimate.data;
  return (
    <Card className="gap-3 py-4">
      <CardHeader className="px-4">
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          {tracker.name}
          {tracker.open_conditions.map((c) => (
            <Badge key={c.id} variant={c.priority === "interrupt" ? "destructive" : "secondary"}>
              {c.rule}
            </Badge>
          ))}
        </CardTitle>
        <div className="flex flex-wrap gap-1 pt-1" role="group" aria-label="Time window">
          {TIME_WINDOWS.map((w) => (
            <Button
              key={w}
              size="sm"
              variant={w === timeWindow ? "default" : "outline"}
              onClick={() => onWindow(w)}
              aria-pressed={w === timeWindow}
            >
              {WINDOW_LABEL[w]}
            </Button>
          ))}
        </div>
      </CardHeader>
      <CardContent className="space-y-3 px-4">
        <TrackerMap
          tileUrl={tileUrl}
          attribution={attribution}
          fixes={mapFixes}
          estimates={mapEstimates}
          trails={trails}
          nowMs={nowMs}
          className="h-[55vh] min-h-[320px] w-full rounded-md border"
        />
        <Legend />
        {trails.length > 0 && <TrailLegend />}
        {e && (
          <p className="text-sm text-muted-foreground">
            Estimate: {BASIS_LABEL[e.basis]}
            {e.basis !== "none" && (
              <>
                {" "}· {e.used} used, {e.skipped} skipped
                {e.half_radius_meters != null && <> · half of them within {Math.round(e.half_radius_meters)} m</>}
                {e.episode_start && <> · episode from {new Date(e.episode_start).toLocaleString()}</>}
              </>
            )}
            {fixes.data && <> · {fixes.data.count} fixes shown</>}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

function EverythingView({
  trackers,
  motion,
  nowMs,
  tileUrl,
  attribution,
}: {
  trackers: TrackerSummary[];
  motion: TrackerMotion[];
  nowMs: number;
  tileUrl: string;
  attribution: string;
}) {
  const estimates = useQueries({
    queries: trackers.map((t) => ({
      queryKey: ["trackers", t.id, "estimate", "none"],
      queryFn: () => trackersApi.estimate(t.id),
    })),
  });
  const mapEstimates = useMemo(
    () => estimates.flatMap((q) => (q.data ? toMapEstimate(q.data, true) : [])),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [estimates.map((q) => q.dataUpdatedAt).join(",")]
  );
  const trails = useMemo(() => toMapTrails(motion, new Set(trackers.map((t) => t.id))), [motion, trackers]);
  return (
    <Card className="gap-3 py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-base">Everything: each watched tracker's estimate</CardTitle>
      </CardHeader>
      <CardContent className="px-4">
        <TrackerMap
          tileUrl={tileUrl}
          attribution={attribution}
          fixes={[]}
          estimates={mapEstimates}
          trails={trails}
          nowMs={nowMs}
          className="h-[60vh] min-h-[320px] w-full rounded-md border"
        />
        {trails.length > 0 && <TrailLegend className="pt-3" />}
      </CardContent>
    </Card>
  );
}

function toMapEstimate(e: TrackerEstimate, permanentLabel: boolean): MapEstimate[] {
  if (e.latitude == null || e.longitude == null) return [];
  const radius = e.half_radius_meters != null ? `, half within ${Math.round(e.half_radius_meters)} m` : "";
  return [
    {
      id: e.tracker_id,
      latitude: e.latitude,
      longitude: e.longitude,
      halfRadiusMeters: e.half_radius_meters,
      color: ESTIMATE_COLOR,
      label: permanentLabel ? e.name : `Estimate: ${BASIS_LABEL[e.basis]}${radius}`,
      permanentLabel,
    },
  ];
}

const EMPTY_MOTION: TrackerMotion[] = [];

/** Shown only when a trail is on the map. */
function TrailLegend({ className }: { className?: string }) {
  return (
    <div className={cn("flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground", className)}>
      <span className="inline-flex items-center gap-1">
        <span
          className="inline-block h-1.5 w-8 rounded-full"
          style={{ background: `linear-gradient(to right, transparent, ${TRAIL_COLOR})` }}
        />
        moving: last hour of fixes, chevrons point the way, each segment fades over an hour
      </span>
      <span className="inline-flex items-center gap-1">
        <span className="rounded-full border border-white bg-slate-900 px-2 py-0.5 text-[11px] font-semibold text-white">
          mph
        </span>
        current speed
      </span>
    </div>
  );
}

function Legend() {
  const dot = (color: string, filled: boolean, dashed = false) => (
    <span
      className="inline-block h-3 w-3 rounded-full border-2"
      style={{ borderColor: color, background: filled ? color : "transparent", borderStyle: dashed ? "dashed" : "solid" }}
    />
  );
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
      <span className="inline-flex items-center gap-1">{dot(REPORTER_COLOR.own, true)} own phone</span>
      <span className="inline-flex items-center gap-1">{dot(REPORTER_COLOR.other, true)} another phone</span>
      <span className="inline-flex items-center gap-1">{dot(REPORTER_COLOR.unknown, true)} no reporter</span>
      <span className="inline-flex items-center gap-1">{dot("#888", true)} used</span>
      <span className="inline-flex items-center gap-1">{dot("#888", false)} skipped stray</span>
      <span className="inline-flex items-center gap-1">{dot("#888", false, true)} outside the episode</span>
      <span className="inline-flex items-center gap-1">
        <span className="tracker-estimate-icon inline-block scale-50" style={{ width: 22, height: 22 }}>
          <span style={{ ["--c" as string]: ESTIMATE_COLOR }} />
        </span>
        estimate · rings: accuracy, dashed ring: half the fixes · older fixes fainter
      </span>
    </div>
  );
}
