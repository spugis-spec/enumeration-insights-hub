import { useMemo, useRef, useState } from "react";
import { Building2, ChevronDown, ChevronRight, Download, FileDown, RotateCcw, X } from "lucide-react";
import * as XLSX from "xlsx";
import { Button } from "@/components/ui/button";
import { BuildingCodeMap } from "./BuildingCodeMap";
import {
  VERDICT_META, buildCustomerRanges, claimedCodes, classifyWork, countVerdicts,
  errorExportRows, errorsCsv, errorsFellInto, groupErrors, loadBuildingShapefile,
  parseWorkRows, patternHints, summarizeByUsername, uncoveredBuildings,
  type ArrowDirection, type BuildingSet, type Classified, type DetectedColumns,
  type PatternKind, type Verdict, type WorkRow,
} from "@/lib/buildingCode";
import { collectAnalyzerFiles, downloadBlob, downloadText, parseSpreadsheetBuffer } from "@/lib/field/dtAnalyzer";
import { cn } from "@/lib/utils";

const MAX_ERROR_ROWS = 500;
const TOLERANCE_KEY = "bcAnalyzerToleranceM";
const FIX_KEY = "bcAnalyzerFixCodes";
const ARROW_KEY = "bcAnalyzerArrowDirection";
const VERDICTS: Verdict[] = ["correct", "borderline", "wrong", "no-building", "no-code", "no-coords"];

const HINT_COLORS: Record<PatternKind, string> = {
  "code-typed-wrong": "#7c3aed",
  "point-dropped-wrong": "#2563eb",
  "fits-both": "#6b7280",
  "fits-neither": "#6b7280",
  "no-data": "#9ca3af",
};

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
const storedArrowDirection = (): ArrowDirection => {
  try {
    return localStorage.getItem(ARROW_KEY) === "point-to-building" ? "point-to-building" : "building-to-point";
  } catch { return "building-to-point"; }
};

/**
 * Building Code Analyzer — cross-references field work rows against the
 * building-footprint shapefile: a point counts as correct only when it
 * falls inside the boundary of the building whose code was typed.
 *
 * Upload everyone's work in the location, then tick the usernames to
 * check; the rest stay as reference (grey dots, off by default) and feed
 * the customer-number pattern that hints whether the code was typed
 * wrong or the point dropped in the wrong place.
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
  const [arrowDirection, setArrowDirection] = useState<ArrowDirection>(storedArrowDirection);
  /** Usernames being checked; null = everyone ticked. Unticked = reference. */
  const [checkedUsers, setCheckedUsers] = useState<Set<string> | null>(null);
  const [showReference, setShowReference] = useState(false);
  const [selDts, setSelDts] = useState<Set<string> | null>(null);
  const [selVerdicts, setSelVerdicts] = useState<Set<Verdict> | null>(null);
  const [focusRow, setFocusRow] = useState<number | null>(null);
  const [fitSignal, setFitSignal] = useState(0);
  /** Building isolated by clicking it on the map. */
  const [clickedBuilding, setClickedBuilding] = useState<string | null>(null);
  /** Error group isolated for correction (group key), or null. */
  const [isolatedGroupKey, setIsolatedGroupKey] = useState<string | null>(null);
  const [groupBy, setGroupBy] = useState<"entered" | "actual">("entered");
  const [errorView, setErrorView] = useState<"grouped" | "flat">("grouped");
  /** Collapsed error groups; groups start expanded. */
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  const [showUncovered, setShowUncovered] = useState(false);
  const shapeRef = useRef<HTMLInputElement>(null);
  const workRef = useRef<HTMLInputElement>(null);
  const mapRef = useRef<HTMLDivElement>(null);

  const classified = useMemo<Classified[]>(
    () => (set && work.length ? classifyWork(set, work, { toleranceM, fixCodes }) : []),
    [set, work, toleranceM, fixCodes],
  );
  /** Usernames in the uploaded work, with row counts (picker source). */
  const userCounts = useMemo(() => {
    const by = new Map<string, number>();
    for (const w of work) by.set(w.username, (by.get(w.username) ?? 0) + 1);
    return [...by.entries()]
      .map(([username, count]) => ({ username, count }))
      .sort((a, b) => a.username.localeCompare(b.username));
  }, [work]);
  const usernames = useMemo(() => userCounts.map((u) => u.username), [userCounts]);
  const isChecked = (u: string) => !checkedUsers || checkedUsers.has(u);
  const checkedRows = useMemo(
    () => classified.filter((r) => isChecked(r.username)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [classified, checkedUsers],
  );
  const referenceRows = useMemo(
    () => classified.filter((r) => !isChecked(r.username)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [classified, checkedUsers],
  );
  const dtIds = useMemo(() => [...new Set(checkedRows.map((r) => r.dtId).filter(Boolean))].sort(), [checkedRows]);

  // Customer-number pattern: ranges from correct points of ALL users
  // (checked + reference) — that is why everyone gets uploaded.
  const ranges = useMemo(() => buildCustomerRanges(classified), [classified]);
  const hints = useMemo(() => patternHints(classified, ranges), [classified, ranges]);

  const baseFiltered = useMemo(
    () => checkedRows.filter((r) =>
      (!selDts || selDts.has(r.dtId)) &&
      (!selVerdicts || selVerdicts.has(r.verdict))),
    [checkedRows, selDts, selVerdicts],
  );
  const baseErrors = useMemo(
    () => baseFiltered.filter((r) => r.verdict !== "correct")
      .sort((a, b) => (b.distanceM ?? -1) - (a.distanceM ?? -1)),
    [baseFiltered],
  );
  const groups = useMemo(() => groupErrors(baseErrors, groupBy), [baseErrors, groupBy]);
  const isolatedGroup = useMemo(
    () => (isolatedGroupKey ? groups.find((g) => g.key === isolatedGroupKey) ?? null : null),
    [groups, isolatedGroupKey],
  );
  const buildingErrors = useMemo(
    () => (clickedBuilding ? errorsFellInto(checkedRows, clickedBuilding) : null),
    [checkedRows, clickedBuilding],
  );

  /** Rows shown on the map: filters, then isolation if one is active. */
  const filtered = useMemo(() => {
    if (buildingErrors) {
      const keep = new Set(buildingErrors.map((r) => r.rowIndex));
      return baseFiltered.filter((r) => keep.has(r.rowIndex));
    }
    if (isolatedGroup) {
      const keep = new Set(isolatedGroup.rows.map((r) => r.rowIndex));
      return baseFiltered.filter((r) => keep.has(r.rowIndex));
    }
    return baseFiltered;
  }, [baseFiltered, buildingErrors, isolatedGroup]);
  const errors = useMemo(
    () => filtered.filter((r) => r.verdict !== "correct")
      .sort((a, b) => (b.distanceM ?? -1) - (a.distanceM ?? -1)),
    [filtered],
  );
  const counts = useMemo(() => countVerdicts(filtered), [filtered]);
  const checkedCounts = useMemo(() => countVerdicts(checkedRows), [checkedRows]);
  const summary = useMemo(() => summarizeByUsername(checkedRows), [checkedRows]);
  const hasNoCoords = checkedCounts["no-coords"] > 0;
  const uncovered = useMemo(
    () => (set && classified.length ? uncoveredBuildings(set, classified) : null),
    [set, classified],
  );
  const isolated = buildingErrors !== null || isolatedGroup !== null;

  async function handleShapefile(list: FileList | File[] | null) {
    if (!list || !list.length) return;
    setShapeMsg("");
    setProgress({ fraction: 0, label: "Reading shapefile…" });
    try {
      const loaded = await loadBuildingShapefile([...list], (fraction, label) => setProgress({ fraction, label }));
      setSet(loaded);
      setFocusRow(null);
      setClickedBuilding(null);
      setIsolatedGroupKey(null);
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
      setCheckedUsers(null);
      setShowReference(false);
      setSelDts(null);
      setSelVerdicts(null);
      setFocusRow(null);
      setClickedBuilding(null);
      setIsolatedGroupKey(null);
      setCollapsedGroups(new Set());
      setShowUncovered(false);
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
    setCheckedUsers(null);
    setShowReference(false);
    setSelDts(null);
    setSelVerdicts(null);
    setFocusRow(null);
    setClickedBuilding(null);
    setIsolatedGroupKey(null);
    setCollapsedGroups(new Set());
    setShowUncovered(false);
  };

  const updateTolerance = (v: number) => {
    setToleranceM(v);
    try { localStorage.setItem(TOLERANCE_KEY, String(v)); } catch { /* private mode */ }
  };
  const updateFixCodes = (v: boolean) => {
    setFixCodes(v);
    try { localStorage.setItem(FIX_KEY, v ? "1" : "0"); } catch { /* private mode */ }
  };
  const updateArrowDirection = (d: ArrowDirection) => {
    setArrowDirection(d);
    try { localStorage.setItem(ARROW_KEY, d); } catch { /* private mode */ }
  };

  const toggleIn = <T,>(sel: Set<T> | null, all: T[], value: T): Set<T> | null => {
    const next = new Set(sel ?? all);
    if (next.has(value)) next.delete(value); else next.add(value);
    return next.size === all.length ? null : next;
  };

  const toggleCheckedUser = (u: string) => {
    setCheckedUsers(toggleIn(checkedUsers, usernames, u));
    setFocusRow(null);
    setClickedBuilding(null);
    setIsolatedGroupKey(null);
  };

  const clearIsolation = () => {
    setClickedBuilding(null);
    setIsolatedGroupKey(null);
    setFocusRow(null);
    setFitSignal((s) => s + 1);
  };

  const handleBuildingClick = (code: string | null) => {
    if (code === clickedBuilding) return;
    setClickedBuilding(code);
    if (code) {
      setIsolatedGroupKey(null);
      setFocusRow(null);
      setFitSignal((s) => s + 1);
    }
  };

  const isolateGroup = (key: string) => {
    if (isolatedGroupKey === key) {
      clearIsolation();
      return;
    }
    setIsolatedGroupKey(key);
    setClickedBuilding(null);
    setFocusRow(null);
    setFitSignal((s) => s + 1);
    mapRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const toggleGroupCollapsed = (key: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };

  const focusError = (rowIndex: number) => {
    setFocusRow(rowIndex);
    mapRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const exportExcel = () => {
    const ws = XLSX.utils.json_to_sheet(errorExportRows(errors, hints));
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

  const errorRow = (r: Classified) => {
    const hint = hints.get(r.rowIndex);
    return (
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
        <td className="px-3 py-2 text-right font-mono">{r.customerNo ?? "—"}</td>
        <td className="max-w-[260px] px-3 py-2 text-xs">
          {hint ? (
            <span style={{ color: HINT_COLORS[hint.kind] }} className={hint.kind === "no-data" ? "italic" : "font-medium"}>
              {hint.label}
            </span>
          ) : "—"}
        </td>
        <td className="px-3 py-2 font-mono">{r.dtId || "—"}</td>
        <td className="px-3 py-2">{r.time || "—"}</td>
      </tr>
    );
  };

  const errorTableHead = (
    <thead><tr className="border-b text-left text-muted-foreground">
      <th className="px-3 py-2 font-medium">Username</th>
      <th className="px-3 py-2 font-medium">Entered code</th>
      <th className="px-3 py-2 font-medium">Verdict</th>
      <th className="px-3 py-2 font-medium">Point actually in</th>
      <th className="px-3 py-2 text-right font-medium">Distance</th>
      <th className="px-3 py-2 text-right font-medium">Customer no</th>
      <th className="px-3 py-2 font-medium">Pattern hint</th>
      <th className="px-3 py-2 font-medium">DT ID</th>
      <th className="px-3 py-2 font-medium">Time</th>
    </tr></thead>
  );

  const shownGroups = isolatedGroup ? [isolatedGroup] : groups;
  /** Group rows capped across the whole table (farthest first per group). */
  const cappedGroups = useMemo(() => {
    let room = MAX_ERROR_ROWS;
    return shownGroups.map((g) => {
      const rows = g.rows.slice(0, Math.max(0, room));
      room -= rows.length;
      return { group: g, rows };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups, isolatedGroup]);

  return (
    <div className="space-y-6">
      <div>
        <h2 className="flex items-center gap-2 text-lg font-bold"><Building2 className="h-5 w-5" /> Building Code Analyzer</h2>
        <p className="mt-1 max-w-[78ch] text-sm text-muted-foreground">
          Upload the building-footprint shapefile and the work data (Excel or CSV with username, building_code and coordinates) —
          upload <b>all users in the location</b>, then tick the usernames to check; the rest stay as reference and feed the
          customer-number pattern. Every checked point is tested against the boundary of the building whose code was typed:
          correct points stay green, mistakes blink red with a correction arrow either way you choose. Works on uploaded
          files only — nothing is kept on the cloud, no sign-in needed; upload the files each time you use it.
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
            "Excel or CSV with username, building_code, long_x, lat_y (DT ID and customer_no if you have them)",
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
                ["customer no", detected.customerNo],
              ] as [string, string | null][])
                .map(([label, col]) => (col ? `${label} = “${col}”` : `${label} = —`))
                .join(" · ")}
            </p>
          )}
          {workMsg && <p role="status" className="mt-2 whitespace-pre-line text-sm text-destructive">{workMsg}</p>}
        </div>
      </div>

      {work.length > 0 && (
        <div className="space-y-2 rounded-lg border bg-card p-4">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="text-sm font-bold">Users to check</span>
            <span className="text-xs text-muted-foreground">
              Tick who to run the checks on. Unticked users are reference only — their points stay off the map
              (toggle below) but their correct work still feeds the customer-number pattern.
            </span>
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-1.5">
            {userCounts.map(({ username, count }) => (
              <label key={username} className="inline-flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={isChecked(username)}
                  onChange={() => toggleCheckedUser(username)}
                  aria-label={`Check ${username}`}
                />
                <span className={cn(!isChecked(username) && "text-muted-foreground")}>
                  {username} <span className="text-muted-foreground">({count} rows)</span>
                </span>
              </label>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 pt-1 text-sm">
            <label className="inline-flex items-center gap-2">
              <input
                type="checkbox"
                checked={showReference}
                disabled={!checkedUsers}
                onChange={(e) => setShowReference(e.target.checked)}
              />
              Show reference points on the map (small grey dots)
            </label>
            {checkedUsers && (
              <span className="text-xs text-muted-foreground">
                Checking {usernames.filter(isChecked).length} of {usernames.length} users ·{" "}
                {referenceRows.length.toLocaleString()} reference rows
              </span>
            )}
            {checkedUsers && usernames.every((u) => !isChecked(u)) && (
              <span className="text-xs font-medium text-destructive">
                No users ticked — tick at least one user to run the checks.
              </span>
            )}
          </div>

          {set && (
            <>
              {dtIds.length > 0 && filterChips("DT code", dtIds, selDts,
                (d) => setSelDts(toggleIn(selDts, dtIds, d)),
                (d) => `${d} (${checkedRows.filter((r) => r.dtId === d).length})`)}
              {filterChips("Verdict", VERDICTS.filter((v) => v !== "no-coords" || hasNoCoords), selVerdicts,
                (v) => setSelVerdicts(toggleIn(selVerdicts, VERDICTS, v)),
                (v) => `${VERDICT_META[v].label} (${checkedCounts[v]})`,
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
            </>
          )}
        </div>
      )}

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
            {checkedCounts.total.toLocaleString()} work points checked
            {referenceRows.length > 0 && <> · {referenceRows.length.toLocaleString()} reference rows (not checked)</>}
            {checkedCounts.codeFixed > 0 && <> · {checkedCounts.codeFixed} code{checkedCounts.codeFixed === 1 ? "" : "s"} matched after fixing case/spacing</>}
            {(selDts || selVerdicts || isolated) && <> · filters on — showing {counts.total.toLocaleString()}</>}
          </p>
          {uncovered && (
            <p className="-mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
              <span>
                Buildings in the work area with no work points at all:{" "}
                <b className="text-foreground">{uncovered.indices.length.toLocaleString()}</b>
                {" "}of {uncovered.inExtent.toLocaleString()} in the work extent
                {uncovered.truncated && " (extent too large to count them all — zoom the work down)"}
              </span>
              <label className="inline-flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={showUncovered}
                  onChange={(e) => setShowUncovered(e.target.checked)}
                />
                Outline them on the map
              </label>
            </p>
          )}

          <section ref={mapRef}>
            <h3 className="mb-2 text-base font-bold">Map — satellite, building codes and mistakes</h3>
            {buildingErrors && clickedBuilding && (
              <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-violet-300 bg-violet-50 px-4 py-2.5 text-sm dark:border-violet-800 dark:bg-violet-950/40">
                <span>
                  <b>Building {clickedBuilding}</b> — {buildingErrors.length} error point{buildingErrors.length === 1 ? "" : "s"} fell
                  inside it
                  {buildingErrors.length > 0 && (
                    <>, claiming: {claimedCodes(buildingErrors).map((c) => `${c.code} (${c.count})`).join(", ")}.
                    Arrows point each one to the building code it should go to.</>
                  )}
                </span>
                <span className="flex-1" />
                <Button variant="outline" size="sm" onClick={clearIsolation}>
                  <X className="mr-1 h-4 w-4" /> Clear
                </Button>
              </div>
            )}
            {isolatedGroup && (
              <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-violet-300 bg-violet-50 px-4 py-2.5 text-sm dark:border-violet-800 dark:bg-violet-950/40">
                <span>
                  Showing only the <b>{isolatedGroup.code}</b> group — {isolatedGroup.rows.length} error
                  {isolatedGroup.rows.length === 1 ? "" : "s"} ({isolatedGroup.usernames.join(", ")}) for correction.
                </span>
                <span className="flex-1" />
                <Button variant="outline" size="sm" onClick={clearIsolation}>
                  <X className="mr-1 h-4 w-4" /> Clear
                </Button>
              </div>
            )}
            <BuildingCodeMap
              set={set}
              rows={filtered}
              referenceRows={referenceRows}
              showReference={showReference}
              focusRow={focusRow}
              onFocusRow={setFocusRow}
              fitSignal={fitSignal}
              arrowDirection={arrowDirection}
              onArrowDirection={updateArrowDirection}
              clickedBuilding={clickedBuilding}
              onBuildingClick={handleBuildingClick}
              buildingArrows={buildingErrors !== null}
              uncoveredRecs={showUncovered && uncovered ? uncovered.indices : null}
              hints={hints}
            />
            <p className="mt-1 text-xs text-muted-foreground">
              Building outlines are drawn around the work, with the building code written on each building that matters
              (zoom right in to label every building in view). Green points sit inside their entered building; red points
              blink because they sit in a different building. Choose the arrow direction above — from the entered building
              to every misplaced point, or from every misplaced point back to its rightful building. <b>Click any building</b>{" "}
              to isolate the error points that fell into it, each arrowing to the code it should go to; click empty map
              space to clear. Click an error in the list below (or a point) to zoom to it.
            </p>
          </section>

          <section>
            <h3 className="mb-2 text-base font-bold">Summary by username (checked users)</h3>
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
                      className={cn("cursor-pointer border-b last:border-0 hover:bg-accent/60", checkedUsers?.size === 1 && checkedUsers.has(username) && "bg-accent font-medium")}
                      title="Click to check only this person (the rest become reference); click again to check everyone"
                      onClick={() => {
                        setCheckedUsers(checkedUsers?.size === 1 && checkedUsers.has(username) ? null : new Set([username]));
                        setFocusRow(null);
                        setClickedBuilding(null);
                        setIsolatedGroupKey(null);
                      }}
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
                    <td className="px-3 py-2 text-right font-mono">{checkedCounts.total}</td>
                    <td className="px-3 py-2 text-right font-mono">{checkedCounts.correct}</td>
                    <td className="px-3 py-2 text-right font-mono">{checkedCounts.borderline}</td>
                    <td className="px-3 py-2 text-right font-mono">{checkedCounts.wrong}</td>
                    <td className="px-3 py-2 text-right font-mono">{checkedCounts["no-building"]}</td>
                    <td className="px-3 py-2 text-right font-mono">{checkedCounts["no-code"]}</td>
                    {hasNoCoords && <td className="px-3 py-2 text-right font-mono">{checkedCounts["no-coords"]}</td>}
                    <td className="px-3 py-2 text-right font-mono">{checkedCounts.total ? Math.round((checkedCounts.correct / checkedCounts.total) * 100) : 0}%</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section>
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <h3 className="text-base font-bold">Errors to correct ({errors.length.toLocaleString()})</h3>
              <span className="inline-flex overflow-hidden rounded-md border" role="group" aria-label="Error list view">
                {(["grouped", "flat"] as const).map((v) => (
                  <button
                    key={v}
                    type="button"
                    aria-pressed={errorView === v}
                    onClick={() => setErrorView(v)}
                    className={cn("px-3 py-1.5 text-sm font-medium capitalize", errorView === v ? "bg-primary text-primary-foreground" : "hover:bg-accent")}
                  >
                    {v === "grouped" ? "Grouped by code" : "Flat list"}
                  </button>
                ))}
              </span>
              {errorView === "grouped" && (
                <span className="inline-flex overflow-hidden rounded-md border" role="group" aria-label="Group errors by">
                  <button
                    type="button"
                    aria-pressed={groupBy === "entered"}
                    onClick={() => { setGroupBy("entered"); setIsolatedGroupKey(null); }}
                    className={cn("px-3 py-1.5 text-sm font-medium", groupBy === "entered" ? "bg-primary text-primary-foreground" : "hover:bg-accent")}
                    title="Group by the building code that was typed"
                  >
                    By entered code
                  </button>
                  <button
                    type="button"
                    aria-pressed={groupBy === "actual"}
                    onClick={() => { setGroupBy("actual"); setIsolatedGroupKey(null); }}
                    className={cn("px-3 py-1.5 text-sm font-medium", groupBy === "actual" ? "bg-primary text-primary-foreground" : "hover:bg-accent")}
                    title="Group by the building the points actually fell into"
                  >
                    By actual building
                  </button>
                </span>
              )}
              {isolated && (
                <Button variant="outline" size="sm" onClick={clearIsolation}>
                  <X className="mr-1 h-4 w-4" /> Clear isolation
                </Button>
              )}
              <span className="flex-1" />
              <Button variant="outline" disabled={!errors.length} onClick={() => downloadText("building_code_errors.csv", errorsCsv(errors, hints), "text/csv")}>
                <FileDown className="mr-1 h-4 w-4" /> Errors (.csv)
              </Button>
              <Button variant="outline" disabled={!errors.length} onClick={exportExcel}>
                <Download className="mr-1 h-4 w-4" /> Errors (.xlsx)
              </Button>
            </div>
            {errors.length ? (
              <>
                <div className="overflow-x-auto rounded-lg border">
                  <table className="w-full min-w-[980px] border-collapse bg-card text-sm">
                    {errorTableHead}
                    <tbody>
                      {errorView === "flat"
                        ? errors.slice(0, MAX_ERROR_ROWS).map(errorRow)
                        : cappedGroups.flatMap(({ group: g, rows: groupRows }) => {
                            const collapsed = collapsedGroups.has(g.key) && !isolatedGroup;
                            const header = (
                              <tr
                                key={`group-${g.key}`}
                                onClick={() => isolateGroup(g.key)}
                                className={cn(
                                  "cursor-pointer border-b bg-accent/50 font-medium hover:bg-accent",
                                  isolatedGroup?.key === g.key && "bg-violet-100 dark:bg-violet-950/50",
                                )}
                                title={isolatedGroup?.key === g.key
                                  ? "Click to clear — show every error again"
                                  : "Click to show only this group's errors on the map and in this table, for correction"}
                              >
                                <td className="px-3 py-2" colSpan={9}>
                                  <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-0.5">
                                    <button
                                      type="button"
                                      aria-label={collapsed ? `Expand group ${g.code}` : `Collapse group ${g.code}`}
                                      className="rounded p-0.5 hover:bg-background"
                                      onClick={(e) => { e.stopPropagation(); toggleGroupCollapsed(g.key); }}
                                    >
                                      {collapsed ? <ChevronRight className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                                    </button>
                                    <span className="font-mono font-bold">{g.code}</span>
                                    <span>{g.rows.length} error{g.rows.length === 1 ? "" : "s"}</span>
                                    <span className="text-muted-foreground">{g.usernames.join(", ")}</span>
                                    {g.minDistanceM !== null && g.maxDistanceM !== null && (
                                      <span className="text-muted-foreground">
                                        {g.minDistanceM.toFixed(1)}–{g.maxDistanceM.toFixed(1)} m from the entered building
                                      </span>
                                    )}
                                    {isolatedGroup?.key === g.key && (
                                      <span className="text-xs font-bold text-violet-700 dark:text-violet-300">isolated — click to clear</span>
                                    )}
                                  </span>
                                </td>
                              </tr>
                            );
                            if (collapsed) return [header];
                            return [header, ...groupRows.map(errorRow)];
                          })}
                    </tbody>
                  </table>
                </div>
                {errors.length > MAX_ERROR_ROWS && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    Showing {MAX_ERROR_ROWS} of {errors.length.toLocaleString()} errors (farthest first). The CSV/Excel export has all of them.
                  </p>
                )}
                <p className="mt-1 text-xs text-muted-foreground">
                  Click a group header to show only that building code's errors for correction; click it again to clear.
                  Click an error to zoom to it on the map. The pattern hint compares the customer number with the numbers
                  on correct points in each building — it says whether the code was likely typed wrong or the point
                  dropped in the wrong place. Distance is from the point to the entered building's boundary.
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
              ? "Work data is in — tick the users to check above, then upload the building shapefile to run the check."
              : "Buildings are in. Now upload the work data to run the check."}
        </p>
      )}
    </div>
  );
}
