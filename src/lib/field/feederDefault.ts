/**
 * Default feeder for DT Allocation — saved in the cloud as well as on this
 * device, so it survives closing the browser, clearing site data, and
 * switching devices (v11).
 *
 * Why two places? The old code kept the default ONLY in this browser's
 * localStorage, so anything that wiped site data (Immanuel's browser was
 * clearing it on exit until 2026-12-03) silently reset the tab to the
 * first feeder in the list — often one already completed or with no work
 * on it — with no warning.
 *
 * Storage: one field on the signed-in user's own profile document,
 * `users/{uid}.allocDefaultFeeder` (the same `users/{uid}` role record
 * the Field Manager already reads for the role — see useRole() in
 * data.ts). Firestore rules let a user update ONLY that field on their
 * own document (firebase/firestore.rules); an admin can update any
 * profile as before. When the cloud write fails (offline, not signed in,
 * rules not deployed yet), the local copy still works — the save reports
 * that the cloud copy did not stick, instead of pretending it did.
 *
 * Precedence: cloud wins when both exist (it is the copy that follows
 * the user); localStorage is the fast first paint and the offline
 * fallback. If the saved feeder is not in the current list, the caller
 * must say so — never silently fall back to the first feeder.
 */
import { deleteField, doc, getDoc, setDoc } from "firebase/firestore";
import { auth, db } from "./firebase";
import { feederStats, type Model } from "./data";

export type FeederDefault = { feederId: string; statusF: string };

/** localStorage key (kept — the v7-v10 default already lives under it). */
export const ALLOC_DEFAULT_KEY = "eih_alloc_default";

/** Field on the user's own `users/{uid}` profile document. */
export const ALLOC_DEFAULT_CLOUD_FIELD = "allocDefaultFeeder";

export function isFeederDefault(v: unknown): v is FeederDefault {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as { feederId?: unknown }).feederId === "string" &&
    (v as { feederId: string }).feederId.length > 0 &&
    typeof (v as { statusF?: unknown }).statusF === "string"
  );
}

export function readLocalDefault(): FeederDefault | null {
  try {
    if (typeof window === "undefined") return null;
    const v = JSON.parse(window.localStorage.getItem(ALLOC_DEFAULT_KEY) || "null");
    return isFeederDefault(v) ? { feederId: v.feederId, statusF: v.statusF } : null;
  } catch {
    return null;
  }
}

export function saveLocalDefault(d: FeederDefault) {
  try {
    window.localStorage.setItem(ALLOC_DEFAULT_KEY, JSON.stringify(d));
  } catch {
    /* private mode: not saved */
  }
}

export function clearLocalDefault() {
  try {
    window.localStorage.removeItem(ALLOC_DEFAULT_KEY);
  } catch {
    /* ignore */
  }
}

/** The cloud copy wins when both exist; localStorage is the fallback. */
export function resolveDefault(
  local: FeederDefault | null,
  cloud: FeederDefault | null,
): FeederDefault | null {
  return cloud ?? local;
}

/** Read the cloud copy. Never throws — null means "none saved" or "could not read". */
export async function loadCloudDefault(): Promise<FeederDefault | null> {
  try {
    await auth().authStateReady();
    const uid = auth().currentUser?.uid;
    if (!uid) return null;
    const snap = await getDoc(doc(db(), "users", uid));
    const v = snap.data()?.[ALLOC_DEFAULT_CLOUD_FIELD];
    return isFeederDefault(v) ? { feederId: v.feederId, statusF: v.statusF } : null;
  } catch {
    return null;
  }
}

/**
 * Write the cloud copy. Throws when there is no signed-in user or the
 * write is rejected — the caller must tell the user the cloud copy did
 * not stick (the local copy still applies on this device).
 */
export async function saveCloudDefault(d: FeederDefault): Promise<void> {
  await auth().authStateReady();
  const uid = auth().currentUser?.uid;
  if (!uid) throw new Error("not signed in — the default was saved on this device only");
  await setDoc(doc(db(), "users", uid), { [ALLOC_DEFAULT_CLOUD_FIELD]: d }, { merge: true });
}

/** Remove the cloud copy. Best-effort: never throws. */
export async function clearCloudDefault(): Promise<void> {
  try {
    await auth().authStateReady();
    const uid = auth().currentUser?.uid;
    if (!uid) return;
    await setDoc(doc(db(), "users", uid), { [ALLOC_DEFAULT_CLOUD_FIELD]: deleteField() }, { merge: true });
  } catch {
    /* local copy is already gone — the cloud copy will be overwritten next save */
  }
}

/**
 * First feeder (in list order) that actually has open work — unassigned
 * or assigned DTs. Used when no default is saved at all, so the tab
 * never opens on a completed / no-work feeder just because it is first
 * in the list. Returns null when no feeder has open work.
 */
export function firstFeederWithOpenWork(m: Model): string | null {
  for (const f of m.feeders) {
    const s = feederStats(m, f.feeder_id);
    if (s.unassigned + s.assigned > 0) return f.feeder_id;
  }
  return null;
}
