import { useEffect, useMemo, useRef, useState } from "react";
import { Download, FileDown, FileText, Map as MapIcon, RotateCcw, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DtAnalyzerMap, type MapFocus } from "./DtAnalyzerMap";
import {
  analyzeFeeders, collectAnalyzerFiles, downloadBlob, downloadKmlZip, downloadText, duplicatesCsv, googleMapsDirections,
  googleMapsPin, kmlAllFiles, kmlOneDt, kmlOneFeeder, kmlPair, listTxt, parseAnalyzerItems, parseSpreadsheetBuffer,
  safeName, shortFeeder, summaryCsv, type AnalyzerDup, type AnalyzerFeeder,
} from "@/lib/field/dtAnalyzer";
import {
  analyzerStorageAvailable, clearAnalyzerAnalysis, loadAnalyzerAnalysis, saveAnalyzerAnalysis,
} from "@/lib/field/analyzerStore";
import { cn } from "@/lib/utils";

const MAX_DUP_ROWS = 300;

/** SVG scatter of both feeders for one duplicate pair (fallback below the map). */
function PairPlot({ dup }: { dup: AnalyzerDup }) {
  const { a, b, dk, why } = dup;
  const pts: { lat: number; lon: number; s: number; name: string; feeder: string }[] = [];
  [a, b].forEach((x, s) =>
    x.feeder.dts.forEach((d) => {
      if (d.lat !== null && d.lon !== null) pts.push({ lat: d.lat, lon: d.lon, s, name: d.name, feeder: shortFeeder(x.feeder.name) });
    }),
  );
  if (!pts.length) return null;
  const la = pts.map((p) => p.lat), lo = pts.map((p) => p.lon);
  const c = Math.cos(la[0]! * Math.PI / 180);
  const x0 = Math.min(...lo), x1 = Math.max(...lo), y0 = Math.min(...la), y1 = Math.max(...la);
  const W = 720, H = 440, P = 34;
  const sc = Math.min((W - 2 * P) / Math.max((x1 - x0) * c, 1e-6), (H - 2 * P) / Math.max(y1 - y0, 1e-6));
  const X = (v: number) => P + (v - x0) * c * sc;
  const Y = (v: number) => H - P - (v - y0) * sc;
  const col = ["#e0602a", "#2a74e0"];
  return (
    <div className="mt-3">
      <div className="mb-1 flex flex-wrap gap-4 text-sm">
        <span><i className="mr-1 inline-block h-2.5 w-2.5 rounded-full" style={{ background: col[0] }} />{a.feeder.name} ({a.feeder.dts.length})</span>
        <span><i className="mr-1 inline-block h-2.5 w-2.5 rounded-full" style={{ background: col[1] }} />{b.feeder.name} ({b.feeder.dts.length})</span>
        <span>Matched pair: {Math.round(dk * 1000)} m apart, {why}</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full min-w-[620px] rounded-lg border bg-card" role="img" aria-label="Layout of both feeders">
        {pts.map((p, i) => (
          <circle key={i} cx={X(p.lon).toFixed(1)} cy={Y(p.lat).toFixed(1)} r="3.5" fill={col[p.s]} fillOpacity=".75">
            <title>{`${p.name} | ${p.feeder} | ${p.lat}, ${p.lon}`}</title>
          </circle>
        ))}
        <line x1={X(a.dt.lon!)} y1={Y(a.dt.lat!)} x2={X(b.dt.lon!)} y2={Y(b.dt.lat!)} stroke="currentColor" strokeDasharray="4 3" />
        {[a, b].map((x, i) => (
          <g key={i}>
            <circle cx={X(x.dt.lon!)} cy={Y(x.dt.lat!)} r="9" fill="none" stroke="currentColor" strokeWidth="2" />
            <text x={(X(x.dt.lon!) + 12).toFixed(1)} y={(Y(x.dt.lat!) - 10 + i * 22).toFixed(1)} fontSize="12" fill="currentColor">
              {"AB"[i]}: {x.dt.name}
            </text>
          </g>
        ))}
      </svg>
      <p className="mt-1 text-xs text-muted-foreground">
        Hover a dot for its DT name and coordinates. North is up.{" "}
        <a href={googleMapsDirections(a.dt, b.dt)} target="_blank" rel="noopener" className="text-primary underline">Open the pair in Google Maps</a>
      </p>
    </div>
  );
}

/**
 * Underground DT Analyzer — ported from Immanuel's standalone
 * underground_DT_Feeder_Analyzer.html. Works on uploaded files only: no
 * GISCloud login, no runner, no credentials — just the survey files.
 *
 * The last analysis is saved automatically in this browser (IndexedDB) and
 * restored when the page is opened again — a refresh no longer wipes it.
 * Nothing leaves the browser: no Firestore, no cloud save.
 */
export function DtAnalyzerTab() {
  const [feeders, setFeeders] = useState<AnalyzerFeeder[]>([]);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [farKm, setFarKm] = useState(3);
  const [dupM, setDupM] = useState(30);
  const [query, setQuery] = useState("");
  const [plotIndex, setPlotIndex] = useState<number | null>(null);
  const [mapFocus, setMapFocus] = useState<MapFocus>(null);
  const [openFeeders, setOpenFeeders] = useState<Set<number>>(new Set());
  /** The restored-save note, shown after a saved analysis comes back. */
  const [restored, setRestored] = useState<{ savedAt: string; files: string[]; dtCount: number; feederCount: number } | null>(null);
  /** null = storage not probed yet; false = this browser can't save the analysis. */
  const [storeOk, setStoreOk] = useState<boolean | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const mapRef = useRef<HTMLDivElement>(null);

  // Restore the last analysis on first open, if one was saved in this browser.
  useEffect(() => {
    let cancelled = false;
    void Promise.all([loadAnalyzerAnalysis(), analyzerStorageAvailable()]).then(([saved, ok]) => {
      if (cancelled) return;
      setStoreOk(ok);
      if (!saved) return;
      setFeeders(saved.feeders);
      setFarKm(saved.farKm);
      setDupM(saved.dupM);
      setRestored({
        savedAt: saved.savedAt,
        files: saved.files,
        dtCount: saved.feeders.reduce((a, f) => a + f.dts.length, 0),
        feederCount: saved.feeders.length,
      });
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const { feeders: analyzed, dups } = useMemo(() => analyzeFeeders(feeders, farKm, dupM), [feeders, farKm, dupM]);
  const totalDts = analyzed.reduce((a, f) => a + f.dts.length, 0);
  const totalMissing = analyzed.reduce((a, f) => a + f.missing, 0);
  const totalFar = analyzed.reduce((a, f) => a + f.far.length, 0);
  const maxDts = Math.max(1, ...analyzed.map((f) => f.dts.length));
  const q = query.trim().toLowerCase();

  /** Persist the current analysis (best-effort — a false return just means it won't survive a refresh). */
  const persist = (nextFeeders: AnalyzerFeeder[], nextFarKm: number, nextDupM: number, files: string[]) => {
    void saveAnalyzerAnalysis({
      version: 1,
      savedAt: new Date().toISOString(),
      files,
      farKm: nextFarKm,
      dupM: nextDupM,
      feeders: nextFeeders,
    });
  };

  /** The threshold inputs also save, so a changed setting survives a refresh too. */
  const updateFarKm = (v: number) => {
    setFarKm(v);
    if (feeders.length) persist(feeders, v, dupM, [...new Set(feeders.flatMap((f) => f.files))]);
  };
  const updateDupM = (v: number) => {
    setDupM(v);
    if (feeders.length) persist(feeders, farKm, v, [...new Set(feeders.flatMap((f) => f.files))]);
  };

  async function handleFiles(list: FileList | File[] | null) {
    if (!list || !list.length) return;
    if (feeders.length) {
      let ok = true;
      try {
        ok = window.confirm("Replace the current analysis with these files? The saved analysis will be replaced.") !== false;
      } catch {
        ok = true;
      }
      if (!ok) return;
    }
    setBusy(true);
    setMsg("Reading files…");
    try {
      const { items, skipped } = await collectAnalyzerFiles([...list]);
      if (!items.length) {
        setMsg(`No CSV or Excel files found.${skipped.length ? `\nSkipped: ${skipped.slice(0, 5).join(", ")}` : ""}`);
        return;
      }
      const parsed = [];
      for (const it of items) parsed.push({ name: it.name, rows: await parseSpreadsheetBuffer(it.buf) });
      const r = parseAnalyzerItems(parsed);
      if (!r.feeders.length) {
        setMsg(`No DT rows found.\n${r.bad.join("\n")}`);
        return;
      }
      setFeeders(r.feeders);
      setPlotIndex(null);
      setMapFocus(null);
      setRestored(null);
      persist(r.feeders, farKm, dupM, items.map((it) => it.name));
      setMsg(r.bad.length ? `Could not read: ${r.bad.join("; ")}` : "");
    } catch (e) {
      setMsg(`Could not read those files: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  const reset = () => {
    setFeeders([]);
    setMsg("");
    setPlotIndex(null);
    setMapFocus(null);
    setOpenFeeders(new Set());
    setRestored(null);
    void clearAnalyzerAnalysis();
  };

  const viewOnMap = (focus: MapFocus) => {
    setMapFocus(focus);
    mapRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const downloadPairKml = async (dup: AnalyzerDup, k: number) => {
    const n = safeName(`${shortFeeder(dup.a.feeder.name)}__${shortFeeder(dup.b.feeder.name)}`);
    await downloadKmlZip(`${n}_KML.zip`, { [`${n}.kml`]: kmlPair(dup) });
    void k;
  };

  const stats: [number, string][] = [
    [totalDts, "DTs in total"],
    [analyzed.length, "feeders"],
    [totalDts - totalMissing, "with valid coordinates"],
    [totalMissing + totalFar, "to check"],
    [dups.length, "possible duplicates"],
  ];

  return (
    <div className="space-y-6">
      <div>
        <h2 className="flex items-center gap-2 text-lg font-bold"><MapIcon className="h-5 w-5" /> Underground DT Analyzer</h2>
        <p className="mt-1 max-w-[70ch] text-sm text-muted-foreground">
          Upload a zip of DT survey files, or individual CSV or Excel files. You get a count per feeder, the DT names for each, a map,
          and KML files ready for Google Earth. Works on uploaded files only — no GISCloud login needed.
        </p>
        {restored && (
          <p className="mt-2 max-w-[70ch] rounded-md bg-secondary px-3 py-2 text-sm">
            Restored your last analysis from {new Date(restored.savedAt).toLocaleString()} — {restored.dtCount.toLocaleString()} DTs across{" "}
            {restored.feederCount} feeder{restored.feederCount === 1 ? "" : "s"} from {restored.files.join(", ")}. Start over clears it.
          </p>
        )}
      </div>

      <div
        role="button"
        tabIndex={0}
        aria-label="Choose files to analyze"
        onClick={() => fileRef.current?.click()}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fileRef.current?.click(); } }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => { e.preventDefault(); void handleFiles(e.dataTransfer.files); }}
        className="cursor-pointer rounded-lg border-2 border-dashed bg-card p-8 text-center hover:border-primary"
      >
        <strong className="block text-base">Drop a zip, CSV or Excel files here</strong>
        <span className="text-sm text-muted-foreground">Works with .zip, .csv, .xlsx and .xls. Zips can hold several files.</span>
        <div className="mt-3"><Button type="button" onClick={(e) => { e.stopPropagation(); fileRef.current?.click(); }}>Choose files</Button></div>
        <input
          ref={fileRef}
          type="file"
          multiple
          accept=".zip,.csv,.xlsx,.xls"
          aria-label="Choose files to analyze"
          className="hidden"
          onChange={(e) => { void handleFiles(e.target.files); e.target.value = ""; }}
        />
      </div>
      {msg && <p role="status" className="whitespace-pre-line text-sm text-destructive">{msg}</p>}
      {busy && <p className="text-sm text-muted-foreground">Reading files…</p>}
      {storeOk === false && (
        <p className="text-sm text-muted-foreground">This browser can't save the analysis — it works for this session but won't survive a refresh.</p>
      )}

      {analyzed.length > 0 && (
        <>
          <div className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-5">
            {stats.map(([n, l]) => (
              <div key={l} className="bg-card px-4 py-3">
                <b className="block font-mono text-2xl font-medium">{n}</b>
                <small className="text-muted-foreground">{l}</small>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={() => void downloadKmlZip("DT_feeders_KML.zip", kmlAllFiles(analyzed))}><Download className="mr-1 h-4 w-4" /> Export all KML (.zip)</Button>
            <Button variant="outline" onClick={() => downloadText("feeder_summary.csv", summaryCsv(analyzed), "text/csv")}><FileDown className="mr-1 h-4 w-4" /> Summary (.csv)</Button>
            <Button variant="outline" onClick={() => downloadText("DT_names_per_feeder.txt", listTxt(analyzed))}><FileText className="mr-1 h-4 w-4" /> DT name lists (.txt)</Button>
            <Button variant="outline" onClick={() => downloadText("possible_duplicates.csv", duplicatesCsv(dups), "text/csv")}><FileDown className="mr-1 h-4 w-4" /> Duplicates (.csv)</Button>
            <span className="flex-1" />
            <Button variant="outline" onClick={reset}><RotateCcw className="mr-1 h-4 w-4" /> Start over</Button>
          </div>
          <p className="text-xs text-muted-foreground">
            The KML zip has one combined file with a folder per feeder, plus one KML per feeder. Unzip, then open in Google Earth or import
            into Google My Maps. Each feeder row and each feeder list also has its own KML button.
          </p>

          <section ref={mapRef}>
            <h3 className="mb-2 text-base font-bold">Map</h3>
            <DtAnalyzerMap feeders={analyzed} dups={dups} focus={mapFocus} onFocusChange={setMapFocus} />
            <p className="mt-1 text-xs text-muted-foreground">
              Every DT with coordinates is a dot in its feeder's colour — the same colours as the KML. Possible duplicates blink hard
              (a pulsing ring plus a blinking dot, with a pulsing line between the pair) so they jump out at a glance; turn the flashing
              off in the legend when you want a still look. Click a legend entry to show only that feeder, click again for all. Use
              “View on map” on a feeder row or a duplicate pair to jump here.
            </p>
          </section>

          <section>
            <h3 className="mb-2 text-base font-bold">Feeders</h3>
            <div className="mb-2 flex flex-wrap gap-4 text-sm text-muted-foreground">
              <label>Flag DTs farther than <input type="number" min={0.1} step={0.5} value={farKm} onChange={(e) => updateFarKm(parseFloat(e.target.value) || 3)} className="w-[72px] rounded-md border bg-card px-2 py-1 text-foreground" /> km from their feeder</label>
              <label>Count as same spot within <input type="number" min={5} step={5} value={dupM} onChange={(e) => updateDupM(parseFloat(e.target.value) || 30)} className="w-[72px] rounded-md border bg-card px-2 py-1 text-foreground" /> m</label>
            </div>
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full min-w-[560px] border-collapse bg-card text-sm">
                <thead><tr className="border-b text-left text-muted-foreground">
                  <th className="px-3 py-2 font-medium">Feeder</th><th className="px-3 py-2 text-right font-medium">DTs</th>
                  <th className="px-3 py-2 text-right font-medium">Total kVA</th><th className="px-3 py-2 text-right font-medium">Metered</th>
                  <th className="px-3 py-2 text-right font-medium">No GPS</th><th className="px-3 py-2 text-right font-medium">Far out</th>
                  <th className="px-3 py-2" />
                </tr></thead>
                <tbody>
                  {analyzed.map((f, i) => (
                    <tr key={f.name} className="border-b last:border-0">
                      <td className="px-3 py-2" title={f.name}>{f.name}</td>
                      <td className="px-3 py-2 text-right font-mono"><span className="inline-flex items-center gap-2"><i className="inline-block h-2 rounded bg-primary" style={{ width: `${Math.round(f.dts.length / maxDts * 90)}px` }} />{f.dts.length}</span></td>
                      <td className="px-3 py-2 text-right font-mono">{f.kva.toLocaleString()}</td>
                      <td className="px-3 py-2 text-right font-mono">{f.metered}</td>
                      <td className={cn("px-3 py-2 text-right font-mono", f.missing && "text-destructive")}>{f.missing}</td>
                      <td className={cn("px-3 py-2 text-right font-mono", f.far.length && "text-destructive")}>{f.far.length}</td>
                      <td className="whitespace-nowrap px-3 py-2 text-right">
                        <Button size="sm" variant="outline" className="mr-1" onClick={() => downloadText(`${safeName(shortFeeder(f.name))}.kml`, kmlOneFeeder(analyzed, i), "application/vnd.google-earth.kml+xml")}>KML</Button>
                        <Button size="sm" variant="outline" onClick={() => viewOnMap({ kind: "feeder", feederIndex: i })}>View on map</Button>
                      </td>
                    </tr>
                  ))}
                  <tr className="font-bold">
                    <td className="px-3 py-2">Total</td>
                    <td className="px-3 py-2 text-right font-mono">{totalDts}</td>
                    <td className="px-3 py-2 text-right font-mono">{analyzed.reduce((a, f) => a + f.kva, 0).toLocaleString()}</td>
                    <td className="px-3 py-2 text-right font-mono">{analyzed.reduce((a, f) => a + f.metered, 0)}</td>
                    <td className="px-3 py-2 text-right font-mono">{totalMissing}</td>
                    <td className="px-3 py-2 text-right font-mono">{totalFar}</td>
                    <td />
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section>
            <h3 className="mb-1 text-base font-bold">Possible duplicates across feeders and files</h3>
            <p className="mb-2 text-xs text-muted-foreground">
              DTs in different feeders or files that share an SLRN, sit on the same spot, or have the same or a similar name within 300 m.
              A Google Maps link can only show coordinates, not DT names — names live in the KML. The “KML — both feeders” button downloads
              both feeders' DTs with names plus the matched pair highlighted, and opens in Google Earth or Google My Maps with names visible.
            </p>
            {dups.length ? (
              <>
                <div className="overflow-x-auto rounded-lg border">
                  <table className="w-full min-w-[640px] border-collapse bg-card text-sm">
                    <thead><tr className="border-b text-left text-muted-foreground">
                      <th className="px-3 py-2 font-medium">DT</th><th className="px-3 py-2 font-medium">Matches</th>
                      <th className="px-3 py-2 text-right font-medium">Apart</th><th className="px-3 py-2 font-medium">Why</th>
                      <th className="px-3 py-2 font-medium">Across</th><th className="px-3 py-2 font-medium">View</th>
                    </tr></thead>
                    <tbody>
                      {dups.slice(0, MAX_DUP_ROWS).map((dup, k) => (
                        <tr key={k} className="border-b align-top last:border-0">
                          <td className="px-3 py-2">{dup.a.dt.name}<br /><small className="text-muted-foreground">{shortFeeder(dup.a.feeder.name)} · {dup.a.dt.sourceFile}</small></td>
                          <td className="px-3 py-2">{dup.b.dt.name}<br /><small className="text-muted-foreground">{shortFeeder(dup.b.feeder.name)} · {dup.b.dt.sourceFile}</small></td>
                          <td className="px-3 py-2 text-right font-mono">{Math.round(dup.dk * 1000)} m</td>
                          <td className="px-3 py-2"><span className="rounded-full border border-destructive px-2 py-0.5 text-xs text-destructive">{dup.why}</span></td>
                          <td className="px-3 py-2 text-xs">{dup.across}</td>
                          <td className="whitespace-nowrap px-3 py-2">
                            <a href={googleMapsDirections(dup.a.dt, dup.b.dt)} target="_blank" rel="noopener" className="mr-2 font-medium text-primary">Both</a>
                            <a href={googleMapsPin(dup.a.dt)} target="_blank" rel="noopener" className="mr-2 font-medium text-primary">A</a>
                            <a href={googleMapsPin(dup.b.dt)} target="_blank" rel="noopener" className="mr-2 font-medium text-primary">B</a>
                            <Button size="sm" variant="outline" className="mr-1" onClick={() => viewOnMap({ kind: "pair", dupIndex: k })}>View on map</Button>
                            <Button size="sm" variant="outline" className="mr-1" onClick={() => setPlotIndex(plotIndex === k ? null : k)}>Plot</Button>
                            <Button size="sm" onClick={() => void downloadPairKml(dup, k)}>KML — both feeders</Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {dups.length > MAX_DUP_ROWS && <p className="mt-1 text-xs text-muted-foreground">Showing {MAX_DUP_ROWS} of {dups.length}. The CSV has all of them.</p>}
                {plotIndex !== null && dups[plotIndex] && <PairPlot dup={dups[plotIndex]} />}
              </>
            ) : (
              <p className="text-sm text-muted-foreground">No duplicates found across feeders or files.</p>
            )}
          </section>

          <section>
            <h3 className="mb-2 text-base font-bold">DT names by feeder</h3>
            <div className="relative mb-2 max-w-[340px]">
              <Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search DT names"
                aria-label="Search DT names"
                className="w-full rounded-md border bg-card py-2 pl-8 pr-3 text-sm"
              />
            </div>
            {analyzed.map((f, fi) => {
              const li = f.dts.filter((d) => !q || d.name.toLowerCase().includes(q));
              if (q && !li.length) return null;
              const open = q ? true : openFeeders.has(fi);
              return (
                <details
                  key={f.name}
                  className="mt-2 rounded-lg border bg-card"
                  open={open}
                  onToggle={(e) => {
                    const next = new Set(openFeeders);
                    if ((e.target as HTMLDetailsElement).open) next.add(fi); else next.delete(fi);
                    setOpenFeeders(next);
                  }}
                >
                  <summary className="flex cursor-pointer justify-between gap-2 px-4 py-3 font-medium">
                    {f.name}<span className="font-mono text-muted-foreground">{q ? `${li.length} of ` : ""}{f.dts.length}</span>
                  </summary>
                  <div className="px-4 pb-4">
                    <Button size="sm" variant="outline" onClick={() => downloadText(`${safeName(shortFeeder(f.name))}.kml`, kmlOneFeeder(analyzed, fi), "application/vnd.google-earth.kml+xml")}>
                      Export this feeder (KML zip)
                    </Button>
                    <ol className="mt-2 columns-2 gap-7 text-sm [column-width:260px]">
                      {li.map((d, di) => (
                        <li key={`${d.name}-${di}`} className="flex items-center justify-between gap-2 break-inside-avoid py-0.5">
                          <span>{d.name}{d.lat === null && <span className="text-destructive"> (no GPS)</span>}</span>
                          {d.lat !== null && (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-6 shrink-0 px-1.5 text-xs"
                              title={`Download a KML with just ${d.name}`}
                              onClick={() => downloadText(`${safeName(d.name)}.kml`, kmlOneDt(d, f, fi), "application/vnd.google-earth.kml+xml")}
                            >
                              KML
                            </Button>
                          )}
                        </li>
                      ))}
                    </ol>
                    {f.far.length > 0 && (
                      <p className="mt-2 text-[13px] text-destructive">More than {farKm} km from the rest of this feeder: {f.far.join(", ")}</p>
                    )}
                  </div>
                </details>
              );
            })}
            {q && analyzed.every((f) => !f.dts.some((d) => d.name.toLowerCase().includes(q))) && (
              <p className="mt-2 text-sm text-muted-foreground">No DT names match.</p>
            )}
          </section>
        </>
      )}
    </div>
  );
}
