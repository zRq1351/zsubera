#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Lightweight CI check for the Chromium thin-fork patch set:
//   - chromium-patches/*.patch exist and are non-empty
//   - patches are LF-only (CRLF breaks `git apply` on Windows)
//   - every patch contains `diff --git`
//   - chromium-patches/README.md mentions every patch file
//
// Usage: node scripts/check-chromium-patches.mjs
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const DIR = path.join(REPO, 'chromium-patches');
const errors = [];

if (!fs.existsSync(DIR)) {
  console.error('chromium-patches directory missing');
  process.exit(1);
}
const patches = fs.readdirSync(DIR).filter((f) => f.endsWith('.patch')).sort();
if (patches.length < 2) {
  errors.push(`expected at least 2 patch files, found ${patches.length}`);
}
const readmePath = path.join(DIR, 'README.md');
const readme = fs.existsSync(readmePath) ? fs.readFileSync(readmePath, 'utf8') : '';
if (!readme) {
  errors.push('chromium-patches/README.md missing');
}

let totalBytes = 0;
for (const name of patches) {
  const file = path.join(DIR, name);
  const buf = fs.readFileSync(file);
  totalBytes += buf.length;
  if (buf.length === 0) {
    errors.push(`${name}: empty patch`);
    continue;
  }
  if (buf.includes(0x0d)) {
    errors.push(`${name}: contains CR bytes (must be LF-only)`);
  }
  const text = buf.toString('utf8');
  if (!text.includes('diff --git ')) {
    errors.push(`${name}: no "diff --git" header found`);
  }
  if (!readme.includes(name)) {
    errors.push(`${name}: not mentioned in chromium-patches/README.md`);
  }
}

if (errors.length) {
  for (const e of errors) console.error('FAIL ' + e);
  console.error('CHROMIUM PATCHES CHECK: FAIL');
  process.exit(1);
}
console.log(`OK ${patches.length} patches (${(totalBytes / 1024).toFixed(1)} KB, LF-only): ${patches.join(', ')}`);
console.log('CHROMIUM PATCHES CHECK: PASS');
