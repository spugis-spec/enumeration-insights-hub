import { useMemo, useState } from "react";
import * as XLSX from "xlsx";
import { toast } from "sonner";
import { Download, Loader2, Plus } from "lucide-react";
import type { Model } from "@/lib/field/data";
import { createSnapshot, logUpload } from "@/lib/field/dataTools";
import { Button } from "@/components/ui/button";
import { useConfirm } from "./ConfirmDialog";
import {
  EXTRACTOR_COLUMNS,
  addExtractorRowsToDb,
  dbLookupRows,
  extractExtractorRows,
  extractorFileName,
  helperNamesFromTables,
  lookupRowsFromTables,
  planDbAdd,
  readExtractorFile,
  rowsToAoa,
  rowsToCsv,
  tablesToSourceRows,
  type ExtractorRow,
  type SourceRow,
} from "@/lib/field/feederExtractor";

/**
 * Feeder Extractor, inside the Field Manager Data Upload card for "1. Feeder & DT lookup".
 * Same five steps as Immanuel's standalone feeder_extractor.html — same stats, same
 * preview of the first 50 NEW rows only — except step 3 uses the feeders and DTs
 * already saved in the app's database by default (an uploaded lookup file is still
 * available as an alternative), and the result can be added straight into the database.
 */
export function FeederExtractor({ m, onAdded, disabled }: { m: Model; onAdded: () => void; disabled?: boolean }) {
  const { ask, dialog } = useConfirm();
  const [srcFile, setSrcFile] = useState<File | null>(null);
  const [srcRows, setSrcRows] = useState<SourceRow[] | null>(null);
  const [srcInfo, setSrcInfo] = useState("");
  const [srcErr, setSrcErr] = useState("");
  const [reading, setReading] = useState<string | null>(null);
  const [ids, setIds] = useState("");
  const [lookupMode, setLookupMode] = useState<"db" | "file">("db");
  const [lkpFile, setLkpFile] = useState<File | null>(null);
  const [lkpRows, setLkpRows] = useState<ExtractorRow[] | null>(null);
  const [lkpInfo, setLkpInfo] = useState("");
  const [hlpFile, setHlpFile] = useState<File | null>(null);
  const [helper, setHelper] = useState<Record<string, string> | null>(null);
  const [hlpInfo, setHlpInfo] = useState("");
  const [addSummary, setAddSummary] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [addProgress, setAddProgress] = useState("");

  const wantedIds = useMemo(() => ids.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean), [ids]);

  const result = useMemo(() => {
    if (!srcRows) return null;
    return extractExtractorRows({
      sourceRows: srcRows,
      wantedIds,
      lookupRows: lookupMode === "file" ? lkpRows : dbLookupRows(m),
      helperNames: helper ?? undefined,
      dbFeeders: m.feeders,
      dbDtIds: lookupMode === "db" ? m.dts.map((d) => d.dt_id) : undefined,
    });
  }, [srcRows, wantedIds, lookupMode, lkpRows, helper, m]);

  async function onSrcFile(f: File) {
    setSrcFile(f);
    setSrcRows(null);
    setSrcInfo("");
    setSrcErr("");
    setAddSummary(null);
    setReading("Reading the file…");
    try {
      const tables = await readExtractorFile(f, setReading);
      const { rows, used, skipped } = await tablesToSourceRows(tables, setReading);
      if (!used) {
        setSrcErr(
          `No file with feeder_id and dss_id columns was found${skipped.length ? ` (checked: ${skipped.join(", ")})` : ""}.`,
        );
        return;
      }
      setSrcRows(rows);
      const n = new Set(rows.map((r) => r.feederid)).size;
      setSrcInfo(
        `${rows.length.toLocaleString()} rows loaded from ${used} file${used > 1 ? "s" : ""}, ${n.toLocaleString()} different feeder IDs.` +
          (skipped.length ? ` Skipped (columns not recognised): ${skipped.join(", ")}` : ""),
      );
    } catch (e: any) {
      setSrcErr(e?.message ?? "Couldn't read that file");
    } finally {
      setReading(null);
    }
  }

  async function onLkpFile(f: File) {
    setLkpFile(f);
    setLkpRows(null);
    setLkpInfo("");
    setAddSummary(null);
    try {
      const rows = lookupRowsFromTables(await readExtractorFile(f));
      if (!rows.length) {
        setLkpInfo("This file needs the result columns including DT_ID.");
        return;
      }
      setLkpRows(rows);
      setLkpInfo(`${rows.length.toLocaleString()} existing rows loaded.`);
    } catch (e: any) {
      setLkpInfo(e?.message ?? "Couldn't read that file");
    }
  }

  async function onHlpFile(f: File) {
    setHlpFile(f);
    setHelper(null);
    setHlpInfo("");
    try {
      const map = helperNamesFromTables(await readExtractorFile(f));
      const n = Object.keys(map).length;
      if (!n) {
        setHlpInfo("Could not find a feeder ID column and a feeder name column.");
        return;
      }
      setHelper(map);
      setHlpInfo(`${n.toLocaleString()} feeder names loaded.`);
    } catch (e: any) {
      setHlpInfo(e?.message ?? "Couldn't read that file");
    }
  }

  function downloadExcel() {
    if (!result?.all.length) return;
    const ws = XLSX.utils.aoa_to_sheet(rowsToAoa(result.all));
    // IDs are written as text so Excel never turns 12-digit DT IDs into 5.01E+11.
    Object.keys(ws).forEach((k) => {
      if (k[0] !== "!") {
        ws[k]!.t = "s";
        ws[k]!.z = "@";
      }
    });
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "feeders");
    XLSX.writeFile(wb, extractorFileName(wantedIds) + ".xlsx");
    toast.success(`Downloaded ${result.all.length.toLocaleString()} rows`);
  }

  function downloadCsv() {
    if (!result?.all.length) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(["\ufeff" + rowsToCsv(result.all)], { type: "text/csv" }));
    a.download = extractorFileName(wantedIds) + ".csv";
    a.click();
    toast.success(`Downloaded ${result.all.length.toLocaleString()} rows`);
  }

  function addToDatabase() {
    if (!result || !result.fresh.length || adding) return;
    const plan = planDbAdd(result.fresh, m);
    const already = (result.stats.alreadyInLookup ?? 0) + plan.skippedExisting;
    const unplaceable = plan.skippedNoDt + plan.skippedNoFeeder;
    const newFeederList = plan.feeders.map((f) => `${f.feeder_id} (${f.feeder_name})`).join(", ");
    ask({
      title: "Add the new DTs to the database?",
      body: (
        <>
          <p>
            <b>{plan.dts.length.toLocaleString()} new DT{plan.dts.length === 1 ? "" : "s"}</b> will
            be added as <b>Not assigned</b>
            {plan.feeders.length > 0 && (
              <>
                {" "}under <b>{plan.feeders.length} new feeder{plan.feeders.length === 1 ? "" : "s"}</b>:{" "}
                {newFeederList}
              </>
            )}
            .
          </p>
          <p>
            {already > 0 && (
              <>
                {already.toLocaleString()} row{already === 1 ? "" : "s"} already in the database{" "}
                {already === 1 ? "is" : "are"} skipped.{" "}
              </>
            )}
            {unplaceable > 0 && (
              <>
                {unplaceable} row{unplaceable === 1 ? "" : "s"} cannot be added (no DT ID or no
                feeder).{" "}
              </>
            )}
            Nothing already in the database is changed, and allocations are kept. A restore point
            is saved first, so you can undo this under Data management.
          </p>
        </>
      ),
      confirmLabel: `Add ${plan.dts.length.toLocaleString()} DT${plan.dts.length === 1 ? "" : "s"}`,
      onConfirm: () => void runAdd(plan, already, unplaceable),
    });
  }

  async function runAdd(
    plan: ReturnType<typeof planDbAdd>,
    already: number,
    unplaceable: number,
  ) {
    setAdding(true);
    setAddSummary(null);
    setAddProgress("Saving a restore point first…");
    try {
      try {
        await createSnapshot(`Before Feeder Extractor add (${srcFile?.name ?? "source file"})`, m);
      } catch (e: any) {
        const goOn = window.confirm(
          `Couldn't save a restore point (${e?.message ?? "unknown error"}).\n\nContinue WITHOUT a restore point?`,
        );
        if (!goOn) return;
      }
      setAddProgress("Adding to the database…");
      const done = await addExtractorRowsToDb(plan, (label, d, t) =>
        setAddProgress(`${label} · ${d.toLocaleString()} / ${t.toLocaleString()}`),
      );
      await logUpload({
        kind: "lookup",
        filename: srcFile?.name ?? "Feeder Extractor",
        rows_read: srcRows?.length ?? 0,
        rows_with_dt: result?.stats.extracted ?? 0,
        saved: done.feedersCreated + done.dtsAdded,
        users: 0,
        dts: done.dtsAdded,
        feeders: done.feedersCreated,
        date_from: null,
        date_to: null,
        note: `Feeder Extractor: added ${done.dtsAdded} DTs, created ${done.feedersCreated} feeders, skipped ${already} already in the database${unplaceable ? `, ${unplaceable} could not be added` : ""}`,
      });
      const summary =
        `Added ${done.dtsAdded.toLocaleString()} DT${done.dtsAdded === 1 ? "" : "s"} to the database` +
        (done.feedersCreated
          ? ` and created ${done.feedersCreated} new feeder${done.feedersCreated === 1 ? "" : "s"} (${plan.feeders.map((f) => f.feeder_id).join(", ")})`
          : ", no new feeders") +
        (already ? ` · ${already.toLocaleString()} skipped as already there` : "") +
        (unplaceable ? ` · ${unplaceable} could not be added (no DT ID or no feeder)` : "") +
        ".";
      setAddSummary(summary);
      toast.success(summary);
      onAdded();
    } catch (e: any) {
      toast.error(e?.message ?? "Couldn't add the DTs to the database");
      setAddSummary(`Couldn't add the DTs: ${e?.message ?? "unknown error"}. Nothing was changed by this attempt — check the message and try again.`);
    } finally {
      setAdding(false);
      setAddProgress("");
    }
  }

  const stats = result?.stats;
  const idInfo = srcRows
    ? wantedIds.length
      ? `${new Set(result!.generated.map((r) => r.FEEDER_ID)).size} of ${wantedIds.length} feeder ID(s) found${result!.missingIds.length ? ` — not found: ${result!.missingIds.join(", ")}` : ""}.`
      : "Leave blank to take every feeder in the file."
    : "Leave blank to take every feeder in the file.";

  const fileLabel = (label: string, file: File | null, onPick: (f: File) => void, accept = ".zip,.xlsx,.xls,.csv") => (
    <label className="flex cursor-pointer items-center justify-center rounded-md border-2 border-dashed border-input p-4 text-sm font-bold hover:border-accent">
      <span className="max-w-full truncate">{file?.name ?? label}</span>
      <input
        type="file"
        accept={accept}
        aria-label={label}
        className="hidden"
        disabled={disabled || !!reading || adding}
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void onPick(f);
          e.target.value = "";
        }}
      />
    </label>
  );

  return (
    <div className="mt-4 border-t pt-4">
      <h3 className="mb-1 font-display text-sm font-bold uppercase tracking-wide">Feeder Extractor</h3>
      <p className="mb-3 text-sm text-muted-foreground">
        Pull feeder &amp; DT rows out of a source file and add the new ones straight into the
        database. Works like the standalone Feeder Extractor: the preview shows only the new rows.
      </p>

      <div className="space-y-4">
        <div>
          <div className="mb-1 text-sm font-bold">1. Upload the source file (.zip)</div>
          {fileLabel("Choose .zip / Excel / CSV file", srcFile, onSrcFile)}
          <p className="mt-1 text-xs text-muted-foreground">
            A zip can hold one or several spreadsheets (.xlsx, .xls, .csv); they are combined.
            Needs the columns dss_id and feeder_id (plus dss_name, dss_type, area_id, feeder_type,
            long_x, lat_y, which fill the matching result columns).
          </p>
          {reading && <p className="mt-1 text-sm font-bold">{reading}</p>}
          {srcErr && <p className="mt-1 text-sm font-bold text-destructive">{srcErr}</p>}
          {srcInfo && <p className="mt-1 text-sm font-bold text-success">{srcInfo}</p>}
        </div>

        <div>
          <div className="mb-1 text-sm font-bold">2. Feeder IDs to extract</div>
          <textarea
            aria-label="Feeder IDs to extract"
            value={ids}
            onChange={(e) => setIds(e.target.value)}
            placeholder="e.g. 501101   (separate several with commas, spaces or new lines)"
            disabled={disabled || adding}
            className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
            rows={3}
          />
          <p className="mt-1 text-xs text-muted-foreground">{idInfo}</p>
          <p className="text-xs text-muted-foreground">
            FEEDER NAME and STATUS are left empty in new rows. FEEDER NAME is filled only if the
            lookup (step 3) or the feeder name helper (step 4) has a name for that feeder ID.
          </p>
        </div>

        <div>
          <div className="mb-1 text-sm font-bold">3. Existing feeder lookup (optional)</div>
          <div className="mb-2 flex flex-wrap gap-2" role="group" aria-label="Existing feeder lookup source">
            <Button
              size="sm"
              variant={lookupMode === "db" ? "default" : "outline"}
              aria-pressed={lookupMode === "db"}
              disabled={disabled || adding}
              onClick={() => setLookupMode("db")}
            >
              Use my saved database
            </Button>
            <Button
              size="sm"
              variant={lookupMode === "file" ? "default" : "outline"}
              aria-pressed={lookupMode === "file"}
              disabled={disabled || adding}
              onClick={() => setLookupMode("file")}
            >
              Upload a lookup file
            </Button>
          </div>
          {lookupMode === "db" ? (
            <p className="text-sm text-muted-foreground">
              Using the feeders and DTs already saved in the app — no file needed. Now:{" "}
              <b>{m.feeders.length} feeders, {m.dts.length} DTs</b>. Rows whose DT_ID is already
              in the database are kept out of the new rows.
            </p>
          ) : (
            <>
              {fileLabel("Choose lookup file", lkpFile, onLkpFile)}
              <p className="mt-1 text-xs text-muted-foreground">
                A file with the result columns (FEEDER NAME, FEEDER_ID, AREA, FEEDER_TYPE, DT_NAME,
                DT_ID, DT_TYPE, STATUS, LONGITUDE, LATITUDE). Its rows are kept, and extracted rows
                whose DT_ID is not already in it are added.
              </p>
              {lkpInfo && <p className="mt-1 text-sm font-bold text-success">{lkpInfo}</p>}
            </>
          )}
        </div>

        <div>
          <div className="mb-1 text-sm font-bold">4. Feeder name helper (optional)</div>
          {fileLabel("Choose feeder name file", hlpFile, onHlpFile)}
          <p className="mt-1 text-xs text-muted-foreground">
            A file with a feeder ID column and a feeder name column. Used for any feeder ID that
            has no name in the lookup.
          </p>
          {hlpInfo && <p className="mt-1 text-sm font-bold text-success">{hlpInfo}</p>}
        </div>

        <div>
          <div className="mb-1 text-sm font-bold">5. Result</div>
          {stats && (
            <div className="mb-2 flex flex-wrap gap-5 text-sm">
              {(
                [
                  ["Rows extracted", stats.extracted],
                  ["Already in lookup", stats.alreadyInLookup ?? "–"],
                  ["New rows added", stats.newRows],
                  ["Final rows", stats.finalRows],
                  ...(stats.duplicates ? [["Duplicate DT IDs skipped", stats.duplicates] as const] : []),
                ] as [string, number | string][]
              ).map(([label, v]) => (
                <div key={label}>
                  <div className="text-xl font-bold">{typeof v === "number" ? v.toLocaleString() : v}</div>
                  <div className="text-xs text-muted-foreground">{label}</div>
                </div>
              ))}
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={!result?.all.length || disabled || adding} onClick={downloadExcel}>
              <Download /> Download Excel
            </Button>
            <Button size="sm" variant="outline" disabled={!result?.all.length || disabled || adding} onClick={downloadCsv}>
              <Download /> Download CSV
            </Button>
            <Button size="sm" variant="outline" disabled={!result?.fresh.length || disabled || adding} onClick={addToDatabase}>
              {adding ? <Loader2 className="animate-spin" /> : <Plus />}
              {adding ? (addProgress || "Adding…") : `Add new DTs to database${result?.fresh.length ? ` (${result.fresh.length})` : ""}`}
            </Button>
          </div>
          {addSummary && (
            <p className="mt-2 rounded-md border border-success bg-success/10 p-2 text-sm">{addSummary}</p>
          )}
          {result && result.fresh.length > 0 && (
            <div className="mt-3 max-h-80 overflow-auto rounded-md border">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-card text-left">
                  <tr>
                    {EXTRACTOR_COLUMNS.map((c) => (
                      <th key={c} className="whitespace-nowrap p-2">{c}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {result.fresh.slice(0, 50).map((r, i) => (
                    <tr key={i} className="border-t">
                      {EXTRACTOR_COLUMNS.map((c) => (
                        <td key={c} className="whitespace-nowrap p-2">{r[c] ?? ""}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="mt-1 text-xs text-muted-foreground">
            Preview shows the first 50 new rows only (the ones being added), not the rows already
            in your lookup file.
          </p>
        </div>
      </div>
      {dialog}
    </div>
  );
}
