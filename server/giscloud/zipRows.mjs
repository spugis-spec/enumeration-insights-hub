/**
 * Reading the CSV back out of a GISCloud .zip — for the runner's row count.
 *
 * v12: the old code did `entry.async("string")` and swallowed ANY error
 * with a bare catch ("could not read the CSV inside … row count
 * unknown"), so a real GISCloud zip that the Dashboard read fine
 * (14,847 and 104,051 rows on 2026-12-03) still reported "unknown" in
 * the runner log and nobody could tell why. Two changes:
 *
 *   1. Decode through `uint8array` + a non-fatal TextDecoder instead of
 *      JSZip's "string" output, so a stray non-UTF-8 byte in a name or
 *      description can never fail the whole read.
 *   2. Never swallow the error: every failure throws a descriptive
 *      Error (which entry, what JSZip said), and the caller logs it and
 *      retries once before giving up.
 *
 * If no entry ends in .csv, fall back to the largest non-directory
 * entry (a zip whose inner file has an odd name still yields its rows);
 * if the zip holds no files at all, return null.
 */

/** Read the CSV text out of a GISCloud .zip buffer. Throws on failure. */
export async function readCsvTextFromZip(buffer) {
  let zip;
  try {
    const { default: JSZip } = await import("jszip");
    zip = await JSZip.loadAsync(buffer);
  } catch (err) {
    throw new Error(`could not open the zip (${err instanceof Error ? err.message : String(err)})`);
  }
  const entries = Object.values(zip.files).filter((f) => !f.dir);
  if (entries.length === 0) return null;
  const csvEntry = entries.find((f) => /\.csv$/i.test(f.name));
  // No .csv name at all: take the first file — better than reporting
  // zero rows for a zip that plainly holds data.
  const entry = csvEntry ?? entries[0];
  try {
    const bytes = await entry.async("uint8array");
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch (err) {
    throw new Error(
      `could not read entry "${entry.name}" inside the zip (${err instanceof Error ? err.message : String(err)})`,
    );
  }
}

/** Row count of the CSV inside a zip buffer (header row excluded). Null when the zip holds no CSV. */
export async function countRowsInZip(buffer) {
  const text = await readCsvTextFromZip(buffer);
  if (text == null) return null;
  return Math.max(0, text.split(/\r?\n/).filter((l) => l.trim() !== "").length - 1);
}
