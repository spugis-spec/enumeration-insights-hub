import { DT_STATUSES, type Model } from "./data";

/**
 * STATUS import for the Feeder & DT lookup upload (Data Uploads → 1. Feeder & DT lookup).
 *
 * A lookup file can carry a STATUS column (completed / assigned / unassigned / problematic).
 * Those values are only ever used to fill in DTs the app knows nothing about yet: a DT that is
 * new, or whose recorded status is still "unassigned". A status the app itself has recorded —
 * assigned, completed, problematic, access denied — is NEVER overwritten by the lookup file,
 * so re-uploading a lookup can never undo allocations or completions made in the app.
 *
 * Guard: a file STATUS that claims work was done — "completed" or "assigned" — is only
 * applied when the app already has evidence somebody worked on that DT: an allocation record
 * for it, a workers record on it, or a capture submission for it. Without that evidence the
 * file value is ignored and the DT stays unassigned, so a mistaken "completed" in a lookup
 * file can never silently complete a DT nobody was ever assigned to. Statuses that do not
 * claim work was done ("unassigned", "problematic", "access_denied") keep the old behaviour.
 */

const KNOWN = new Set<string>(DT_STATUSES.map((s) => s.value));
/** File statuses that claim somebody worked on the DT — these are the guarded ones. */
const WORK_CLAIM = new Set(["completed", "assigned"]);

/** Normalises a raw file STATUS cell to an app DT status, or null when it carries nothing usable. */
export function normaliseLookupStatus(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let s = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (s === "complete") s = "completed";
  return KNOWN.has(s) ? s : null;
}

/**
 * The DT IDs that have evidence somebody worked on them in the saved model: any allocation
 * record for the DT (active, completed or cancelled — somebody was assigned before), any
 * workers record on the DT, or any capture submission for the DT.
 */
export function buildWorkEvidenceSet(m: Model): Set<string> {
  const out = new Set<string>();
  for (const [dtId] of m.allocsByDt) if (dtId) out.add(dtId);
  for (const s of m.submissions) if (s.dt_id) out.add(s.dt_id);
  for (const d of m.dts) if ((d.workers ?? []).some((w) => (w?.username ?? "").trim() !== "")) out.add(d.dt_id);
  return out;
}

/**
 * The status to write for one DT on a lookup upload, or null to write nothing.
 * `current` is the DT's status in the app right now (null/undefined = new DT, or no status
 * recorded yet). `raw` is the file row's raw STATUS value. `opts.hasWorkEvidence` says
 * whether the app already has evidence somebody worked on this DT (an allocation, a workers
 * record, or a capture submission — see buildWorkEvidenceSet). It defaults to false, so a
 * "completed"/"assigned" from the file is never applied on a bare call.
 */
export function lookupStatusFor(
  current: string | null | undefined,
  raw: unknown,
  opts?: { hasWorkEvidence?: boolean },
): string | null {
  const fromFile = normaliseLookupStatus(raw);
  if (!fromFile) return null;
  // A recorded in-app status (anything but "unassigned") always wins over the file.
  if (current != null && current !== "" && current !== "unassigned") return null;
  // A file claim that work was done needs a person behind it in the app. Without evidence
  // the DT stays unassigned — it is reported as ignored by the upload, never written.
  if (WORK_CLAIM.has(fromFile) && !opts?.hasWorkEvidence) return null;
  return fromFile;
}
