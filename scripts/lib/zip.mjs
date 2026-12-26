// Copyright 2026 The Zsubera Authors
// Minimal ZIP (store/deflate, <4 GB) reader/writer used by the release
// tooling (package-setup.mjs, release-check.mjs). No external dependencies.
import zlib from 'node:zlib';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// Parses a classic (non-ZIP64) archive and returns entries with the offsets
// needed to read their compressed data.
export function readZip(buf, label = 'zip') {
  const min = Math.max(0, buf.length - 65557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw new Error(`${label}: EOCD signature not found`);
  }
  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (totalEntries === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw new Error(`${label}: ZIP64 archives are not supported`);
  }
  if (cdOffset + cdSize > buf.length) {
    throw new Error(`${label}: central directory out of range`);
  }
  const entries = [];
  let p = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) {
      throw new Error(`${label}: bad central directory header at ${p}`);
    }
    const entry = {
      verMadeBy: buf.readUInt16LE(p + 4),
      verNeeded: buf.readUInt16LE(p + 6),
      flags: buf.readUInt16LE(p + 8),
      method: buf.readUInt16LE(p + 10),
      modTime: buf.readUInt16LE(p + 12),
      modDate: buf.readUInt16LE(p + 14),
      crc: buf.readUInt32LE(p + 16),
      compSize: buf.readUInt32LE(p + 20),
      uncompSize: buf.readUInt32LE(p + 24),
      nameLen: buf.readUInt16LE(p + 28),
      extraLen: buf.readUInt16LE(p + 30),
      commentLen: buf.readUInt16LE(p + 32),
      intAttr: buf.readUInt16LE(p + 36),
      extAttr: buf.readUInt32LE(p + 38),
      localOffset: buf.readUInt32LE(p + 42),
    };
    // Windows PowerShell 5's Compress-Archive writes backslash separators in
    // the central directory; normalize to forward slashes so lookups and the
    // normalized zip rebuilt by package-setup.mjs are consistent.
    entry.name = buf.subarray(p + 46, p + 46 + entry.nameLen)
                     .toString('utf8')
                     .replace(/\\/g, '/');
    if (entry.localOffset + 30 > buf.length ||
        buf.readUInt32LE(entry.localOffset) !== 0x04034b50) {
      throw new Error(`${label}: bad local header for ${entry.name}`);
    }
    const localNameLen = buf.readUInt16LE(entry.localOffset + 26);
    const localExtraLen = buf.readUInt16LE(entry.localOffset + 28);
    entry.dataStart = entry.localOffset + 30 + localNameLen + localExtraLen;
    if (entry.dataStart + entry.compSize > buf.length) {
      throw new Error(`${label}: data out of range for ${entry.name}`);
    }
    entries.push(entry);
    p += 46 + entry.nameLen + entry.extraLen + entry.commentLen;
  }
  if (p > cdOffset + cdSize + 1) {
    throw new Error(`${label}: central directory overrun`);
  }
  return entries;
}

// Returns the uncompressed bytes of an entry (method 0 = store, 8 = deflate).
export function entryData(buf, entry) {
  const comp = buf.subarray(entry.dataStart, entry.dataStart + entry.compSize);
  if (entry.method === 0) return Buffer.from(comp);
  if (entry.method === 8) return zlib.inflateRawSync(comp);
  throw new Error(`unsupported compression method ${entry.method} for ${entry.name}`);
}

export function isDirEntry(entry) {
  return entry.name.endsWith('/');
}

export function hasDocsPath(name) {
  return name.split('/').includes('docs');
}

// Builds a normalized classic ZIP from raw (already compressed) entries.
// items: {name, method, crc, comp, uncompSize, modTime, modDate, verMadeBy?, extAttr?}
export function buildZip(items) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const item of items) {
    const nameBuf = Buffer.from(item.name, 'utf8');
    const flags = /[^\x00-\x7f]/.test(item.name) ? 0x800 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(item.method, 8);
    local.writeUInt16LE(item.modTime, 10);
    local.writeUInt16LE(item.modDate, 12);
    local.writeUInt32LE(item.crc >>> 0, 14);
    local.writeUInt32LE(item.comp.length, 18);
    local.writeUInt32LE(item.uncompSize >>> 0, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, item.comp);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(item.verMadeBy === undefined ? 0x031e : item.verMadeBy, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(item.method, 10);
    central.writeUInt16LE(item.modTime, 12);
    central.writeUInt16LE(item.modDate, 14);
    central.writeUInt32LE(item.crc >>> 0, 16);
    central.writeUInt32LE(item.comp.length, 20);
    central.writeUInt32LE(item.uncompSize >>> 0, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(item.extAttr === undefined ? 0 : item.extAttr >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + item.comp.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(items.length, 8);
  eocd.writeUInt16LE(items.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cd, eocd]);
}
