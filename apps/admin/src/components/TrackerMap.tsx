import { useEffect, useRef } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";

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
  className?: string;
}

/**
 * A street map over a public tile server (named by the server's config, with
 * its attribution), drawn imperatively with Leaflet. The layers are redrawn
 * whenever the fixes or estimates change, and the view fits them.
 */
export function TrackerMap({ tileUrl, attribution, fixes, estimates, className }: TrackerMapProps) {
  const container = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layers = useRef<L.LayerGroup | null>(null);

  useEffect(() => {
    if (!container.current) return;
    const m = L.map(container.current, { zoomControl: true, attributionControl: true });
    L.tileLayer(tileUrl, { attribution, maxZoom: 19 }).addTo(m);
    m.setView([0, 0], 2);
    layers.current = L.layerGroup().addTo(m);
    map.current = m;
    // The container may size after mount (sidebar, phone layout).
    const observer = new ResizeObserver(() => m.invalidateSize());
    observer.observe(container.current);
    return () => {
      observer.disconnect();
      m.remove();
      map.current = null;
      layers.current = null;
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
    if (view.isValid()) m.fitBounds(view, { padding: [24, 24], maxZoom: 18 });
  }, [fixes, estimates]);

  return <div ref={container} className={className} data-testid="tracker-map" />;
}
