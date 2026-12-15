import { useEffect, useMemo, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import {
  VERDICT_META, arrowEndpoints, countVerdicts, normalizeCode, recordCentre, recordLatLngs,
  recordsInBbox,
  type ArrowDirection, type BuildingSet, type Classified, type PatternHint, type Verdict,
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
 * - correction arrows either way: from the entered building to every
 *   misplaced point, or from every misplaced point back to the building
 *   code it was entered as (the focused error always; a toggle shows
 *   arrows for all filtered errors)
 * - click a building to isolate the error points that fell into it, each
 *   arrowing back to the building code it should go to (v19.1); click
 *   empty map space to clear
 * - reference users' points as small grey dots (off by default), and an
 *   optional dashed outline on buildings nobody captured (v19.1)
 */
export function BuildingCodeMap({
  set, rows, referenceRows, showReference, focusRow, onFocusRow, fitSignal,
  arrowDirection, onArrowDirection, clickedBuilding, onBuildingClick,
  buildingArrows, uncoveredRecs, hints,
}: {
  set: BuildingSet;
  /** Filtered classified rows of the users being checked. */
  rows: Classified[];
  /** Rows of users NOT being checked — reference only. */
  referenceRows: Classified[];
  showReference: boolean;
  focusRow: number | null;
  onFocusRow: (rowIndex: number | null) => void;
  /** Bump to re-fit the map to the points (new data loaded). */
  fitSignal: number;
  arrowDirection: ArrowDirection;
  onArrowDirection: (d: ArrowDirection) => void;
  /** Building code isolated by clicking it on the map, or null. */
  clickedBuilding: string | null;
  onBuildingClick: (code: string | null) => void;
  /** Building isolation is active: arrow every shown error point back to
   *  the building code it was entered as. */
  buildingArrows: boolean;
  /** Buildings with no work points to outline dashed, or null when off. */
  uncoveredRecs: number[] | null;
  /** Customer-number pattern hints by rowIndex (popup line). */
  hints: Map<number, PatternHint>;
}) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const buildingsLayer = useRef<L.LayerGroup | null>(null);
  const arrowsLayer = useRef<L.LayerGroup | null>(null);
  const pointsLayer = useRef<L.LayerGroup | null>(null);
  const referenceLayer = useRef<L.LayerGroup | null>(null);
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
  // Latest building-click callback for the once-registered map handler.
  const buildingClickRef = useRef(onBuildingClick);
  buildingClickRef.current = onBuildingClick;

  const counts = useMemo(() => countVerdicts(rows), [rows]);
  const uncoveredSet = useMemo(
    () => (uncoveredRecs ? new Set(uncoveredRecs) : null),
    [uncoveredRecs],
  );
  const clickedKey = clickedBuilding ? normalizeCode(clickedBuilding) : null;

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
    referenceLayer.current = L.layerGroup().addTo(m);
    pointsLayer.current = L.layerGroup().addTo(m);
    labelsLayer.current = L.layerGroup().addTo(m);
    m.on("moveend zoomend", () => setViewTick((t) => t + 1));
    // Clicking empty map space clears the building isolation. Building
    // polygons and points stop their clicks bubbling up to here.
    m.on("click", () => buildingClickRef.current(null));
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
    if (uncoveredSet) for (const rec of uncoveredSet) inView.add(rec);
    if (clickedKey) {
      for (const rec of set.byCode.get(clickedKey) ?? []) inView.add(rec);
    }

    for (const rec of inView) {
      const code = set.codes[rec] ?? "";
      const isClicked = clickedKey !== null && normalizeCode(code) === clickedKey;
      const enteredColor = highlights.entered.get(rec);
      const isActual = highlights.actual.has(rec);
      const isCorrect = highlights.correct.has(rec);
      const isUncovered = uncoveredSet?.has(rec) ?? false;
      const style: L.PolylineOptions = isClicked
        ? { color: "#7c3aed", weight: 5, fillColor: "#7c3aed", fillOpacity: 0.22 }
        : enteredColor
          ? { color: enteredColor, weight: 3.5, fillColor: enteredColor, fillOpacity: 0.18 }
          : isActual
            ? { color: VERDICT_META.wrong.color, weight: 3, fillColor: VERDICT_META.wrong.color, fillOpacity: 0.15 }
            : isCorrect
              ? { color: VERDICT_META.correct.color, weight: 3, fillColor: VERDICT_META.correct.color, fillOpacity: 0.18 }
              : isUncovered
                ? { color: "#f59e0b", weight: 2.5, dashArray: "6 5", fillColor: "#f59e0b", fillOpacity: 0.10 }
                : { color: "#ffffff", weight: 1.6, fillColor: "#ffffff", fillOpacity: 0.07 };
      L.polygon(recordLatLngs(set, rec), { renderer, bubblingMouseEvents: false, ...style })
        .on("click", () => buildingClickRef.current(code || null))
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
    if (clickedKey) (set.byCode.get(clickedKey) ?? []).forEach(addLabel);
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
  }, [set, highlights, viewTick, clickedKey, uncoveredSet]);

  // Reference points: small grey dots, no blinking, no arrows.
  useEffect(() => {
    const g = referenceLayer.current;
    if (!g) return;
    g.clearLayers();
    if (!showReference) return;
    const renderer = L.canvas({ padding: 0.5 });
    for (const r of referenceRows) {
      if (r.lat === null || r.lon === null) continue;
      const popup =
        `<div style="font-family:inherit;min-width:200px"><strong>${esc(r.username)}</strong> — reference only (not being checked)<br/>` +
        `<b>Entered code:</b> ${esc(r.enteredCode || "(blank)")}<br/>` +
        (r.actualCodes.length ? `<b>Point sits in:</b> ${esc(r.actualCodes.join(", "))}<br/>` : "") +
        (r.customerNo !== null ? `<b>Customer no:</b> ${r.customerNo}<br/>` : "") +
        `<b>Location:</b> ${r.lat.toFixed(6)}, ${r.lon.toFixed(6)}</div>`;
      L.circleMarker([r.lat, r.lon], {
        renderer,
        bubblingMouseEvents: false,
        radius: 4,
        color: "#ffffff",
        weight: 1.2,
        fillColor: "#9ca3af",
        fillOpacity: 0.9,
      }).bindPopup(popup).addTo(g);
    }
  }, [referenceRows, showReference]);

  // Points.
  useEffect(() => {
    const g = pointsLayer.current;
    if (!g) return;
    g.clearLayers();
    const renderer = L.canvas({ padding: 0.5 });
    for (const r of rows) {
      if (r.lat === null || r.lon === null) continue;
      const meta = VERDICT_META[r.verdict];
      const hint = hints.get(r.rowIndex);
      const popup =
        `<div style="font-family:inherit;min-width:200px"><strong>${esc(r.username)}</strong> — ${meta.label}<br/>` +
        `<b>Entered code:</b> ${esc(r.enteredCode || "(blank)")}${r.codeFixed ? ` <i>(fixed to ${esc(r.canonicalCode ?? "")})</i>` : ""}<br/>` +
        (r.actualCodes.length ? `<b>Point sits in:</b> ${esc(r.actualCodes.join(", "))}<br/>` : r.verdict === "no-building" ? `<b>Point sits in:</b> no building<br/>` : "") +
        (r.distanceM !== null ? `<b>Distance to entered building:</b> ${r.distanceM.toFixed(1)} m<br/>` : "") +
        (r.customerNo !== null ? `<b>Customer no:</b> ${r.customerNo}<br/>` : "") +
        (hint ? `<b>Pattern:</b> ${esc(hint.label)}<br/>` : "") +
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
            bubblingMouseEvents: false,
            radius: r.verdict === "correct" ? 6 : 7.5,
            color: "#ffffff",
            weight: 2,
            fillColor: meta.color,
            fillOpacity: 0.95,
          });
      marker.bindPopup(popup).on("click", () => onFocusRow(r.rowIndex)).addTo(g);
    }
  }, [rows, blinkOn, onFocusRow, hints]);

  // Correction arrows. Building isolation arrows every shown error point
  // back to the building code it was entered as; otherwise the direction
  // toggle governs the focused error and the all-errors arrows.
  const arrowSpec = useMemo(() => {
    const errs = rows.filter((r) => arrowEndpoints(r, "building-to-point") !== null);
    if (buildingArrows) {
      return { list: errs.slice(0, MAX_ARROWS), direction: "point-to-building" as ArrowDirection, chip: false };
    }
    if (allArrows) {
      return { list: errs.slice(0, MAX_ARROWS), direction: arrowDirection, chip: false };
    }
    const focused = errs.find((r) => r.rowIndex === focusRow);
    return { list: focused ? [focused] : [], direction: arrowDirection, chip: true };
  }, [rows, buildingArrows, allArrows, arrowDirection, focusRow]);

  useEffect(() => {
    const g = arrowsLayer.current;
    if (!g) return;
    g.clearLayers();
    for (const r of arrowSpec.list) {
      const ends = arrowEndpoints(r, arrowSpec.direction);
      if (!ends) continue;
      const color = VERDICT_META[r.verdict].color;
      const { from, to } = ends;
      L.polyline([from, to], { color, weight: 3.5, opacity: 0.95, interactive: false }).addTo(g);
      // Arrowhead at the head end, rotated to the direction of travel.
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
      // focused arrow; with arrows for many errors the chips would bury
      // the map, and the building labels already name the buildings.
      if (arrowSpec.chip && r.nearest) {
        L.marker([r.nearest.lat, r.nearest.lon], {
          interactive: false,
          icon: L.divIcon({
            className: "bc-chip-wrap",
            html: `<span class="bc-code-chip">${esc(r.canonicalCode ?? r.enteredCode)}</span>`,
            iconSize: [0, 0],
          }),
        }).addTo(g);
      }
    }
  }, [arrowSpec]);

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
          title="Draw a correction arrow for every misplaced point currently shown"
        >
          Arrows for all errors: {allArrows ? "on" : "off"}
        </button>
        <span className="inline-flex overflow-hidden rounded-md border" role="group" aria-label="Arrow direction">
          <button
            type="button"
            aria-pressed={arrowDirection === "building-to-point"}
            onClick={() => onArrowDirection("building-to-point")}
            className={cn("px-3 py-1.5 text-sm font-medium", arrowDirection === "building-to-point" ? "bg-primary text-primary-foreground" : "hover:bg-accent")}
            title="Arrows run from the entered building to every misplaced point"
          >
            Building → point
          </button>
          <button
            type="button"
            aria-pressed={arrowDirection === "point-to-building"}
            onClick={() => onArrowDirection("point-to-building")}
            className={cn("px-3 py-1.5 text-sm font-medium", arrowDirection === "point-to-building" ? "bg-primary text-primary-foreground" : "hover:bg-accent")}
            title="Arrows run from every misplaced point back to the building code it was entered as"
          >
            Point → building
          </button>
        </span>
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
        {showReference && (
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-3 w-3 rounded-full border-2 border-white shadow" style={{ background: "#9ca3af" }} />
            <b>Reference</b>
            <span className="text-muted-foreground">users not being checked ({referenceRows.length})</span>
          </span>
        )}
        {uncoveredRecs && (
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-3 w-5 rounded-sm border-2 border-dashed shadow" style={{ borderColor: "#f59e0b" }} />
            <b>No work points</b>
            <span className="text-muted-foreground">buildings nobody captured ({uncoveredRecs.length})</span>
          </span>
        )}
      </div>
      {truncated && (
        <p className="mt-1 text-xs text-muted-foreground">
          Too many buildings in view to draw them all — showing the first {MAX_BUILDINGS_DRAWN.toLocaleString()}. Zoom in to see the rest.
        </p>
      )}
      {(allArrows || buildingArrows) && arrowSpec.list.length >= MAX_ARROWS && (
        <p className="mt-1 text-xs text-muted-foreground">
          Showing arrows for the first {MAX_ARROWS} errors — filter by username or DT to see the rest.
        </p>
      )}
    </div>
  );
}
