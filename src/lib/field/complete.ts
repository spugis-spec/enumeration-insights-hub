import { patchMany } from "./db";
import { activeAllocs, type DT, type Model } from "./data";

export type CompleteResult = {
  /** DTs actually marked completed. */
  completed: number;
  /** DTs left alone because no holder or capture is on record for them. */
  skipped: number;
  /** DT IDs of the skipped DTs. */
  skippedIds: string[];
};

/**
 * Marks DTs completed: closes their active allocations and sets the DT to Completed.
 *
 * Guard: a DT is only completed when there is evidence somebody worked on it — an active
 * allocation for it, or a capture submission for it in the saved model. A DT with neither
 * (no holder, no capture) is skipped, never completed, so a DT can never become completed
 * without at least a person who worked on it. Assigned DTs have active allocations, so
 * they pass; unassigned DTs that were captured before have submissions, so they pass too.
 */
export async function completeDts(m: Model, list: DT[]): Promise<CompleteResult> {
  const todo = list.filter((d) => d.status !== "completed");
  if (!todo.length) return { completed: 0, skipped: 0, skippedIds: [] };
  const submitted = new Set<string>();
  for (const s of m.submissions) if (s.dt_id) submitted.add(s.dt_id);
  const ok: DT[] = [];
  const skipped: DT[] = [];
  for (const d of todo) {
    if (activeAllocs(m, d.dt_id).length > 0 || submitted.has(d.dt_id)) ok.push(d);
    else skipped.push(d);
  }
  if (!ok.length) return { completed: 0, skipped: skipped.length, skippedIds: skipped.map((d) => d.dt_id) };
  const today = new Date().toISOString().slice(0, 10);
  const now = new Date().toISOString();
  const allocs = ok.flatMap((d) => activeAllocs(m, d.dt_id));
  await patchMany("allocations", allocs.map((a) => ({ id: a.id, patch: { status: "completed", completed_on: today } })));
  await patchMany("dts", ok.map((d) => ({ id: d.id, patch: { status: "completed", updated_at: now } })));
  return { completed: ok.length, skipped: skipped.length, skippedIds: skipped.map((d) => d.dt_id) };
}
