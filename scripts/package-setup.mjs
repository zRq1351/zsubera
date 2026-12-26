#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Turns the portable release zip into the standalone installer:
//   1. rebuilds the zip (normalized entry headers, adds the launcher
//      `Zsubera.exe` and `uninstall.exe` from installer/bin, replaces them
//      if the source already carries copies);
//   2. writes `Zsubera-<VERSION>-win64-Setup.exe` = setup stub + zip + footer
//      ("ZSUBERASETUP0001" + int64 payload offset + int64 payload size), the
//      format expected by installer/ZsuberaSetup.cs.
//
// Usage:
//   node scripts/package-setup.mjs [--zip <release zip>] [--out-dir <dir>]
//                                 [--bin-dir <dir>] [--version <x.y.z>]
// Defaults: --zip release/Zsubera-<VERSION>-win64.zip, --out-dir release,
//           --bin-dir installer/bin, --version from VERSION file.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import {buildZip, crc32, hasDocsPath, readZip} from './lib/zip.mjs';

const REPO = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const VERSION = opt('--version', fs.readFileSync(path.join(REPO, 'VERSION'), 'utf8').trim());
const NAME = `Zsubera-${VERSION}-win64`;
const resolveDir = (p) => (path.isAbsolute(p) ? p : path.join(REPO, p));
const srcZip = path.resolve(REPO, opt('--zip', path.join('release', `${NAME}.zip`)));
const outDir = resolveDir(opt('--out-dir', 'release'));
const binDir = resolveDir(opt('--bin-dir', 'installer/bin'));

const log = (...a) => console.log('[package-setup]', ...a);
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const dosDateTime = (d) => ({
  time: ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) |
      ((Math.floor(d.getSeconds() / 2)) & 0x1f),
  date: (((d.getFullYear() - 1980) & 0x7f) << 9) |
      (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f),
});

function main() {
  if (!fs.existsSync(srcZip)) {
    throw new Error(`source zip not found: ${srcZip} (run scripts/package-release.mjs first)`);
  }
  const stubPath = path.join(binDir, 'zsubera-setup-stub.exe');
  for (const f of [stubPath, path.join(binDir, 'Zsubera.exe'),
                   path.join(binDir, 'uninstall.exe')]) {
    if (!fs.existsSync(f)) {
      throw new Error(`installer helper missing: ${f}`);
    }
  }
  const src = fs.readFileSync(srcZip);
  const entries = readZip(src, 'source zip');
  if (!entries.length) {
    throw new Error('source zip is empty');
  }
  const prefix = `${NAME}/`;
  const replaced = new Set([`${prefix}Zsubera.exe`, `${prefix}uninstall.exe`]);
  const items = [];
  let replacedCount = 0;
  for (const e of entries) {
    if (hasDocsPath(e.name)) {
      throw new Error(`source zip must not contain docs paths: ${e.name}`);
    }
    if (e.method !== 0 && e.method !== 8) {
      throw new Error(`unsupported compression method ${e.method} for ${e.name}`);
    }
    if (replaced.has(e.name)) {
      replacedCount++;
      continue;
    }
    items.push({
      name: e.name,
      method: e.method,
      crc: e.crc,
      comp: src.subarray(e.dataStart, e.dataStart + e.compSize),
      uncompSize: e.uncompSize,
      modTime: e.modTime,
      modDate: e.modDate,
      verMadeBy: e.verMadeBy,
      extAttr: e.extAttr,
    });
  }
  const {time, date} = dosDateTime(new Date());
  for (const f of ['Zsubera.exe', 'uninstall.exe']) {
    const data = fs.readFileSync(path.join(binDir, f));
    items.push({
      name: `${prefix}${f}`,
      method: 8,
      crc: crc32(data),
      comp: zlib.deflateRawSync(data, {level: 6}),
      uncompSize: data.length,
      modTime: time,
      modDate: date,
      verMadeBy: 0x031e,
      extAttr: 0,
    });
  }
  const zip = buildZip(items);

  const stub = fs.readFileSync(stubPath);
  if (stub.length < 1024 || stub[0] !== 0x4d || stub[1] !== 0x5a) {
    throw new Error(`${stubPath}: not a PE executable`);
  }
  const footer = Buffer.alloc(32);
  footer.write('ZSUBERASETUP0001', 0, 'ascii');
  footer.writeBigInt64LE(BigInt(stub.length), 16);
  footer.writeBigInt64LE(BigInt(zip.length), 24);
  const setup = Buffer.concat([stub, zip, footer]);

  fs.mkdirSync(outDir, {recursive: true});
  const outZip = path.join(outDir, `${NAME}.zip`);
  const outSetup = path.join(outDir, `${NAME}-Setup.exe`);
  fs.writeFileSync(outZip, zip);
  fs.writeFileSync(outSetup, setup);

  log(`entries: ${items.length} (launcher/uninstaller ` +
      `${replacedCount ? 'replaced' : 'added'} from ${path.relative(REPO, binDir)})`);
  log(`zip:   ${outZip} (${(zip.length / 1048576).toFixed(1)} MB, sha256 ${sha256(zip)})`);
  log(`setup: ${outSetup} (${(setup.length / 1048576).toFixed(1)} MB, ` +
      `stub ${stub.length} B, sha256 ${sha256(setup)})`);
}

try {
  main();
} catch (e) {
  console.error('[package-setup] FAILED:', (e && e.message) || e);
  process.exit(1);
}
