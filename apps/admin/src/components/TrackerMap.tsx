import { useEffect, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { TRAIL_WINDOW_MS, trailHead, trailSegments, type MapTrail } from "@/lib/trackers-trail";

export type { MapTrail } from "@/lib/trackers-trail";

/** A chevron is drawn on a segment only when it is at least this long on screen. */
const CHEVRON_MIN_PIXELS = 48;

const CHEVRON_SVG =
  '<svg viewBox="0 0 16 16" width="22" height="22" aria-hidden="true"><path d="M3 11 L8 5 L13 11" fill="none" stroke="white" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/><path d="M3 11 L8 5 L13 11" fill="none" stroke="var(--c)" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ARROW_SVG =
  '<svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true"><path d="M12 2 L20 21 L12 16.5 L4 21 Z" fill="var(--c)" stroke="white" stroke-width="2" stroke-linejoin="round"/></svg>';

/** One fix as the map draws it: a dot, and a ring for its accuracy. */
export interface MapFix {
  id: string;
  latitude: number;
  longitude: number;
  accuracyMeters: number | null;
  color: string;
  opacity: number;
  filled: boolean;
  dashed: boolean;
  /** The view fits the focused fixes (and the estimates); the rest are drawn but may sit outside it. */
  focus: boolean;
  label: string;
}

/** An estimate: its own marker, with the radius that holds half the fixes. */
export interface MapEstimate {
  id: string;
  latitude: number;
  longitude: number;
  halfRadiusMeters: number | null;
  color: string;
  label: string;
  /** Shown beside the marker in the everything view. */
  permanentLabel?: boolean;
}

interface TrackerMapProps {
  tileUrl: string;
  attribution: string;
  fixes: MapFix[];
  estimates: MapEstimate[];
  /** Moving trackers' trails; they never move the view. */
  trails?: MapTrail[];
  /** The clock the trails fade by (epoch ms); the caller ticks it. */
  nowMs?: number;
  className?: string;
}

/**
 * A street map over a public tile server (named by the server's config, with
 * its attribution), drawn imperatively with Leaflet. The layers are redrawn
 * whenever the fixes or estimates change, and the view fits them.
 */
export function TrackerMap({ tileUrl, attribution, fixes, estimates, trails = [], nowMs, className }: TrackerMapProps) {
  const container = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layers = useRef<L.LayerGroup | null>(null);
  const trailLayers = useRef<L.LayerGroup | null>(null);
  /** What the fixes effect last fitted the view to, so a trail can be added to it. */
  const baseView = useRef<L.LatLngBounds | null>(null);
  /** The trails the view was last fitted for, by tracker id. */
  const fittedTrails = useRef("");
  const latestTrails = useRef(trails);
  latestTrails.current = trails;
  const [ready, setReady] = useState(0);

  useEffect(() => {
    if (!container.current) return;
    const m = L.map(container.current, { zoomControl: true, attributionControl: true });
    L.tileLayer(tileUrl, { attribution, maxZoom: 19 }).addTo(m);
    m.setView([0, 0], 2);
    layers.current = L.layerGroup().addTo(m);
    trailLayers.current = L.layerGroup().addTo(m);
    map.current = m;
    setReady((n) => n + 1);
    // The container may size after mount (sidebar, phone layout).
    const observer = new ResizeObserver(() => m.invalidateSize());
    observer.observe(container.current);
    return () => {
      observer.disconnect();
      m.remove();
      map.current = null;
      layers.current = null;
      trailLayers.current = null;
    };
  }, [tileUrl, attribution]);

  useEffect(() => {
    const m = map.current;
    const group = layers.current;
    if (!m || !group) return;
    group.clearLayers();
    const bounds = L.latLngBounds([]);
    const everything = L.latLngBounds([]);

    // Oldest first, so the newest dots sit on top.
    for (const fix of [...fixes].reverse()) {
      const at = L.latLng(fix.latitude, fix.longitude);
      everything.extend(at);
      if (fix.focus) bounds.extend(at);
      if (fix.accuracyMeters != null && fix.accuracyMeters > 0) {
        L.circle(at, {
          radius: fix.accuracyMeters,
          color: fix.color,
          weight: 1,
          opacity: fix.opacity * 0.5,
          fillOpacity: fix.opacity * 0.06,
          dashArray: fix.dashed ? "3 4" : undefined,
          interactive: false,
        }).addTo(group);
      }
      L.circleMarker(at, {
        radius: 6,
        color: fix.color,
        weight: 2,
        opacity: fix.opacity,
        fill: fix.filled,
        fillColor: fix.color,
        fillOpacity: fix.filled ? fix.opacity * 0.9 : 0,
        dashArray: fix.dashed ? "2 3" : undefined,
      })
        .bindTooltip(fix.label)
        .bindPopup(fix.label)
        .addTo(group);
    }

    for (const e of estimates) {
      const at = L.latLng(e.latitude, e.longitude);
      bounds.extend(at);
      if (e.halfRadiusMeters != null && e.halfRadiusMeters > 0) {
        const ring = L.circle(at, {
          radius: e.halfRadiusMeters,
          color: e.color,
          weight: 2,
          dashArray: "6 6",
          fillOpacity: 0.08,
          interactive: false,
        }).addTo(group);
        bounds.extend(ring.getBounds());
      }
      L.marker(at, {
        icon: L.divIcon({
          className: "tracker-estimate-icon",
          html: `<span style="--c:${e.color}"></span>`,
          iconSize: [22, 22],
          iconAnchor: [11, 11],
        }),
        zIndexOffset: 1000,
        title: e.label,
      })
        .bindTooltip(e.label, e.permanentLabel ? { permanent: true, direction: "right", offset: [12, 0] } : {})
        .bindPopup(e.label)
        .addTo(group);
    }

    const view = bounds.isValid() ? bounds : everything;
    baseView.current = view.isValid() ? L.latLngBounds(view.getSouthWest(), view.getNorthEast()) : null;
    const withTrails = fitTrails(baseView.current, latestTrails.current, Date.now());
    fittedTrails.current = trailKey(latestTrails.current);
    if (withTrails.isValid()) m.fitBounds(withTrails, { padding: [24, 24], maxZoom: 18 });
  }, [fixes, estimates]);

  // Trails: redrawn on every tick of the caller's clock and on zoom (chevron
  // spacing is in screen pixels), in their own layer group so they never refit
  // the view. Each segment's opacity is its own age (trackers-trail.ts).
  useEffect(() => {
    const m = map.current;
    const group = trailLayers.current;
    if (!m || !group) return;
    const draw = () => {
      group.clearLayers();
      const now = nowMs ?? Date.now();
      for (const trail of trails) {
        const color = trail.color;
        for (const seg of trailSegments(trail.points, now)) {
          const a = L.latLng(seg.from.latitude, seg.from.longitude);
          const b = L.latLng(seg.to.latitude, seg.to.longitude);
          L.polyline([a, b], {
            color,
            weight: seg.weight,
            opacity: seg.opacity,
            lineCap: "round",
            interactive: false,
          }).addTo(group);
          const pixels = m.latLngToContainerPoint(a).distanceTo(m.latLngToContainerPoint(b));
          if (pixels >= CHEVRON_MIN_PIXELS) {
            const mid = L.latLng((a.lat + b.lat) / 2, (a.lng + b.lng) / 2);
            L.marker(mid, {
              icon: L.divIcon({
                className: "tracker-trail-chevron",
                html: `<span style="--c:${color};opacity:${seg.opacity.toFixed(3)};transform:rotate(${seg.bearing.toFixed(1)}deg)">${CHEVRON_SVG}</span>`,
                iconSize: [22, 22],
                iconAnchor: [11, 11],
              }),
              interactive: false,
              keyboard: false,
            }).addTo(group);
          }
        }
        const head = trailHead(trail, now);
        if (!head) continue;
        L.marker([head.latitude, head.longitude], {
          icon: L.divIcon({
            className: "tracker-trail-head",
            html: `<span style="--c:${color};transform:rotate(${trail.headingDegrees.toFixed(1)}deg)">${ARROW_SVG}</span>`,
            iconSize: [30, 30],
            iconAnchor: [15, 15],
          }),
          zIndexOffset: 2000,
          title: trail.label,
          alt: trail.label,
        })
          .bindTooltip(trail.speedLabel, {
            // Above the arrow: the everything view's name label sits to its right.
            permanent: true,
            direction: "top",
            offset: [0, -16],
            className: "tracker-speed-pill",
          })
          .bindPopup(trail.label)
          .addTo(group);
      }
    };
    // Fit a trail into view when it first appears (page open, a tracker starts
    // moving, new fixes refit the view), never on a tick or a refetch, so a
    // panned map stays where the user put it.
    const now = nowMs ?? Date.now();
    const key = trailKey(trails);
    if (key && key !== fittedTrails.current) {
      fittedTrails.current = key;
      const view = fitTrails(baseView.current, trails, now);
      if (view.isValid()) m.fitBounds(view, { padding: [24, 24], maxZoom: 18 });
    }
    draw();
    m.on("zoomend", draw);
    return () => {
      m.off("zoomend", draw);
    };
  }, [trails, nowMs, ready]);

  return <div ref={container} className={className} data-testid="tracker-map" />;
}

function trailKey(trails: readonly MapTrail[]): string {
  return trails.map((t) => t.id).sort().join(",");
}

/** `base` widened by every trail point under an hour old. */
function fitTrails(base: L.LatLngBounds | null, trails: readonly MapTrail[], nowMs: number): L.LatLngBounds {
  const view = base ? L.latLngBounds(base.getSouthWest(), base.getNorthEast()) : L.latLngBounds([]);
  for (const t of trails) for (const p of t.points) if (nowMs - p.at < TRAIL_WINDOW_MS) view.extend([p.latitude, p.longitude]);
  return view;
}
