import { useMemo, useRef, useState } from "react";
import { Building2, Download, FileDown, RotateCcw } from "lucide-react";
import * as XLSX from "xlsx";
import { Button } from "@/components/ui/button";
import { BuildingCodeMap } from "./BuildingCodeMap";
import {
  VERDICT_META, classifyWork, countVerdicts, errorExportRows, errorsCsv, loadBuildingShapefile,
  parseWorkRows, summarizeByUsername,
  type BuildingSet, type Classified, type DetectedColumns, type Verdict, type WorkRow,
} from "@/lib/buildingCode";
import { collectAnalyzerFiles, downloadBlob, downloadText, parseSpreadsheetBuffer } from "@/lib/field/dtAnalyzer";
import { cn } from "@/lib/utils";

const MAX_ERROR_ROWS = 500;
const TOLERANCE_KEY = "bcAnalyzerToleranceM";
const FIX_KEY = "bcAnalyzerFixCodes";
const VERDICTS: Verdict[] = ["correct", "borderline", "wrong", "no-building", "no-code", "no-coords"];

const storedNumber = (key: string, fallback: number) => {
  try {
    const v = parseFloat(localStorage.getItem(key) ?? "");
    return isFinite(v) ? v : fallback;
  } catch { return fallback; }
};
const storedBool = (key: string, fallback: boolean) => {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === "1";
  } catch { return fallback; }
};

/**
 * Building Code Analyzer — cross-references field work rows against the
 * building-footprint shapefile: a point counts as correct only when it
 * falls inside the boundary of the building whose code was typed.
 *
 * Local only, like the Underground DT Analyzer: no sign-in, no cloud reads
 * or writes, files are uploaded each session and held in this browser —
 * so no Firebase rules change is needed for this page.
 */
export function BuildingCodeAnalyzer() {
  const [set, setSet] = useState<BuildingSet | null>(null);
  const [progress, setProgress] = useState<{ fraction: number; label: string } | null>(null);
  const [shapeMsg, setShapeMsg] = useState("");
  const [work, setWork] = useState<WorkRow[]>([]);
  const [workName, setWorkName] = useState("");
  const [detected, setDetected] = useState<DetectedColumns | null>(null);
  const [workMsg, setWorkMsg] = useState("");
  const [busyWork, setBusyWork] = useState(false);
  const [toleranceM, setToleranceM] = useState(() => storedNumber(TOLERANCE_KEY, 5));
  const [fixCodes, setFixCodes] = useState(() => storedBool(FIX_KEY, true));
  const [selUsers, setSelUsers] = useState<Set<string> | null>(null);
  const [selDts, setSelDts] = useState<Set<string> | null>(null);
  const [selVerdicts, setSelVerdicts] = useState<Set<Verdict> | null>(null);
  const [focusRow, setFocusRow] = useState<number | null>(null);
  const [fitSignal, setFitSignal] = useState(0);
  const shapeRef = useRef<HTMLInputElement>(null);
  const workRef = useRef<HTMLInputElement>(null);
  const mapRef = useRef<HTMLDivElement>(null);

  const classified = useMemo<Classified[]>(
    () => (set && work.length ? classifyWork(set, work, { toleranceM, fixCodes }) : []),
    [set, work, toleranceM, fixCodes],
  );
  const usernames = useMemo(() => [...new Set(classified.map((r) => r.username))].sort(), [classified]);
  const dtIds = useMemo(() => [...new Set(classified.map((r) => r.dtId).filter(Boolean))].sort(), [classified]);
  const filtered = useMemo(
    () => classified.filter((r) =>
      (!selUsers || selUsers.has(r.username)) &&
      (!selDts || selDts.has(r.dtId)) &&
      (!selVerdicts || selVerdicts.has(r.verdict))),
    [classified, selUsers, selDts, selVerdicts],
  );
  const counts = useMemo(() => countVerdicts(filtered), [filtered]);
  const allCounts = useMemo(() => countVerdicts(classified), [classified]);
  const summary = useMemo(() => summarizeByUsername(classified), [classified]);
  const errors = useMemo(
    () => filtered.filter((r) => r.verdict !== "correct")
      .sort((a, b) => (b.distanceM ?? -1) - (a.distanceM ?? -1)),
    [filtered],
  );
  const hasNoCoords = allCounts["no-coords"] > 0;

  async function handleShapefile(list: FileList | File[] | null) {
    if (!list || !list.length) return;
    setShapeMsg("");
    setProgress({ fraction: 0, label: "Reading shapefile…" });
    try {
      const loaded = await loadBuildingShapefile([...list], (fraction, label) => setProgress({ fraction, label }));
      setSet(loaded);
      setFocusRow(null);
      setFitSignal((s) => s + 1);
    } catch (e) {
      setShapeMsg(`Could not read that shapefile: ${(e as Error).message}`);
    } finally {
      setProgress(null);
    }
  }

  async function handleWork(list: FileList | File[] | null) {
    if (!list || !list.length) return;
    setBusyWork(true);
    setWorkMsg("");
    try {
      const { items, skipped } = await collectAnalyzerFiles([...list]);
      if (!items.length) {
        setWorkMsg(`No Excel or CSV file found.${skipped.length ? ` Skipped: ${skipped.slice(0, 5).join(", ")}` : ""}`);
        return;
      }
      const all: WorkRow[] = [];
      const problems: string[] = [];
      let firstDetected: DetectedColumns | null = null;
      for (const it of items) {
        const rows = await parseSpreadsheetBuffer(it.buf);
        const parsed = parseWorkRows(rows);
        if (parsed.error) { problems.push(`${it.name}: ${parsed.error}`); continue; }
        if (!firstDetected) firstDetected = parsed.detected;
        for (const w of parsed.work) all.push({ ...w, rowIndex: all.length });
      }
      if (!all.length) {
        setWorkMsg(problems.join("\n") || "No work rows found in that file.");
        return;
      }
      setWork(all);
      setWorkName(items.map((i) => i.name).join(", "));
      setDetected(firstDetected);
      setSelUsers(null);
      setSelDts(null);
      setSelVerdicts(null);
      setFocusRow(null);
      setFitSignal((s) => s + 1);
      setWorkMsg(problems.join("\n"));
    } catch (e) {
      setWorkMsg(`Could not read that file: ${(e as Error).message}`);
    } finally {
      setBusyWork(false);
    }
  }

  const reset = () => {
    setSet(null);
    setWork([]);
    setWorkName("");
    setDetected(null);
    setShapeMsg("");
    setWorkMsg("");
    setSelUsers(null);
    setSelDts(null);
    setSelVerdicts(null);
    setFocusRow(null);
  };

  const updateTolerance = (v: number) => {
    setToleranceM(v);
    try { localStorage.setItem(TOLERANCE_KEY, String(v)); } catch { /* private mode */ }
  };
  const updateFixCodes = (v: boolean) => {
    setFixCodes(v);
    try { localStorage.setItem(FIX_KEY, v ? "1" : "0"); } catch { /* private mode */ }
  };

  const toggleIn = <T,>(sel: Set<T> | null, all: T[], value: T): Set<T> | null => {
    const next = new Set(sel ?? all);
    if (next.has(value)) next.delete(value); else next.add(value);
    return next.size === all.length ? null : next;
  };

  const focusError = (rowIndex: number) => {
    setFocusRow(rowIndex);
    mapRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const exportExcel = () => {
    const ws = XLSX.utils.json_to_sheet(errorExportRows(errors));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Building code errors");
    const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
    downloadBlob("building_code_errors.xlsx", new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  };

  const stats: [number, string, string?][] = [
    [counts.total, "work points shown"],
    [counts.correct, "✓ correct", VERDICT_META.correct.color],
    [counts.borderline, "⚠ borderline", VERDICT_META.borderline.color],
    [counts.wrong, "✗ wrong building", VERDICT_META.wrong.color],
    [counts["no-building"], "✗ in no building", VERDICT_META["no-building"].color],
    [counts["no-code"], "? code not in shapefile", VERDICT_META["no-code"].color],
  ];
  if (hasNoCoords) stats.push([counts["no-coords"], "no GPS", VERDICT_META["no-coords"].color]);

  const dropZone = (
    title: string, hint: string, accept: string, label: string,
    ref: React.RefObject<HTMLInputElement | null>, onFiles: (f: FileList | File[] | null) => void,
    done: string | null,
  ) => (
    <div
      role="button"
      tabIndex={0}
      aria-label={label}
      onClick={() => ref.current?.click()}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); ref.current?.click(); } }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => { e.preventDefault(); onFiles(e.dataTransfer.files); }}
      className={cn("cursor-pointer rounded-lg border-2 border-dashed bg-card p-5 text-center hover:border-primary", done && "border-solid border-primary/50")}
    >
      <strong className="block text-base">{title}</strong>
      <span className="text-sm text-muted-foreground">{hint}</span>
      {done && <span className="mt-2 block text-sm font-medium text-primary">✓ {done}</span>}
      <div className="mt-3">
        <Button type="button" variant={done ? "outline" : "default"} onClick={(e) => { e.stopPropagation(); ref.current?.click(); }}>
          {done ? "Replace" : "Choose file"}
        </Button>
      </div>
      <input
        ref={ref}
        type="file"
        multiple
        accept={accept}
        aria-label={label}
        className="hidden"
        onChange={(e) => { onFiles(e.target.files); e.target.value = ""; }}
      />
    </div>
  );

  const filterChips = <T extends string>(
    title: string, values: T[], sel: Set<T> | null, onToggle: (v: T) => void,
    label: (v: T) => string, color?: (v: T) => string | undefined,
  ) => (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="text-sm font-medium">{title}:</span>
      {values.map((v) => {
        const on = !sel || sel.has(v);
        return (
          <button
            key={v}
            type="button"
            aria-pressed={on}
            onClick={() => onToggle(v)}
            className={cn(
              "rounded-full border px-2.5 py-1 text-xs font-medium",
              on ? "bg-primary text-primary-foreground" : "text-muted-foreground opacity-60 hover:bg-accent",
            )}
            style={on && color?.(v) ? { background: color(v), borderColor: color(v) } : undefined}
          >
            {label(v)}
          </button>
        );
      })}
    </div>
  );

  return (
    <div className="space-y-6">
      <div>
        <h2 className="flex items-center gap-2 text-lg font-bold"><Building2 className="h-5 w-5" /> Building Code Analyzer</h2>
        <p className="mt-1 max-w-[78ch] text-sm text-muted-foreground">
          Upload the building-footprint shapefile and the work data (Excel or CSV with username, building_code and coordinates).
          Every point is checked against the boundary of the building whose code was typed: correct points stay green, mistakes
          blink red with an arrow from the entered building to where the point actually sits. Works on uploaded files only —
          nothing is kept on the cloud, no sign-in needed; upload the files each time you use it.
        </p>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <div>
          {dropZone(
            "1. Building shapefile",
            "The footprint zip (.shp + .dbf inside), or the .shp and .dbf together",
            ".zip,.shp,.dbf",
            "Choose building shapefile",
            shapeRef,
            (f) => void handleShapefile(f),
            set ? `${set.count.toLocaleString()} buildings · ${set.uniqueCodes.toLocaleString()} codes` : null,
          )}
          {progress && (
            <div className="mt-2">
              <div className="h-2.5 overflow-hidden rounded-full bg-secondary">
                <div className="h-full bg-primary transition-[width]" style={{ width: `${Math.round(progress.fraction * 100)}%` }} />
              </div>
              <p className="mt-1 text-sm text-muted-foreground" role="status">{progress.label}</p>
            </div>
          )}
          {set && !progress && (
            <p className="mt-2 text-sm text-muted-foreground">
              Read {set.count.toLocaleString()} buildings ({set.uniqueCodes.toLocaleString()} building codes) from {set.sourceName} in{" "}
              {(set.parseMs / 1000).toFixed(1)} s — held in this browser only.
            </p>
          )}
          {shapeMsg && <p role="status" className="mt-2 whitespace-pre-line text-sm text-destructive">{shapeMsg}</p>}
        </div>
        <div>
          {dropZone(
            "2. Work data",
            "Excel or CSV with username, building_code, long_x, lat_y (DT ID if you have it)",
            ".xlsx,.xls,.csv,.zip",
            "Choose work data file",
            workRef,
            (f) => void handleWork(f),
            work.length ? `${work.length.toLocaleString()} work rows — ${workName}` : null,
          )}
          {busyWork && <p className="mt-2 text-sm text-muted-foreground">Reading work file…</p>}
          {detected && work.length > 0 && (
            <p className="mt-2 text-sm text-muted-foreground">
              Columns found:{" "}
              {([
                ["username", detected.username], ["building code", detected.buildingCode],
                ["longitude", detected.lon], ["latitude", detected.lat],
                ["DT ID", detected.dtId], ["feeder", detected.feeder],
                ["time", detected.time], ["customer", detected.customer],
              ] as [string, string | null][])
                .map(([label, col]) => (col ? `${label} = “${col}”` : `${label} = —`))
                .join(" · ")}
            </p>
          )}
          {workMsg && <p role="status" className="mt-2 whitespace-pre-line text-sm text-destructive">{workMsg}</p>}
        </div>
      </div>

      {set && work.length > 0 && (
        <>
          <div className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-3 lg:grid-cols-6">
            {stats.map(([n, l, color]) => (
              <div key={l} className="bg-card px-4 py-3">
                <b className="block font-mono text-2xl font-medium" style={color ? { color } : undefined}>{n.toLocaleString()}</b>
                <small className="text-muted-foreground">{l}</small>
              </div>
            ))}
          </div>
          <p className="-mt-3 text-sm text-muted-foreground">
            {allCounts.total.toLocaleString()} work points checked
            {allCounts.codeFixed > 0 && <> · {allCounts.codeFixed} code{allCounts.codeFixed === 1 ? "" : "s"} matched after fixing case/spacing</>}
            {(selUsers || selDts || selVerdicts) && <> · filters on — showing {counts.total.toLocaleString()}</>}
          </p>

          <div className="space-y-2 rounded-lg border bg-card p-4">
            {filterChips("Username", usernames, selUsers,
              (u) => setSelUsers(toggleIn(selUsers, usernames, u)),
              (u) => `${u} (${classified.filter((r) => r.username === u).length})`)}
            {dtIds.length > 0 && filterChips("DT code", dtIds, selDts,
              (d) => setSelDts(toggleIn(selDts, dtIds, d)),
              (d) => `${d} (${classified.filter((r) => r.dtId === d).length})`)}
            {filterChips("Verdict", VERDICTS.filter((v) => v !== "no-coords" || hasNoCoords), selVerdicts,
              (v) => setSelVerdicts(toggleIn(selVerdicts, VERDICTS, v)),
              (v) => `${VERDICT_META[v].label} (${allCounts[v]})`,
              (v) => VERDICT_META[v].color)}
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 pt-1 text-sm">
              <label>
                Borderline within{" "}
                <input
                  type="number" min={0} step={1} value={toleranceM}
                  onChange={(e) => updateTolerance(Math.max(0, parseFloat(e.target.value) || 0))}
                  className="w-[64px] rounded-md border bg-background px-2 py-1"
                  aria-label="Borderline tolerance in metres"
                />{" "}
                m of the wall
              </label>
              <label className="inline-flex items-center gap-2">
                <input type="checkbox" checked={fixCodes} onChange={(e) => updateFixCodes(e.target.checked)} />
                Fix code case/spacing when matching
              </label>
              <span className="text-xs text-muted-foreground">
                Strict count: turn fixing off and set the tolerance to 0.
              </span>
              <span className="flex-1" />
              <Button variant="outline" onClick={reset}><RotateCcw className="mr-1 h-4 w-4" /> Start over</Button>
            </div>
          </div>

          <section ref={mapRef}>
            <h3 className="mb-2 text-base font-bold">Map — satellite, building codes and mistakes</h3>
            <BuildingCodeMap set={set} rows={filtered} focusRow={focusRow} onFocusRow={setFocusRow} fitSignal={fitSignal} />
            <p className="mt-1 text-xs text-muted-foreground">
              Building outlines are drawn around the work, with the building code written on each building that matters
              (zoom right in to label every building in view). Green points sit inside their entered building; red points
              blink because they sit in a different building — the arrow runs from the entered building to the point, with
              the entered code pinned on its building. Click an error in the list below (or a point) to zoom to it.
            </p>
          </section>

          <section>
            <h3 className="mb-2 text-base font-bold">Summary by username</h3>
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full min-w-[720px] border-collapse bg-card text-sm">
                <thead><tr className="border-b text-left text-muted-foreground">
                  <th className="px-3 py-2 font-medium">Username</th>
                  <th className="px-3 py-2 text-right font-medium">Total</th>
                  <th className="px-3 py-2 text-right font-medium" style={{ color: VERDICT_META.correct.color }}>✓ Correct</th>
                  <th className="px-3 py-2 text-right font-medium" style={{ color: VERDICT_META.borderline.color }}>⚠ Borderline</th>
                  <th className="px-3 py-2 text-right font-medium" style={{ color: VERDICT_META.wrong.color }}>✗ Wrong building</th>
                  <th className="px-3 py-2 text-right font-medium" style={{ color: VERDICT_META["no-building"].color }}>✗ In no building</th>
                  <th className="px-3 py-2 text-right font-medium" style={{ color: VERDICT_META["no-code"].color }}>? No code</th>
                  {hasNoCoords && <th className="px-3 py-2 text-right font-medium">No GPS</th>}
                  <th className="px-3 py-2 text-right font-medium">% correct</th>
                </tr></thead>
                <tbody>
                  {summary.map(({ username, counts: c }) => (
                    <tr
                      key={username}
                      className={cn("cursor-pointer border-b last:border-0 hover:bg-accent/60", selUsers?.size === 1 && selUsers.has(username) && "bg-accent font-medium")}
                      title="Click to show only this person on the map and in the error list; click again for everyone"
                      onClick={() => setSelUsers(selUsers?.size === 1 && selUsers.has(username) ? null : new Set([username]))}
                    >
                      <td className="px-3 py-2">{username}</td>
                      <td className="px-3 py-2 text-right font-mono">{c.total}</td>
                      <td className="px-3 py-2 text-right font-mono">{c.correct}</td>
                      <td className="px-3 py-2 text-right font-mono">{c.borderline}</td>
                      <td className="px-3 py-2 text-right font-mono">{c.wrong}</td>
                      <td className="px-3 py-2 text-right font-mono">{c["no-building"]}</td>
                      <td className="px-3 py-2 text-right font-mono">{c["no-code"]}</td>
                      {hasNoCoords && <td className="px-3 py-2 text-right font-mono">{c["no-coords"]}</td>}
                      <td className="px-3 py-2 text-right font-mono">{c.total ? Math.round((c.correct / c.total) * 100) : 0}%</td>
                    </tr>
                  ))}
                  <tr className="font-bold">
                    <td className="px-3 py-2">Total</td>
                    <td className="px-3 py-2 text-right font-mono">{allCounts.total}</td>
                    <td className="px-3 py-2 text-right font-mono">{allCounts.correct}</td>
                    <td className="px-3 py-2 text-right font-mono">{allCounts.borderline}</td>
                    <td className="px-3 py-2 text-right font-mono">{allCounts.wrong}</td>
                    <td className="px-3 py-2 text-right font-mono">{allCounts["no-building"]}</td>
                    <td className="px-3 py-2 text-right font-mono">{allCounts["no-code"]}</td>
                    {hasNoCoords && <td className="px-3 py-2 text-right font-mono">{allCounts["no-coords"]}</td>}
                    <td className="px-3 py-2 text-right font-mono">{allCounts.total ? Math.round((allCounts.correct / allCounts.total) * 100) : 0}%</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section>
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <h3 className="text-base font-bold">Errors to correct ({errors.length.toLocaleString()})</h3>
              <span className="flex-1" />
              <Button variant="outline" disabled={!errors.length} onClick={() => downloadText("building_code_errors.csv", errorsCsv(errors), "text/csv")}>
                <FileDown className="mr-1 h-4 w-4" /> Errors (.csv)
              </Button>
              <Button variant="outline" disabled={!errors.length} onClick={exportExcel}>
                <Download className="mr-1 h-4 w-4" /> Errors (.xlsx)
              </Button>
            </div>
            {errors.length ? (
              <>
                <div className="overflow-x-auto rounded-lg border">
                  <table className="w-full min-w-[820px] border-collapse bg-card text-sm">
                    <thead><tr className="border-b text-left text-muted-foreground">
                      <th className="px-3 py-2 font-medium">Username</th>
                      <th className="px-3 py-2 font-medium">Entered code</th>
                      <th className="px-3 py-2 font-medium">Verdict</th>
                      <th className="px-3 py-2 font-medium">Point actually in</th>
                      <th className="px-3 py-2 text-right font-medium">Distance</th>
                      <th className="px-3 py-2 font-medium">DT ID</th>
                      <th className="px-3 py-2 font-medium">Time</th>
                    </tr></thead>
                    <tbody>
                      {errors.slice(0, MAX_ERROR_ROWS).map((r) => (
                        <tr
                          key={r.rowIndex}
                          onClick={() => focusError(r.rowIndex)}
                          className={cn("cursor-pointer border-b align-top last:border-0 hover:bg-accent/60", focusRow === r.rowIndex && "bg-accent")}
                          title="Click to zoom to this point and draw its arrow"
                        >
                          <td className="px-3 py-2">{r.username}</td>
                          <td className="px-3 py-2 font-mono">
                            {r.enteredCode || "(blank)"}
                            {r.codeFixed && <span className="block font-sans text-xs text-muted-foreground">code fixed: case/spacing → {r.canonicalCode}</span>}
                          </td>
                          <td className="px-3 py-2">
                            <span className="rounded-full px-2 py-0.5 text-xs font-bold text-white" style={{ background: VERDICT_META[r.verdict].color }}>
                              {VERDICT_META[r.verdict].label}
                            </span>
                          </td>
                          <td className="px-3 py-2 font-mono">{r.actualCodes.join(", ") || (r.verdict === "no-building" ? "no building" : "—")}</td>
                          <td className="px-3 py-2 text-right font-mono">{r.distanceM === null ? "—" : `${r.distanceM.toFixed(1)} m`}</td>
                          <td className="px-3 py-2 font-mono">{r.dtId || "—"}</td>
                          <td className="px-3 py-2">{r.time || "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {errors.length > MAX_ERROR_ROWS && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    Showing {MAX_ERROR_ROWS} of {errors.length.toLocaleString()} errors (farthest first). The CSV/Excel export has all of them.
                  </p>
                )}
                <p className="mt-1 text-xs text-muted-foreground">
                  Click an error to zoom to it on the map — the arrow runs from the entered building to the point.
                  Distance is from the point to the entered building's boundary.
                </p>
              </>
            ) : (
              <p className="text-sm text-muted-foreground">No errors in the current filter — every shown point sits inside its entered building. 🎉</p>
            )}
          </section>
        </>
      )}

      {(!set || !work.length) && (
        <p className="text-sm text-muted-foreground">
          {!set && !work.length
            ? "Upload both files to run the check — the shapefile first, then the work data (either order works)."
            : !set
              ? "Work data is in. Now upload the building shapefile to run the check."
              : "Buildings are in. Now upload the work data to run the check."}
        </p>
      )}
    </div>
  );
}
