#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Generates the update feed JSON consumed by the in-app updater
// (chrome/browser/agent/agent_updater.cc -> AgentUpdater::Check).
//
// Feed format:
//   { "version": "x.y.z",
//     "url": "https://.../Zsubera-<version>-win64-Setup.exe",
//     "sha256": "<64 lowercase hex>",
//     "size": <int bytes>,
//     "notes": "<release notes text>",
//     "published_at": "<ISO-8601>" }
//
// Usage:
//   node scripts/make-update-feed.mjs --base-url https://downloads.example.com/zsubera/0.5.5
//   node scripts/make-update-feed.mjs --base-url http://127.0.0.1:8000 --out release/update.json
// Options:
//   --base-url <url>   HTTPS directory URL where the Setup.exe is hosted
//                      (http://127.0.0.1 / http://localhost allowed for local tests)
//   --version <x.y.z>  defaults to VERSION
//   --setup <path>     defaults to release/Zsubera-<version>-win64-Setup.exe
//   --notes <text>     release notes shown in the update prompt
//   --out <path>       defaults to release/update.json
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {featureHeadingsForVersion} from './release-notes.mjs';

const REPO = path.resolve(import.meta.dirname, '..');

function fail(message) {
  console.error('[make-update-feed] ERROR:', message);
  process.exit(1);
}

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : '';
}

const baseUrl = argValue('--base-url');
if (!baseUrl) {
  fail('missing --base-url <https directory URL>');
}
let parsedBase;
try {
  parsedBase = new URL(baseUrl);
} catch (e) {
  fail('invalid --base-url: ' + baseUrl);
}
const localHttp = parsedBase.protocol === 'http:' &&
    (parsedBase.hostname === '127.0.0.1' || parsedBase.hostname === 'localhost');
if (parsedBase.protocol !== 'https:' && !localHttp) {
  fail('--base-url must be https:// (http:// is only allowed for localhost/127.0.0.1 tests)');
}

const version = (argValue('--version') || fs.readFileSync(path.join(REPO, 'VERSION'), 'utf8')).trim();
if (!/^\d+\.\d+\.\d+(\.\d+)?$/.test(version)) {
  fail('invalid version: ' + version);
}
const setupPath = path.resolve(REPO,
    argValue('--setup') || path.join('release', `Zsubera-${version}-win64-Setup.exe`));
if (!fs.existsSync(setupPath) || !fs.statSync(setupPath).isFile()) {
  fail('Setup.exe not found: ' + setupPath + ' (run scripts/package-setup.mjs first)');
}
const stat = fs.statSync(setupPath);
const sha256 = crypto.createHash('sha256').update(fs.readFileSync(setupPath)).digest('hex');
const url = new URL(path.basename(setupPath),
    (baseUrl.endsWith('/') ? baseUrl : baseUrl + '/')).toString();
const notes = argValue('--notes') ||
    (() => {
      try {
        const changelog = fs.readFileSync(path.join(REPO, 'CHANGELOG.md'), 'utf8');
        const features = featureHeadingsForVersion(changelog, version);
        if (features.length > 0) {
          return `Zsubera ${version} 更新内容：\n` +
              features.map((f) => '- ' + f).join('\n');
        }
      } catch (e) {}
      return `Zsubera ${version} Windows x64 安装包（应用内下载并校验 SHA-256 大小后静默安装）`;
    })();
const outPath = path.resolve(REPO, argValue('--out') || path.join('release', 'update.json'));
const feed = {
  version,
  url,
  sha256,
  size: stat.size,
  notes,
  published_at: new Date().toISOString(),
};

// Ed25519 feed signature (0.29): signs
//   "zsubera-update-v1\n<version>\n<sha256>\n<size>\n<url>"
// with the release signing key. The matching public key is embedded in
// chrome/browser/agent/agent_updater.cc (kUpdateSigningPublicKeyB64).
// Key lookup order: --signing-key <pem> -> ZSUBERA_UPDATE_SIGNING_KEY ->
// ~/.zsubera/update-signing-key.pem. Pass --no-sign to force an unsigned feed.
function loadSigningKey() {
  if (process.argv.includes('--no-sign')) {
    return null;
  }
  const explicit = argValue('--signing-key');
  const envKey = process.env.ZSUBERA_UPDATE_SIGNING_KEY || '';
  const candidates = [];
  if (explicit) candidates.push(explicit);
  if (envKey) candidates.push(envKey);
  candidates.push(path.join(os.homedir(), '.zsubera', 'update-signing-key.pem'));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return {path: candidate, key: crypto.createPrivateKey(fs.readFileSync(candidate, 'utf8'))};
    }
  }
  if (explicit || envKey) {
    fail('signing key not found: ' + (explicit || envKey));
  }
  return null;
}
const signing = loadSigningKey();
if (signing) {
  const message = Buffer.from(`zsubera-update-v1\n${version}\n${sha256}\n${stat.size}\n${url}`, 'utf8');
  const signature = crypto.sign(null, message, signing.key);
  feed.sig_alg = 'ed25519';
  feed.signature = signature.toString('base64');
} else {
  console.warn('[make-update-feed] WARN: no Ed25519 signing key found (pass --signing-key or place ~/.zsubera/update-signing-key.pem); writing an UNSIGNED feed');
}
fs.mkdirSync(path.dirname(outPath), {recursive: true});
fs.writeFileSync(outPath, JSON.stringify(feed, null, 2) + '\n', 'utf8');
console.log(`[make-update-feed] version ${version}`);
console.log(`[make-update-feed] url     ${url}`);
console.log(`[make-update-feed] sha256  ${sha256}`);
console.log(`[make-update-feed] size    ${stat.size}`);
console.log(`[make-update-feed] feed    ${outPath}`);
console.log(`[make-update-feed] signed  ${feed.signature ? 'yes (ed25519, key ' + signing.path + ')' : 'no'}`);
