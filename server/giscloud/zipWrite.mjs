/**
 * A minimal ZIP writer using Node built-ins only (no jszip).
 *
 * v15: the runner used to build its mock zips with jszip, but jszip was
 * added to package.json in v4 and Immanuel's node_modules never got it
 * (he last ran `npm install` before that) — so every live run logged
 * "could not read the CSV inside … row count unknown" even though the
 * zips were fine. The runner must not depend on jszip at all, so mock
 * zips are written here with plain Buffers + a table CRC32, and read
 * back in zipRows.mjs the same way.
 *
 * Supports stored (method 0) and deflated (method 8, zlib deflateRaw)
 * entries, plus the data-descriptor layout (flag bit 3, sizes zero in
 * the local header, descriptor after the data) that server-side
 * exporters use — GISCloud's own zips are deflated; the descriptor
 * layout is covered by the tests so the reader stays honest about it.
 */
import { deflateRawSync } from "node:zlib";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC32 of a Buffer/Uint8Array, as an unsigned 32-bit number. */
export function crc32(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const time =
    ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((Math.floor(date.getSeconds() / 2)) & 0x1f);
  const day =
    (((date.getFullYear() - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0xf) << 5) | (date.getDate() & 0x1f);
  return { time, date: day };
}

/**
 * Build a .zip Buffer.
 * entries: [{ name, data }] — data is a string, Buffer or Uint8Array.
 * opts: { compress?: boolean (deflate, default false = stored),
 *         streamFiles?: boolean (data descriptors, default false) }
 */
export function createZip(entries, opts = {}) {
  const compress = opts.compress === true;
  const streamFiles = opts.streamFiles === true;
  const { time, date } = dosDateTime();
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    const raw = Buffer.isBuffer(entry.data)
      ? entry.data
      : typeof entry.data === "string"
        ? Buffer.from(entry.data, "utf-8")
        : Buffer.from(entry.data);
    const name = Buffer.from(entry.name, "utf-8");
    const crc = crc32(raw);
    const method = compress ? 8 : 0;
    const comp = compress ? deflateRawSync(raw) : raw;
    const flags = streamFiles ? 0x08 : 0;
    const localOffset = offset;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(streamFiles ? 0 : crc, 14);
    local.writeUInt32LE(streamFiles ? 0 : comp.length, 18);
    local.writeUInt32LE(streamFiles ? 0 : raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28); // extra length
    chunks.push(local, name, comp);
    offset += local.length + name.length + comp.length;

    if (streamFiles) {
      const desc = Buffer.alloc(16);
      desc.writeUInt32LE(0x08074b50, 0); // data descriptor signature
      desc.writeUInt32LE(crc, 4);
      desc.writeUInt32LE(comp.length, 8);
      desc.writeUInt32LE(raw.length, 12);
      chunks.push(desc);
      offset += desc.length;
    }

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); // central directory header
    cd.writeUInt16LE(20, 4); // version made by
    cd.writeUInt16LE(20, 6); // version needed
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt16LE(0, 30); // extra
    cd.writeUInt16LE(0, 32); // comment
    cd.writeUInt16LE(0, 34); // disk
    cd.writeUInt16LE(0, 36); // internal attrs
    cd.writeUInt32LE(0, 38); // external attrs
    cd.writeUInt32LE(localOffset, 42);
    central.push(cd, name);
  }

  const cdOffset = offset;
  const cdSize = central.reduce((n, c) => n + c.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central directory
  eocd.writeUInt16LE(0, 4); // disk
  eocd.writeUInt16LE(0, 6); // cd disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...chunks, ...central, eocd]);
}
