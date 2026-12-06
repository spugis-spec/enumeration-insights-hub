/**
 * Reading the CSV back out of a GISCloud .zip — for the runner's row count.
 *
 * v15: no jszip. The old code dynamically imported that library, but
 * jszip was added to package.json in v4 and Immanuel's node_modules
 * never got it (he last ran `npm install` before that) — so every live
 * run logged "could not read the CSV inside … row count unknown" even
 * though the zips were fine and the Dashboard read the rows on attach.
 * The reader below uses Node built-ins only: it walks the central
 * directory, inflates the chosen entry with zlib, and verifies its CRC32.
 *
 * v12 behaviour kept: decode with a non-fatal TextDecoder so a stray
 * non-UTF-8 byte can never fail the whole read; never swallow the error
 * — every failure throws a descriptive Error (which entry, what went
 * wrong), and the caller logs it and retries once before giving up.
 *
 * If no entry ends in .csv, fall back to the largest non-directory
 * entry (a zip whose inner file has an odd name still yields its rows);
 * if the zip holds no files at all, return null.
 */
import { inflateRawSync } from "node:zlib";
import { crc32 } from "./zipWrite.mjs";

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

function toBuf(buffer) {
  return Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
}

/** Find the End of Central Directory record; throws when there is none. */
function findEocd(buf) {
  // The EOCD is the last 22 bytes plus an optional comment (up to 64 KiB).
  const tail = Math.min(buf.length, 65557);
  for (let i = buf.length - 22; i >= buf.length - tail; i--) {
    if (buf.readUInt32LE(i) !== EOCD_SIG) continue;
    const cdSize = buf.readUInt32LE(i + 12);
    const cdOffset = buf.readUInt32LE(i + 16);
    const commentLen = buf.readUInt16LE(i + 20);
    // A real EOCD's central directory ends exactly where it starts, and
    // the record itself is the last thing in the file.
    if (cdOffset + cdSize === i && i + 22 + commentLen === buf.length) {
      return { cdSize, cdOffset, count: buf.readUInt16LE(i + 10) };
    }
  }
  throw new Error("could not open the zip (no end-of-central-directory record — not a zip file?)");
}

/** Central-directory entries: [{ name, method, crc, compSize, size, localOffset, isDir }]. */
function readCentralDirectory(buf, eocd) {
  if (eocd.count === 0xffff || eocd.cdOffset === 0xffffffff || eocd.cdSize === 0xffffffff) {
    throw new Error("could not open the zip (ZIP64 archives are not supported)");
  }
  const entries = [];
  let p = eocd.cdOffset;
  const decode = new TextDecoder("utf-8", { fatal: false });
  for (let i = 0; i < eocd.count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CD_SIG) {
      throw new Error(`could not open the zip (central directory entry ${i} is damaged)`);
    }
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = decode.decode(buf.subarray(p + 46, p + 46 + nameLen));
    entries.push({ name, method, crc, compSize, size, localOffset, isDir: name.endsWith("/") });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** Raw (decompressed) bytes of one central-directory entry. Throws on failure. */
function readEntry(buf, entry) {
  const p = entry.localOffset;
  if (p + 30 > buf.length || buf.readUInt32LE(p) !== LFH_SIG) {
    throw new Error(`could not read entry "${entry.name}" inside the zip (local file header not found)`);
  }
  const nameLen = buf.readUInt16LE(p + 26);
  const extraLen = buf.readUInt16LE(p + 28);
  const dataStart = p + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compSize;
  if (dataEnd > buf.length) {
    throw new Error(`could not read entry "${entry.name}" inside the zip (entry runs past the end of the file)`);
  }
  const comp = buf.subarray(dataStart, dataEnd);
  let raw;
  if (entry.method === 0) {
    raw = Buffer.from(comp);
  } else if (entry.method === 8) {
    try {
      raw = inflateRawSync(comp);
    } catch (err) {
      throw new Error(
        `could not read entry "${entry.name}" inside the zip (inflate failed: ${err instanceof Error ? err.message : String(err)})`,
      );
    }
  } else {
    throw new Error(`could not read entry "${entry.name}" inside the zip (unsupported compression method ${entry.method})`);
  }
  if (raw.length !== entry.size || crc32(raw) !== entry.crc) {
    throw new Error(`could not read entry "${entry.name}" inside the zip (size or CRC mismatch — file damaged?)`);
  }
  return raw;
}

/** Read the CSV text out of a GISCloud .zip buffer. Throws on failure. */
export async function readCsvTextFromZip(buffer) {
  const buf = toBuf(buffer);
  let entries;
  try {
    entries = readCentralDirectory(buf, findEocd(buf)).filter((f) => !f.isDir);
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : String(err));
  }
  if (entries.length === 0) return null;
  const csvEntry = entries.find((f) => /\.csv$/i.test(f.name));
  // No .csv name at all: take the first file — better than reporting
  // zero rows for a zip that plainly holds data.
  const entry = csvEntry ?? entries[0];
  const bytes = readEntry(buf, entry);
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

/** Row count of the CSV inside a zip buffer (header row excluded). Null when the zip holds no CSV. */
export async function countRowsInZip(buffer) {
  const text = await readCsvTextFromZip(buffer);
  if (text == null) return null;
  return Math.max(0, text.split(/\r?\n/).filter((l) => l.trim() !== "").length - 1);
}
