import { useEffect, useMemo, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import {
  VERDICT_META, countVerdicts, recordCentre, recordLatLngs, recordsInBbox,
  type BuildingSet, type Classified, type Verdict,
} from "@/lib/buildingCode";
import { cn } from "@/lib/utils";

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

const SATELLITE_URL = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
const SATELLITE_ATTR = "Tiles &copy; Esri — Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community";
const STREETS_URL = "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png";
const STREETS_ATTR = "&copy; OpenStreetMap contributors";
const BASEMAP_KEY = "bcAnalyzerBasemap";
const MAX_BUILDINGS_DRAWN = 4000;
const MAX_LABELS = 90;
const MAX_ARROWS = 300;

type Basemap = "satellite" | "streets";

/**
 * Leaflet map for the Building Code Analyzer — same pattern as the DT
 * Analyzer map (preferCanvas, Abuja centre), plus:
 * - Esri World Imagery satellite basemap (free, no key) with an
 *   OpenStreetMap streets toggle; satellite is the default so staff can
 *   see the actual roofs
 * - building polygons only near the work / in the viewport (the shapefile
 *   has ~228k buildings — never drawn all at once), bold outlines, and
 *   building-code labels on the buildings that matter
 * - correct points green, borderline amber, wrong points blinking hard
 * - an arrow from the entered building to each misplaced point (the
 *   focused error always; a toggle shows arrows for all filtered errors)
 */
export function BuildingCodeMap({
  set, rows, focusRow, onFocusRow, fitSignal,
}: {
  set: BuildingSet;
  /** Filtered classified rows to show. */
  rows: Classified[];
  focusRow: number | null;
  onFocusRow: (rowIndex: number | null) => void;
  /** Bump to re-fit the map to the points (new data loaded). */
  fitSignal: number;
}) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const buildingsLayer = useRef<L.LayerGroup | null>(null);
  const arrowsLayer = useRef<L.LayerGroup | null>(null);
  const pointsLayer = useRef<L.LayerGroup | null>(null);
  const labelsLayer = useRef<L.LayerGroup | null>(null);
  const tileLayer = useRef<L.TileLayer | null>(null);
  const [basemap, setBasemap] = useState<Basemap>(() => {
    try { return localStorage.getItem(BASEMAP_KEY) === "streets" ? "streets" : "satellite"; }
    catch { return "satellite"; }
  });
  const [blinkOn, setBlinkOn] = useState(true);
  const [allArrows, setAllArrows] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [viewTick, setViewTick] = useState(0);

  const counts = useMemo(() => countVerdicts(rows), [rows]);

  /** Building highlight sets derived from the filtered rows. */
  const highlights = useMemo(() => {
    const entered = new Map<number, string>(); // rec → outline colour
    const actual = new Set<number>();
    const correct = new Set<number>();
    const rank = (c: string) => (c === VERDICT_META.wrong.color ? 3 : c === VERDICT_META["no-building"].color ? 2 : 1);
    for (const r of rows) {
      if (r.verdict === "correct" && r.insideRec !== null) correct.add(r.insideRec);
      if (r.verdict === "wrong") r.actualRecs.forEach((rec) => actual.add(rec));
      if (r.verdict === "wrong" || r.verdict === "no-building" || r.verdict === "borderline") {
        const color = VERDICT_META[r.verdict].color;
        for (const rec of r.enteredRecs) {
          const prev = entered.get(rec);
          if (!prev || rank(color) > rank(prev)) entered.set(rec, color);
        }
      }
    }
    return { entered, actual, correct };
  }, [rows]);

  // Map init (once).
  useEffect(() => {
    if (!el.current || map.current) return;
    const m = L.map(el.current, { preferCanvas: true, maxZoom: 20 }).setView([9.0765, 7.3986], 12); // Abuja
    map.current = m;
    buildingsLayer.current = L.layerGroup().addTo(m);
    arrowsLayer.current = L.layerGroup().addTo(m);
    pointsLayer.current = L.layerGroup().addTo(m);
    labelsLayer.current = L.layerGroup().addTo(m);
    m.on("moveend zoomend", () => setViewTick((t) => t + 1));
    return () => {
      m.remove();
      map.current = null;
    };
  }, []);

  // Basemap layer.
  useEffect(() => {
    const m = map.current;
    if (!m) return;
    if (tileLayer.current) tileLayer.current.remove();
    tileLayer.current = basemap === "satellite"
      ? L.tileLayer(SATELLITE_URL, { attribution: SATELLITE_ATTR, maxNativeZoom: 18, maxZoom: 20 })
      : L.tileLayer(STREETS_URL, { attribution: STREETS_ATTR, maxNativeZoom: 19, maxZoom: 20 });
    tileLayer.current.addTo(m);
    tileLayer.current.bringToBack();
    try { localStorage.setItem(BASEMAP_KEY, basemap); } catch { /* private mode */ }
  }, [basemap]);

  const fitPoints = () => {
    const m = map.current;
    if (!m) return;
    const pts = rows.filter((r) => r.lat !== null).map((r) => [r.lat!, r.lon!] as [number, number]);
    if (pts.length) m.fitBounds(L.latLngBounds(pts), { padding: [40, 40], maxZoom: 18 });
  };

  // Fit when new data arrives.
  useEffect(() => {
    if (fitSignal > 0) fitPoints();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitSignal]);

  // Buildings + labels for the current viewport.
  useEffect(() => {
    const m = map.current, g = buildingsLayer.current, lg = labelsLayer.current;
    if (!m || !g || !lg) return;
    g.clearLayers();
    lg.clearLayers();
    const b = m.getBounds().pad(0.15);
    const { indices, truncated: cut } = recordsInBbox(
      set, b.getWest(), b.getSouth(), b.getEast(), b.getNorth(), MAX_BUILDINGS_DRAWN,
    );
    setTruncated(cut);
    const renderer = L.canvas({ padding: 0.5 });
    const inView = new Set(indices);
    // Row-related buildings are always drawn, even if the viewport cap cut them.
    for (const rec of [...highlights.entered.keys(), ...highlights.actual, ...highlights.correct]) inView.add(rec);

    for (const rec of inView) {
      const enteredColor = highlights.entered.get(rec);
      const isActual = highlights.actual.has(rec);
      const isCorrect = highlights.correct.has(rec);
      const style: L.PolylineOptions = enteredColor
        ? { color: enteredColor, weight: 3.5, fillColor: enteredColor, fillOpacity: 0.18 }
        : isActual
          ? { color: VERDICT_META.wrong.color, weight: 3, fillColor: VERDICT_META.wrong.color, fillOpacity: 0.15 }
          : isCorrect
            ? { color: VERDICT_META.correct.color, weight: 3, fillColor: VERDICT_META.correct.color, fillOpacity: 0.18 }
            : { color: "#ffffff", weight: 1.6, fillColor: "#ffffff", fillOpacity: 0.07 };
      L.polygon(recordLatLngs(set, rec), { renderer, ...style })
        .bindPopup(`<div style="font-family:inherit"><strong>Building ${esc(set.codes[rec] || "(no code)")}</strong></div>`)
        .addTo(g);
    }

    // Labels: row-related buildings first (entered, then actual, then
    // correct), then the rest of the viewport when zoomed right in. Capped
    // hard — building codes are long and the buildings are dense, so more
    // labels than this is a wall of text, not information.
    const labelRecs: number[] = [];
    const seenLabel = new Set<number>();
    const addLabel = (rec: number) => {
      if (seenLabel.has(rec) || labelRecs.length >= MAX_LABELS) return;
      seenLabel.add(rec);
      labelRecs.push(rec);
    };
    if (m.getZoom() >= 17) {
      highlights.entered.forEach((_, rec) => addLabel(rec));
      highlights.actual.forEach(addLabel);
      highlights.correct.forEach(addLabel);
    }
    if (m.getZoom() >= 18) indices.forEach(addLabel);
    for (const rec of labelRecs) {
      const code = set.codes[rec];
      if (!code) continue;
      L.marker(recordCentre(set, rec), {
        interactive: false,
        icon: L.divIcon({ className: "bc-label-wrap", html: `<span class="bc-label">${esc(code)}</span>`, iconSize: [0, 0] }),
      }).addTo(lg);
    }
  }, [set, highlights, viewTick]);

  // Points.
  useEffect(() => {
    const g = pointsLayer.current;
    if (!g) return;
    g.clearLayers();
    const renderer = L.canvas({ padding: 0.5 });
    for (const r of rows) {
      if (r.lat === null || r.lon === null) continue;
      const meta = VERDICT_META[r.verdict];
      const popup =
        `<div style="font-family:inherit;min-width:200px"><strong>${esc(r.username)}</strong> — ${meta.label}<br/>` +
        `<b>Entered code:</b> ${esc(r.enteredCode || "(blank)")}${r.codeFixed ? ` <i>(fixed to ${esc(r.canonicalCode ?? "")})</i>` : ""}<br/>` +
        (r.actualCodes.length ? `<b>Point sits in:</b> ${esc(r.actualCodes.join(", "))}<br/>` : r.verdict === "no-building" ? `<b>Point sits in:</b> no building<br/>` : "") +
        (r.distanceM !== null ? `<b>Distance to entered building:</b> ${r.distanceM.toFixed(1)} m<br/>` : "") +
        (r.dtId ? `<b>DT:</b> ${esc(r.dtId)}<br/>` : "") +
        (r.customer ? `<b>Customer:</b> ${esc(r.customer)}<br/>` : "") +
        (r.time ? `<b>Time:</b> ${esc(r.time)}<br/>` : "") +
        `<b>Location:</b> ${r.lat.toFixed(6)}, ${r.lon.toFixed(6)}</div>`;
      const blinking = blinkOn && (r.verdict === "wrong" || r.verdict === "no-building");
      const marker = blinking
        ? L.marker([r.lat, r.lon], {
            icon: L.divIcon({
              className: "bc-err-marker",
              html: `<span class="bc-err-pulse" style="border-color:${meta.color}"></span><span class="bc-err-dot" style="background:${meta.color}"></span>`,
              iconSize: [28, 28],
              iconAnchor: [14, 14],
            }),
          })
        : L.circleMarker([r.lat, r.lon], {
            renderer,
            radius: r.verdict === "correct" ? 6 : 7.5,
            color: "#ffffff",
            weight: 2,
            fillColor: meta.color,
            fillOpacity: 0.95,
          });
      marker.bindPopup(popup).on("click", () => onFocusRow(r.rowIndex)).addTo(g);
    }
  }, [rows, blinkOn, onFocusRow]);

  // Arrows from the entered building to misplaced points.
  const arrowRows = useMemo(() => {
    const errs = rows.filter((r) => r.nearest && r.lat !== null && r.verdict !== "correct");
    if (allArrows) return errs.slice(0, MAX_ARROWS);
    const focused = errs.find((r) => r.rowIndex === focusRow);
    return focused ? [focused] : [];
  }, [rows, allArrows, focusRow]);

  useEffect(() => {
    const g = arrowsLayer.current;
    if (!g) return;
    g.clearLayers();
    for (const r of arrowRows) {
      const color = VERDICT_META[r.verdict].color;
      const from: [number, number] = [r.nearest!.lat, r.nearest!.lon];
      const to: [number, number] = [r.lat!, r.lon!];
      L.polyline([from, to], { color, weight: 3.5, opacity: 0.95 }).addTo(g);
      // Arrowhead at the point, rotated to the direction of travel.
      const dLon = (to[1] - from[1]) * Math.cos((to[0] * Math.PI) / 180);
      const dLat = to[0] - from[0];
      const deg = (Math.atan2(dLon, dLat) * 180) / Math.PI;
      L.marker(to, {
        interactive: false,
        icon: L.divIcon({
          className: "bc-arrow-wrap",
          html: `<span class="bc-arrow" style="border-bottom-color:${color};transform:rotate(${deg.toFixed(1)}deg)"></span>`,
          iconSize: [0, 0],
        }),
      }).addTo(g);
      // The entered code, pinned on its building — only for the single
      // focused arrow; with arrows for all errors the chips would bury
      // the map, and the building labels already name the buildings.
      if (!allArrows) {
        L.marker(from, {
          interactive: false,
          icon: L.divIcon({
            className: "bc-chip-wrap",
            html: `<span class="bc-code-chip">${esc(r.canonicalCode ?? r.enteredCode)}</span>`,
            iconSize: [0, 0],
          }),
        }).addTo(g);
      }
    }
  }, [arrowRows, allArrows]);

  // Zoom to the focused error (building + point both in frame).
  useEffect(() => {
    const m = map.current;
    if (!m || focusRow === null) return;
    const r = rows.find((x) => x.rowIndex === focusRow);
    if (!r || r.lat === null || r.lon === null) return;
    if (r.nearest) {
      m.fitBounds(L.latLngBounds([[r.lat, r.lon], [r.nearest.lat, r.nearest.lon]]), { padding: [70, 70], maxZoom: 19 });
    } else {
      m.setView([r.lat, r.lon], Math.max(m.getZoom(), 18));
    }
  }, [focusRow, rows]);

  const legend: [Verdict, string][] = [
    ["correct", "inside its building"],
    ["borderline", "just outside the wall"],
    ["wrong", "inside a different building"],
    ["no-building", "in no building"],
    ["no-code", "code not in shapefile"],
  ];

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <button type="button" onClick={fitPoints} className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-accent">
          Fit points
        </button>
        <span className="inline-flex overflow-hidden rounded-md border" role="group" aria-label="Basemap">
          {(["satellite", "streets"] as Basemap[]).map((b) => (
            <button
              key={b}
              type="button"
              aria-pressed={basemap === b}
              onClick={() => setBasemap(b)}
              className={cn("px-3 py-1.5 text-sm font-medium capitalize", basemap === b ? "bg-primary text-primary-foreground" : "hover:bg-accent")}
            >
              {b === "satellite" ? "🛰 Satellite" : "Streets"}
            </button>
          ))}
        </span>
        <button
          type="button"
          aria-pressed={allArrows}
          onClick={() => setAllArrows(!allArrows)}
          className={cn("rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-accent", allArrows && "bg-accent font-bold ring-1 ring-primary")}
          title="Draw an arrow from the entered building to every misplaced point currently shown"
        >
          Arrows for all errors: {allArrows ? "on" : "off"}
        </button>
        <button
          type="button"
          aria-pressed={blinkOn}
          onClick={() => setBlinkOn(!blinkOn)}
          className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-accent"
          title="Turn the flashing error points on or off"
        >
          Blinking errors: {blinkOn ? "on" : "off"}
        </button>
        {focusRow !== null && (
          <span className="text-sm text-muted-foreground">
            Showing one error's arrow —{" "}
            <button type="button" className="font-medium text-primary underline" onClick={() => onFocusRow(null)}>
              clear
            </button>
          </span>
        )}
      </div>
      <div ref={el} className="h-[520px] w-full rounded-lg border" />
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
        {legend.map(([v, note]) => (
          <span key={v} className="inline-flex items-center gap-1.5">
            <span className="inline-block h-3 w-3 rounded-full border-2 border-white shadow" style={{ background: VERDICT_META[v].color }} />
            <b>{VERDICT_META[v].label}</b>
            <span className="text-muted-foreground">{note} ({counts[v]})</span>
          </span>
        ))}
      </div>
      {truncated && (
        <p className="mt-1 text-xs text-muted-foreground">
          Too many buildings in view to draw them all — showing the first {MAX_BUILDINGS_DRAWN.toLocaleString()}. Zoom in to see the rest.
        </p>
      )}
      {allArrows && arrowRows.length >= MAX_ARROWS && (
        <p className="mt-1 text-xs text-muted-foreground">
          Showing arrows for the first {MAX_ARROWS} errors — filter by username or DT to see the rest.
        </p>
      )}
    </div>
  );
}
