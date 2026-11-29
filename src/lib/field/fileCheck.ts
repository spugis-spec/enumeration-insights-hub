import { readRow, type CaptureRow } from "./captureEngine";
import { activeAllocs, type DT, type Model } from "./data";

/**
 * "Check DTs against a file" scan (DT Allocation → 📁 Check DTs against a file).
 *
 * A DT counts as found if it appears on ANY of the chosen dates (union across dates).
 * The scan is pure and chunkable: call it on a slice of rows and merge the results.
 */

const keyOf = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

export type FileCheckDay = { date: string; rows: number; withDt: number };
export type FileCheckScan = { dts: Set<string>; perDate: FileCheckDay[]; totalRows: number };

export function createFileCheckScan(dates: string[]): FileCheckScan {
  return { dts: new Set(), perDate: dates.map((date) => ({ date, rows: 0, withDt: 0 })), totalRows: 0 };
}

/** Folds parsed capture rows into the scan. Rows dated outside the chosen dates are ignored. */
export function scanFileCheckRows(rows: CaptureRow[], dates: string[]): FileCheckScan {
  const scan = createFileCheckScan(dates);
  const byDate = new Map(scan.perDate.map((p) => [p.date, p]));
  for (const r of rows) {
    const f = readRow(r);
    if (!f.day || !byDate.has(f.day)) continue;
    const day = byDate.get(f.day)!;
    scan.totalRows++;
    day.rows++;
    if (f.dt) { day.withDt++; scan.dts.add(keyOf(f.dt)); }
  }
  return scan;
}

/** Merges a chunk scan into the running scan (same dates). */
export function mergeFileCheckScan(into: FileCheckScan, chunk: FileCheckScan): void {
  for (const d of chunk.dts) into.dts.add(d);
  into.totalRows += chunk.totalRows;
  for (const c of chunk.perDate) {
    const day = into.perDate.find((p) => p.date === c.date);
    if (day) { day.rows += c.rows; day.withDt += c.withDt; }
  }
}

export type FileCheckMissing = { dt: DT; holders: string[]; kind: string };

/**
 * Ongoing (assigned) DTs on the feeder that appear on NONE of the chosen dates — the ones to
 * mark complete. Found DTs stay ongoing, and only ticked DTs are completed by the caller.
 * Unassigned and completed DTs are never listed here.
 */
export function missingAssignedDts(m: Model, feederId: string, found: Set<string>): FileCheckMissing[] {
  return m.dts
    .filter((d) => d.feeder_id === feederId && d.status === "assigned" && !found.has(keyOf(d.dt_id)))
    .map((d) => {
      const live = activeAllocs(m, d.dt_id);
      const holders = live.map((a) => m.enumById.get(a.enumerator_id)).filter((e): e is NonNullable<typeof e> => !!e).map((e) => e.full_name || e.username);
      const self = live.some((a) => a.self_assigned);
      const kind = self ? (live.some((a) => a.self_assigned && a.authorized === true) ? "Self-assigned · Authorized" : "Self-assigned · awaiting authorization") : "Assigned";
      return { dt: d, holders, kind };
    })
    .sort((a, b) => (a.dt.dt_name ?? a.dt.dt_id).localeCompare(b.dt.dt_name ?? b.dt.dt_id));
}
