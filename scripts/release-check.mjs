#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Repository / release checklist for Zsubera.
//
// Repository checks (always): VERSION/CHANGELOG, required files, .gitignore
// guards, chromium patch set invariants (counts, LF-only, no docs), E2E
// inventory vs README claims, `node --check` on all scripts, CI workflow sanity,
// installer helper payloads.
//
// Package checks (with --package): release zip CRCs + required entries,
// docs-free tree, VERSION/policy.toml contents, optional comparison against
// local build outputs (out/Agent, agentd/target/release) when present, and
// the Setup.exe stub+zip+footer container.
//
// Usage:
//   node scripts/release-check.mjs [--package] [--release-dir <dir>] [--json]
// Exit code 0 only when every check passes.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

import {crc32, entryData, hasDocsPath, readZip} from './lib/zip.mjs';

const REPO = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const JSON_OUT = args.includes('--json');
const PACKAGE = args.includes('--package');
const rdIdx = args.indexOf('--release-dir');
const RELEASE_DIR = rdIdx >= 0 && args[rdIdx + 1] ?
    (path.isAbsolute(args[rdIdx + 1]) ? args[rdIdx + 1] :
     path.join(REPO, args[rdIdx + 1])) :
    path.join(REPO, 'release');

const checks = [];
function check(name, fn) {
  try {
    const detail = fn();
    checks.push({name, ok: true, detail: detail == null ? '' : String(detail)});
  } catch (e) {
    checks.push({name, ok: false, detail: (e && e.message) || String(e)});
  }
}

const readText = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(REPO, rel));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const VERSION = (() => {
  try {
    return readText('VERSION').trim();
  } catch (e) {
    return '';
  }
})();

// ---- Repository checks -----------------------------------------------------

check('VERSION format', () => {
  if (!/^\d+\.\d+\.\d+$/.test(VERSION)) {
    throw new Error(`VERSION must be x.y.z, got "${VERSION}"`);
  }
  return VERSION;
});

check('CHANGELOG has a section for VERSION', () => {
  const re = new RegExp(`^##\\s+${escapeRe(VERSION)}(?:\\s|$)`, 'm');
  if (!re.test(readText('CHANGELOG.md'))) {
    throw new Error(`CHANGELOG.md has no "## ${VERSION} ..." heading`);
  }
  return `## ${VERSION}`;
});

check('required tracked files present', () => {
  const required = [
    'policy.toml', 'VERSION', 'CHANGELOG.md', 'README.md', 'RELEASING.md',
    'agentd/Cargo.toml', 'agentd/Cargo.lock',
    'agentd/crates/agent-core/src/action.rs',
    'agentd/crates/agent-policy/src/lib.rs',
    'agentd/crates/agentd/src/lib.rs',
    'installer/ZsuberaSetup.cs', 'installer/ZsuberaLauncher.cs',
    'installer/ZsuberaUninstall.cs',
    'installer/bin/zsubera-setup-stub.exe', 'installer/bin/Zsubera.exe',
    'installer/bin/uninstall.exe',
    'chromium-patches/README.md',
    'chromium-patches/0001-toolchain-env.patch',
    'chromium-patches/0002-zsubera-product.patch',
    'chromium-patches/0003-zsubera-0.5.1.patch',
    '.gitattributes', '.gitignore', '.github/workflows/build.yml',
    'scripts/package-release.mjs', 'scripts/package-setup.mjs',
    'scripts/eval-summary.mjs', 'scripts/lib/zip.mjs', 'scripts/release-check.mjs',
  ];
  const missing = required.filter((p) => !exists(p));
  if (missing.length) {
    throw new Error('missing: ' + missing.join(', '));
  }
  return `${required.length} files`;
});

check('local-only / heavy directories stay untracked and ignored', () => {
  const git = (a) => spawnSync('git', ['-C', REPO, ...a], {encoding: 'utf8'});
  const probe = git(['rev-parse', '--is-inside-work-tree']);
  if (probe.status !== 0) {
    throw new Error('not a git work tree (git is required for this check)');
  }
  for (const [dir, sample] of [
    ['release', 'release/any.zip'],
    ['docs', 'docs/any.md'],
    ['chromium', 'chromium/any/file'],
  ]) {
    if (git(['check-ignore', '-q', '--', sample]).status !== 0) {
      throw new Error(`${sample} is not ignored by .gitignore`);
    }
    const tracked = git(['ls-files', '--', dir]);
    if (tracked.status !== 0) {
      throw new Error(`git ls-files failed for ${dir}`);
    }
    if (tracked.stdout.trim()) {
      throw new Error(`${dir}/ has tracked files: ${tracked.stdout.trim().split('\n')[0]}`);
    }
  }
  return 'release/ docs/ chromium/ ignored & untracked';
});

check('.gitattributes pins patch files to LF', () => {
  if (!readText('.gitattributes').includes('chromium-patches/*.patch -text')) {
    throw new Error('.gitattributes must contain "chromium-patches/*.patch -text"');
  }
  return '-text';
});

check('chromium patch set invariants', () => {
  const p1 = fs.readFileSync(path.join(REPO, 'chromium-patches/0001-toolchain-env.patch'));
  const p2 = fs.readFileSync(path.join(REPO, 'chromium-patches/0002-zsubera-product.patch'));
  const p3 = fs.readFileSync(path.join(REPO, 'chromium-patches/0003-zsubera-0.5.1.patch'));
  for (const [label, buf] of [['0001', p1], ['0002', p2], ['0003', p3]]) {
    if (buf.includes(0x0d)) {
      throw new Error(`${label}: contains CR bytes (patches must stay LF)`);
    }
    const text = buf.toString('utf8');
    if (/^diff --git a\/docs\/|^\+\+\+ b\/docs\//m.test(text)) {
      throw new Error(`${label}: contains docs/ paths (docs must not be tracked)`);
    }
  }
  const t1 = p1.toString('utf8');
  const t2 = p2.toString('utf8');
  const t3 = p3.toString('utf8');
  const n1 = (t1.match(/^diff --git /gm) || []).length;
  const n2 = (t2.match(/^diff --git /gm) || []).length;
  const n3 = (t3.match(/^diff --git /gm) || []).length;
  if (n1 !== 1) {
    throw new Error(`0001-toolchain-env.patch: expected 1 file, found ${n1}`);
  }
  if (n2 !== 87) {
    throw new Error(`0002-zsubera-product.patch: expected 87 files, found ${n2}`);
  }
  if (n3 !== 17) {
    throw new Error(`0003-zsubera-0.5.1.patch: expected 17 files, found ${n3}`);
  }
  if (!t1.includes('ui/gfx/color_space_win.cc')) {
    throw new Error('0001: missing ui/gfx/color_space_win.cc');
  }
  if (!t2.includes('chrome/browser/agent/agent_service.cc')) {
    throw new Error('0002: missing chrome/browser/agent/agent_service.cc');
  }
  for (const p of ['chrome/browser/agent/agent_settings.cc',
                   'chrome/browser/agent/agent_updater.cc',
                   'chrome/browser/resources/agent/app.ts']) {
    if (!t3.includes(p)) {
      throw new Error(`0003: missing ${p}`);
    }
  }
  return '1 + 87 + 17 files, LF, no docs';
});

check('E2E inventory matches README claims', () => {
  const dir = path.join(REPO, 'scripts');
  const files = fs.readdirSync(dir).filter((f) => /^m.*_e2e\.mjs$/.test(f)).sort();
  let total = 0;
  for (const f of files) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    total += (src.match(/\bcheck\s*\(/g) || []).length;
  }
  const readme = readText('README.md');
  const claims = [...readme.matchAll(/(\d+)\s*个\s*E2E\s*套件\s*\/\s*(\d+)\s*处断言/g)];
  if (!claims.length) {
    throw new Error('README.md has no "<N> 个 E2E 套件 / <M> 处断言" claim');
  }
  for (const m of claims) {
    if (Number(m[1]) !== files.length || Number(m[2]) !== total) {
      throw new Error(`README claims ${m[1]} suites / ${m[2]} checks, actual ` +
                      `${files.length} / ${total}`);
    }
  }
  return `${files.length} suites / ${total} checks`;
});

check('all scripts pass node --check', () => {
  const scriptsDir = path.join(REPO, 'scripts');
  const files = [];
  for (const dir of [scriptsDir, path.join(scriptsDir, 'lib')]) {
    for (const f of fs.readdirSync(dir)) {
      if (f.endsWith('.mjs')) {
        files.push(path.join(dir, f));
      }
    }
  }
  for (const f of files) {
    const r = spawnSync(process.execPath, ['--check', f], {encoding: 'utf8'});
    if (r.status !== 0) {
      throw new Error(`${path.relative(REPO, f)}: ${(r.stderr || '').split('\n')[0]}`);
    }
  }
  return `${files.length} files`;
});

check('CI workflow targets the current pipeline', () => {
  const y = readText('.github/workflows/build.yml');
  for (const stale of ['npm run dist', 'npm run pack', 'zsubera/release', 'NSIS']) {
    if (y.includes(stale)) {
      throw new Error(`stale Electron-era marker in workflow: ${stale}`);
    }
  }
  for (const need of ['scripts/release-check.mjs', 'cargo test --locked',
                      'cargo fmt --check', 'working-directory: agentd']) {
    if (!y.includes(need)) {
      throw new Error(`workflow missing: ${need}`);
    }
  }
  return 'repo-checks + agentd jobs';
});

check('installer helper payloads are PE files', () => {
  const dir = path.join(REPO, 'installer', 'bin');
  const out = [];
  for (const f of ['zsubera-setup-stub.exe', 'Zsubera.exe', 'uninstall.exe']) {
    const b = fs.readFileSync(path.join(dir, f));
    if (b.length < 1024 || b[0] !== 0x4d || b[1] !== 0x5a) {
      throw new Error(`${f}: not a PE executable (MZ)`);
    }
    out.push(`${f}=${b.length}B`);
  }
  return out.join(', ');
});

// ---- Package checks (--package) --------------------------------------------

if (PACKAGE) {
  const NAME = `Zsubera-${VERSION}-win64`;
  const zipPath = path.join(RELEASE_DIR, `${NAME}.zip`);
  const setupPath = path.join(RELEASE_DIR, `${NAME}-Setup.exe`);
  let zipBuf = null;
  let entries = null;
  const byName = new Map();

  check('release zip entries: CRC + sizes (all entries)', () => {
    if (!fs.existsSync(zipPath)) {
      throw new Error(`missing ${zipPath}`);
    }
    zipBuf = fs.readFileSync(zipPath);
    entries = readZip(zipBuf, 'release zip');
    if (!entries.length) {
      throw new Error('zip has no entries');
    }
    for (const e of entries) {
      byName.set(e.name, e);
      if (hasDocsPath(e.name)) {
        throw new Error(`docs path in release zip: ${e.name}`);
      }
      if (e.name.endsWith('/')) {
        // Directory entries are empty; a deflated empty stream still has a
        // 2-byte compressed payload, so judge by the inflated size.
        if (e.uncompSize !== 0 || entryData(zipBuf, e).length !== 0) {
          throw new Error(`directory entry has data: ${e.name}`);
        }
        continue;
      }
      const data = entryData(zipBuf, e);
      if (data.length !== e.uncompSize) {
        throw new Error(`${e.name}: size ${data.length} != ${e.uncompSize}`);
      }
      if (crc32(data) !== e.crc) {
        throw new Error(`${e.name}: CRC mismatch`);
      }
    }
    return `${entries.length} entries, ${(zipBuf.length / 1048576).toFixed(1)} MB`;
  });

  check('release zip contains runtime, helpers and matching metadata', () => {
    if (!zipBuf) {
      throw new Error('zip not readable');
    }
    const prefix = `${NAME}/`;
    const required = [
      'chrome.exe', 'chrome.dll', 'chrome_renderer.dll', 'chrome_elf.dll',
      'chrome_wer.dll', 'resources.pak', 'icudtl.dat', 'agentd.exe',
      'policy.toml', 'README.txt', 'VERSION', 'Zsubera.cmd',
      'Zsubera.exe', 'uninstall.exe',
    ];
    for (const f of required) {
      if (!byName.has(prefix + f)) {
        throw new Error(`missing entry ${prefix}${f}`);
      }
    }
    const hasManifest = [...byName.keys()].some((n) =>
        n.startsWith(prefix) &&
        /^\d+\.\d+\.\d+\.\d+\.manifest$/.test(n.slice(prefix.length)));
    if (!hasManifest) {
      throw new Error('missing SxS manifest <version>.manifest');
    }
    const zipVersion = entryData(zipBuf, byName.get(prefix + 'VERSION'))
        .toString('utf8').trim();
    if (zipVersion !== VERSION) {
      throw new Error(`zip VERSION "${zipVersion}" != repo VERSION "${VERSION}"`);
    }
    const zipPolicy = entryData(zipBuf, byName.get(prefix + 'policy.toml'));
    if (sha256(zipPolicy) !== sha256(fs.readFileSync(path.join(REPO, 'policy.toml')))) {
      throw new Error('zip policy.toml differs from repo policy.toml');
    }
    return `${required.length} required entries + manifest, metadata match`;
  });

  check('release zip binaries match local build outputs (when present)', () => {
    if (!zipBuf) {
      throw new Error('zip not readable');
    }
    const prefix = `${NAME}/`;
    const pairs = [
      ['chrome.exe', 'chromium/src/out/Agent/chrome.exe'],
      ['chrome.dll', 'chromium/src/out/Agent/chrome.dll'],
      ['chrome_renderer.dll', 'chromium/src/out/Agent/chrome_renderer.dll'],
      ['resources.pak', 'chromium/src/out/Agent/resources.pak'],
      ['agentd.exe', 'agentd/target/release/agentd.exe'],
    ];
    let compared = 0;
    for (const [entry, local] of pairs) {
      const localPath = path.join(REPO, local);
      if (!fs.existsSync(localPath)) {
        continue;
      }
      const inZip = entryData(zipBuf, byName.get(prefix + entry));
      const onDisk = fs.readFileSync(localPath);
      if (sha256(inZip) !== sha256(onDisk)) {
        throw new Error(`${entry} differs from ${local}`);
      }
      compared++;
    }
    return compared ? `${compared} binaries match build outputs` :
                       'skipped (no local build outputs)';
  });

  check('Setup.exe = stub + release zip + ZSUBERASETUP footer', () => {
    if (!zipBuf) {
      throw new Error('zip not readable');
    }
    if (!fs.existsSync(setupPath)) {
      throw new Error(`missing ${setupPath}`);
    }
    const setup = fs.readFileSync(setupPath);
    if (setup.length < 64) {
      throw new Error('Setup.exe too small');
    }
    const footer = setup.subarray(setup.length - 32);
    if (footer.subarray(0, 16).toString('ascii') !== 'ZSUBERASETUP0001') {
      throw new Error('bad footer magic');
    }
    const offset = Number(footer.readBigInt64LE(16));
    const size = Number(footer.readBigInt64LE(24));
    if (!(offset > 0 && size > 0 && offset + size + 32 === setup.length)) {
      throw new Error(`bad footer range: offset=${offset} size=${size} file=${setup.length}`);
    }
    const stub = setup.subarray(0, offset);
    if (stub[0] !== 0x4d || stub[1] !== 0x5a) {
      throw new Error('installer stub is not a PE executable');
    }
    const payload = setup.subarray(offset, offset + size);
    if (sha256(payload) !== sha256(zipBuf)) {
      throw new Error('Setup payload differs from release zip');
    }
    return `stub=${offset}B payload=${size}B`;
  });
}

// ---- Report -----------------------------------------------------------------

const failed = checks.filter((c) => !c.ok);
const ok = failed.length === 0;
if (JSON_OUT) {
  console.log(JSON.stringify({ok, version: VERSION, package: PACKAGE,
                              release_dir: PACKAGE ? RELEASE_DIR : null,
                              checks}, null, 2));
} else {
  for (const c of checks) {
    console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.detail ? ' — ' + c.detail : ''}`);
  }
  console.log(`[release-check] ${ok ? 'RESULT: PASS' : 'RESULT: FAIL'} ` +
              `(${checks.length - failed.length}/${checks.length} checks, ` +
              `version ${VERSION}${PACKAGE ? ', package' : ''})`);
}
process.exit(ok ? 0 : 1);
