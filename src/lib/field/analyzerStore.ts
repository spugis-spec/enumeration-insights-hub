import type { AnalyzerFeeder } from "./dtAnalyzer";

/**
 * The Underground DT Analyzer's saved analysis — kept in this browser only
 * (IndexedDB, database "eih-analyzer", one key: "latest"). No Firestore, no
 * cloud save: this is Immanuel's working analysis, not shared data.
 *
 * What is saved: the parsed feeders (DTs with names, coordinates, SLRN,
 * rating, metered flag and source file, plus the original spreadsheet row
 * each KML placemark needs), the far-km / same-spot settings, the source
 * file names, and a saved-at timestamp. The raw uploaded file bytes are
 * NOT stored — the parsed data is everything the analysis needs, and the
 * far-out flags and duplicates are re-derived from it on restore.
 *
 * Every function fails soft: if IndexedDB is missing or refuses (private
 * mode, blocked storage), saves return false and loads return null, and
 * the tab keeps working for the session — it just won't survive a refresh.
 */

export type SavedAnalyzerAnalysis = {
  version: 1;
  /** ISO timestamp of the save. */
  savedAt: string;
  /** Source file names (picked files, or files inside the picked zip). */
  files: string[];
  /** Far-out threshold in km. */
  farKm: number;
  /** Same-spot window in metres. */
  dupM: number;
  /** Parsed feeders, exactly as parseAnalyzerItems returned them. */
  feeders: AnalyzerFeeder[];
};

const DB_NAME = "eih-analyzer";
const STORE_NAME = "analysis";
const KEY = "latest";

function idb(): IDBFactory | null {
  try {
    return typeof indexedDB === "undefined" ? null : indexedDB;
  } catch {
    return null;
  }
}

function openDb(): Promise<IDBDatabase | null> {
  const factory = idb();
  if (!factory) return Promise.resolve(null);
  return new Promise((resolve) => {
    let req: IDBOpenDBRequest;
    try {
      req = factory.open(DB_NAME, 1);
    } catch {
      return resolve(null);
    }
    req.onupgradeneeded = () => {
      try {
        if (!req.result.objectStoreNames.contains(STORE_NAME)) req.result.createObjectStore(STORE_NAME);
      } catch {
        /* the store may already exist — the open still succeeds */
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
}

function request<T>(req: IDBRequest<T>): Promise<T | null> {
  return new Promise((resolve) => {
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => resolve(null);
  });
}

function isValidSaved(v: unknown): v is SavedAnalyzerAnalysis {
  if (!v || typeof v !== "object") return false;
  const s = v as Partial<SavedAnalyzerAnalysis>;
  return (
    s.version === 1 &&
    typeof s.savedAt === "string" &&
    Array.isArray(s.files) &&
    typeof s.farKm === "number" &&
    typeof s.dupM === "number" &&
    Array.isArray(s.feeders)
  );
}

/** Save the latest analysis. Returns false when it could not be stored. */
export async function saveAnalyzerAnalysis(data: SavedAnalyzerAnalysis): Promise<boolean> {
  try {
    const db = await openDb();
    if (!db) return false;
    const tx = db.transaction(STORE_NAME, "readwrite");
    await request(tx.objectStore(STORE_NAME).put(JSON.stringify(data), KEY));
    db.close();
    return true;
  } catch {
    return false;
  }
}

/** Load the latest saved analysis, or null when there is none / it is unreadable. */
export async function loadAnalyzerAnalysis(): Promise<SavedAnalyzerAnalysis | null> {
  try {
    const db = await openDb();
    if (!db) return null;
    const tx = db.transaction(STORE_NAME, "readonly");
    const raw = await request<string>(tx.objectStore(STORE_NAME).get(KEY));
    db.close();
    if (typeof raw !== "string") return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    return isValidSaved(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Clear the saved analysis. Returns false when it could not be cleared. */
export async function clearAnalyzerAnalysis(): Promise<boolean> {
  try {
    const db = await openDb();
    if (!db) return false;
    const tx = db.transaction(STORE_NAME, "readwrite");
    await request(tx.objectStore(STORE_NAME).delete(KEY));
    db.close();
    return true;
  } catch {
    return false;
  }
}

/** True when this browser can open the analyzer's IndexedDB at all. */
export async function analyzerStorageAvailable(): Promise<boolean> {
  const db = await openDb();
  if (!db) return false;
  db.close();
  return true;
}
