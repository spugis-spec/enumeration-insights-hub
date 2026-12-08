import { useEffect, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { ANALYZER_COLORS, kmlColorToHex, shortFeeder, type AnalyzerDup, type AnalyzerFeeder } from "@/lib/field/dtAnalyzer";
import { cn } from "@/lib/utils";

export type MapFocus =
  | { kind: "feeder"; feederIndex: number }
  | { kind: "pair"; dupIndex: number }
  | null;

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

const FAR_OUT_COLOR = "#dc2626";

/**
 * Leaflet map for the Underground DT Analyzer — same pattern as GisMap (L.map with
 * preferCanvas, Abuja centre, OSM tiles, L.circleMarker on an L.canvas
 * renderer). Every feeder uses its KML palette colour (aabbggrr converted
 * to #rrggbb) so the map and the KML agree.
 *
 * - every DT with coordinates is a marker in its feeder's colour
 * - far-out DTs get a red warning outline
 * - DTs in a duplicate pair get a strongly blinking marker (a pulsing ring
 *   that expands and fades in a loop plus a blinking fill, CSS-driven via a
 *   Leaflet divIcon so it costs almost nothing) and each pair is joined by
 *   a pulsing line; a legend toggle ("Blinking duplicates: on/off", on by
 *   default) stops the flashing for a still look. Popups live in Leaflet's
 *   popup pane, above the marker pane, so the blink never covers a DT name.
 * - the legend filters to one feeder (click again for all); "fit all" re-fits
 */
export function DtAnalyzerMap({
  feeders, dups, focus, onFocusChange,
}: {
  feeders: AnalyzerFeeder[];
  dups: AnalyzerDup[];
  focus: MapFocus;
  onFocusChange: (f: MapFocus) => void;
}) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layer = useRef<L.LayerGroup | null>(null);
  const [visibleFeeder, setVisibleFeeder] = useState<number | null>(null);
  const [blinkOn, setBlinkOn] = useState(true);

  useEffect(() => {
    if (!el.current || map.current) return;
    map.current = L.map(el.current, { preferCanvas: true }).setView([9.0765, 7.3986], 11); // Abuja
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: "&copy; OpenStreetMap contributors",
      maxZoom: 19,
    }).addTo(map.current);
    layer.current = L.layerGroup().addTo(map.current);
    return () => {
      map.current?.remove();
      map.current = null;
    };
  }, []);

  useEffect(() => {
    const m = map.current;
    const g = layer.current;
    if (!m || !g) return;
    g.clearLayers();
    const renderer = L.canvas({ padding: 0.5 });

    const dupDts = new Set<AnalyzerDup["a"]["dt"]>();
    dups.forEach((d) => { dupDts.add(d.a.dt); dupDts.add(d.b.dt); });
    const farNames = new Set<string>();
    feeders.forEach((f) => f.far.forEach((n) => farNames.add(`${f.name}\0${n}`)));

    const shown = feeders.map((f, i) => ({ f, i })).filter(({ i }) => {
      if (visibleFeeder !== null && i !== visibleFeeder) return false;
      if (focus?.kind === "feeder" && i !== focus.feederIndex) return false;
      if (focus?.kind === "pair") {
        const d = dups[focus.dupIndex];
        if (!d) return false;
        return i === d.a.feederIndex || i === d.b.feederIndex;
      }
      return true;
    });

    const pts: [number, number][] = [];
    shown.forEach(({ f, i }) => {
      const color = kmlColorToHex(ANALYZER_COLORS[i % ANALYZER_COLORS.length]!);
      f.dts.forEach((d) => {
        if (d.lat === null || d.lon === null) return;
        pts.push([d.lat, d.lon]);
        const isFar = farNames.has(`${f.name}\0${d.name}`);
        const isDup = dupDts.has(d);
        const popup =
          `<div style="font-family:inherit;min-width:180px"><strong>${esc(d.name)}</strong><br/>` +
          `<b>Feeder:</b> ${esc(shortFeeder(f.name))}<br/>` +
          (d.slrn ? `<b>SLRN:</b> ${esc(d.slrn)}<br/>` : "") +
          (d.rating ? `<b>Rating:</b> ${esc(d.rating)}<br/>` : "") +
          (isFar ? `<b style="color:${FAR_OUT_COLOR}">Far out from this feeder</b><br/>` : "") +
          (isDup ? `<b>In a possible duplicate pair</b><br/>` : "") +
          `<b>Location:</b> ${d.lat.toFixed(6)}, ${d.lon.toFixed(6)}</div>`;
        if (isDup && blinkOn) {
          // Blinking duplicate: a divIcon — pulsing ring + blinking fill,
          // pure CSS animation, so the map stays smooth.
          L.marker([d.lat, d.lon], {
            icon: L.divIcon({
              className: "dt-dup-marker",
              html: `<span class="dt-dup-pulse" style="border-color:${color}"></span><span class="dt-dup-dot" style="background:${color}"></span>`,
              iconSize: [26, 26],
              iconAnchor: [13, 13],
            }),
          })
            .bindPopup(popup)
            .addTo(g);
          return;
        }
        L.circleMarker([d.lat, d.lon], {
          renderer,
          radius: isDup ? 7 : 5,
          color: isFar ? FAR_OUT_COLOR : isDup ? "#111827" : color,
          fillColor: color,
          fillOpacity: 0.85,
          weight: isFar || isDup ? 3 : 1.5,
        })
          .bindPopup(popup)
          .addTo(g);
      });
    });

    // Line joining each duplicate pair — pulsing while blinking is on.
    dups.forEach((d, di) => {
      if (visibleFeeder !== null && d.a.feederIndex !== visibleFeeder && d.b.feederIndex !== visibleFeeder) return;
      if (focus?.kind === "feeder" && d.a.feederIndex !== focus.feederIndex && d.b.feederIndex !== focus.feederIndex) return;
      if (d.a.dt.lat === null || d.b.dt.lat === null) return;
      const focused = focus?.kind === "pair" && focus.dupIndex === di;
      L.polyline(
        [[d.a.dt.lat, d.a.dt.lon!], [d.b.dt.lat, d.b.dt.lon!]],
        {
          color: focused ? FAR_OUT_COLOR : "#111827",
          weight: focused ? 3 : 1.5,
          dashArray: focused ? undefined : "5 5",
          opacity: 0.8,
          className: blinkOn ? "dt-dup-line" : undefined,
        },
      ).addTo(g);
      if (focused) pts.push([d.a.dt.lat, d.a.dt.lon!], [d.b.dt.lat, d.b.dt.lon!]);
    });

    if (pts.length) m.fitBounds(L.latLngBounds(pts), { padding: [30, 30], maxZoom: 16 });
  }, [feeders, dups, focus, visibleFeeder, blinkOn]);

  const fitAll = () => {
    const m = map.current;
    if (!m) return;
    const pts: [number, number][] = [];
    feeders.forEach((f) => f.dts.forEach((d) => { if (d.lat !== null && d.lon !== null) pts.push([d.lat, d.lon]); }));
    if (pts.length) m.fitBounds(L.latLngBounds(pts), { padding: [30, 30], maxZoom: 16 });
    else m.setView([9.0765, 7.3986], 11);
  };

  const focusLabel =
    focus?.kind === "feeder"
      ? `Showing ${shortFeeder(feeders[focus.feederIndex]?.name ?? "")} only`
      : focus?.kind === "pair"
        ? `Showing the matched pair's two feeders`
        : null;

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => { setVisibleFeeder(null); onFocusChange(null); fitAll(); }}
          className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-accent"
        >
          Fit all
        </button>
        {focusLabel && (
          <span className="text-sm text-muted-foreground">
            {focusLabel} —{" "}
            <button type="button" className="font-medium text-primary underline" onClick={() => { setVisibleFeeder(null); onFocusChange(null); }}>
              show all feeders
            </button>
          </span>
        )}
      </div>
      <div ref={el} className="h-[420px] w-full rounded-lg border" />
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
        {feeders.map((f, i) => {
          const color = kmlColorToHex(ANALYZER_COLORS[i % ANALYZER_COLORS.length]!);
          const active = visibleFeeder === i;
          return (
            <button
              key={f.name}
              type="button"
              title={active ? "Click to show all feeders" : "Click to show only this feeder"}
              onClick={() => { setVisibleFeeder(active ? null : i); onFocusChange(null); }}
              className={cn("inline-flex items-center gap-1.5 rounded px-1 py-0.5 hover:bg-accent", active && "bg-accent font-bold ring-1 ring-primary")}
            >
              <span className="inline-block h-3 w-3 rounded-full" style={{ background: color }} />
              <span title={f.name}>{shortFeeder(f.name)}</span>
              <span className="text-muted-foreground">({f.dts.length})</span>
            </button>
          );
        })}
        <span className="inline-flex items-center gap-1.5 text-muted-foreground">
          <span className="inline-block h-3 w-3 rounded-full border-[3px] border-[#dc2626] bg-transparent" /> far out
        </span>
        <span className="inline-flex items-center gap-1.5 text-muted-foreground">
          <span className="relative inline-block h-3 w-3">
            <span className="absolute inset-0 rounded-full border-2 border-black bg-white" />
            {blinkOn && <span className="absolute inset-[-3px] rounded-full border-2 border-black/50" />}
          </span>
          in a duplicate pair — blinking
        </span>
        <button
          type="button"
          onClick={() => setBlinkOn(!blinkOn)}
          aria-pressed={blinkOn}
          className="rounded-md border px-2 py-0.5 text-xs font-medium hover:bg-accent"
          title="Turn the flashing duplicate markers on or off"
        >
          Blinking duplicates: {blinkOn ? "on" : "off"}
        </button>
      </div>
    </div>
  );
}
