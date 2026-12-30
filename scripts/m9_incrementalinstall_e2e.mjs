#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Incremental installer (0.30.1) E2E: builds a small synthetic payload zip
// around installer/bin/zsubera-setup-stub.exe and verifies:
//   - first silent install extracts every file and creates .zsubera-acl-ok;
//   - no zsubera-setup-*.zip temp copy is created (payload is read directly
//     from the appended zip through a bounded stream);
//   - second silent install over the same directory skips a file whose size and
//     zip timestamp are unchanged (even if its bytes differ in the test payload)
//     and rewrites a changed file, without touching the ACL marker;
//   - registry Uninstall state is saved before and restored afterwards.
//
// Usage: node scripts/m9_incrementalinstall_e2e.mjs
import {spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {buildZip, crc32} from './lib/zip.mjs';

const REPO = path.resolve(import.meta.dirname, '..');
const STUB = path.join(REPO, 'installer', 'bin', 'zsubera-setup-stub.exe');
const log = (...args) => console.log('[m9-incrementalinstall-e2e]', ...args);

const dosDateTime = (d) => ({
  time: ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) |
      ((Math.floor(d.getSeconds() / 2)) & 0x1f),
  date: (((d.getFullYear() - 1980) & 0x7f) << 9) |
      (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f),
});

function makeEntry(name, data, when) {
  const {time, date} = dosDateTime(when);
  return {
    name: `Zsubera-0.30.1-win64/${name}`,
    method: 8,
    crc: crc32(data),
    comp: zlib.deflateRawSync(data, {level: 6}),
    uncompSize: data.length,
    modTime: time,
    modDate: date,
    verMadeBy: 0x031e,
    extAttr: 0,
  };
}

function buildSyntheticSetup(outPath, entries) {
  const zip = buildZip(entries);
  const stub = fs.readFileSync(STUB);
  const footer = Buffer.alloc(32);
  footer.write('ZSUBERASETUP0001', 0, 'ascii');
  footer.writeBigInt64LE(BigInt(stub.length), 16);
  footer.writeBigInt64LE(BigInt(zip.length), 24);
  fs.writeFileSync(outPath, Buffer.concat([stub, zip, footer]));
}

const listSetupTempZips = (tempDir) => {
  try {
    return fs.readdirSync(tempDir).filter((n) => /^zsubera-setup-.*\.zip$/i.test(n));
  } catch (e) {
    return [];
  }
};

async function main() {
  if (!fs.existsSync(STUB)) throw new Error('setup stub missing: ' + STUB);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-incinst-'));
  const target = path.join(work, 'install');
  const tempDir = path.join(work, 'temp');
  fs.mkdirSync(tempDir, {recursive: true});
  const regBackup = path.join(work, 'zsubera-uninstall-backup.reg');
  const regKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Zsubera';
  const regExport = spawnSync('reg.exe', ['export', regKey, regBackup, '/y'], {encoding: 'utf8'});
  const hadReg = regExport.status === 0;
  const checks = [];
  const check = (name, ok, extra = '') => {
    checks.push({name, ok: Boolean(ok)});
    log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
  };
  try {
    const t0 = new Date(2026, 0, 1, 12, 0, 0);
    const t1 = new Date(2026, 0, 1, 12, 5, 0);
    const unchangedName = 'unchanged.txt';
    const changedName = 'app.bin';
    const unchangedV1 = Buffer.from('0123456789abcdef'.repeat(64)); // 1024 B
    const unchangedZipV2 = Buffer.from('FEDCBA9876543210'.repeat(64)); // same size
    const appV1 = Buffer.from('APP VERSION ONE '.repeat(256)); // 4096 B
    const appV2 = Buffer.from('APP VERSION TWO UPDATED '.repeat(170)); // different size/content
    const versionV1 = Buffer.from('0.30.1\n');

    const env = {...process.env, TEMP: tempDir, TMP: tempDir};
    const runSetup = (setupPath) => spawnSync(setupPath, ['/S', `/DIR=${target}`, '/SKIPSHORTCUTS'], {
      env, timeout: 90000, windowsHide: true,
    });

    // ---- First install ----
    const setup1 = path.join(work, 'synthetic-setup-1.exe');
    buildSyntheticSetup(setup1, [
      makeEntry('VERSION', versionV1, t0),
      makeEntry(unchangedName, unchangedV1, t0),
      makeEntry('sub/' + changedName, appV1, t0),
    ]);
    const r1 = runSetup(setup1);
    const installedUnchanged = path.join(target, unchangedName);
    const installedChanged = path.join(target, 'sub', changedName);
    const marker = path.join(target, '.zsubera-acl-ok');
    const unknownBefore = fs.existsSync(installedUnchanged) ? fs.readFileSync(installedUnchanged) : Buffer.alloc(0);
    const markerOk = fs.existsSync(marker);
    const markerTime = markerOk ? fs.statSync(marker).mtimeMs : 0;
    check('first silent install extracts all files (VERSION, unchanged.txt, sub/app.bin) and creates .zsubera-acl-ok',
          r1.status === 0 &&
          fs.existsSync(path.join(target, 'VERSION')) &&
          fs.readFileSync(path.join(target, 'VERSION'), 'utf8').trim() === '0.30.1' &&
          unknownBefore.equals(unchangedV1) &&
          fs.readFileSync(installedChanged).equals(appV1) && markerOk,
          JSON.stringify({exit: r1.status, markerOk}));
    const leftoverZips1 = listSetupTempZips(tempDir);
    check('install reads the payload directly from Setup.exe: no zsubera-setup-*.zip temp copy is created',
          leftoverZips1.length === 0, JSON.stringify({leftover: leftoverZips1}));

    // ---- Second install (update) ----
    await new Promise((r) => setTimeout(r, 1100));
    const setup2 = path.join(work, 'synthetic-setup-2.exe');
    buildSyntheticSetup(setup2, [
      makeEntry('VERSION', versionV1, t0),
      // Same size + same timestamp as v1 but different bytes: must be SKIPPED.
      makeEntry(unchangedName, unchangedZipV2, t0),
      // Changed file with a newer timestamp: must be rewritten.
      makeEntry('sub/' + changedName, appV2, t1),
    ]);
    const unchangedMtimeBefore = fs.statSync(installedUnchanged).mtimeMs;
    const r2 = runSetup(setup2);
    const unchangedAfter = fs.readFileSync(installedUnchanged);
    const changedAfter = fs.readFileSync(installedChanged);
    const markerTimeAfter = fs.existsSync(marker) ? fs.statSync(marker).mtimeMs : 0;
    check('second silent install skips the unchanged file (same size + zip timestamp) while rewriting the changed file',
          r2.status === 0 &&
          unchangedAfter.equals(unchangedV1) &&
          fs.statSync(installedUnchanged).mtimeMs === unchangedMtimeBefore &&
          changedAfter.equals(appV2),
          JSON.stringify({exit: r2.status, unchangedSkipped: unchangedAfter.equals(unchangedV1),
                          changedUpdated: changedAfter.equals(appV2)}));
    check('existing .zsubera-acl-ok marker is kept and its timestamp is untouched (recursive icacls skipped on updates)',
          fs.existsSync(marker) && markerTimeAfter === markerTime,
          JSON.stringify({markerTime, markerTimeAfter}));
    const leftoverZips2 = listSetupTempZips(tempDir);
    check('update also leaves no temp payload zip in TEMP',
          leftoverZips2.length === 0, JSON.stringify({leftover: leftoverZips2}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    process.exitCode = 0;
  } finally {
    try {
      if (hadReg && fs.existsSync(regBackup)) {
        spawnSync('reg.exe', ['import', regBackup], {windowsHide: true});
      } else {
        spawnSync('reg.exe', ['delete', regKey, '/f'], {windowsHide: true});
      }
    } catch (e) {}
    for (let i = 0; i < 4; i++) {
      try { fs.rmSync(work, {recursive: true, force: true, maxRetries: 2}); break; } catch (e) { await new Promise((r) => setTimeout(r, 300)); }
    }
  }
  process.exit(process.exitCode || 0);
}

main().catch((e) => {
  console.error('[m9-incrementalinstall-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
