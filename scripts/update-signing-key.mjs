#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Ed25519 update-feed signing key helper (0.29).
//
// Usage:
//   node scripts/update-signing-key.mjs [--out <pem path>] [--force]
//   node scripts/update-signing-key.mjs --show-public [--out <pem path>]
//
// The private key is written outside the repository (default
// ~/.zsubera/update-signing-key.pem) and is used by make-update-feed.mjs to
// sign update.json. The raw 32-byte public key (base64) must match
// kUpdateSigningPublicKeyB64 in
// chromium/src/chrome/browser/agent/agent_updater.cc. Never commit the
// private key.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : '';
}

const outPath = path.resolve(argValue('--out') ||
    path.join(os.homedir(), '.zsubera', 'update-signing-key.pem'));
const force = process.argv.includes('--force');
const showOnly = process.argv.includes('--show-public');

function rawPublicKeyBase64(privateKey) {
  const spki = crypto.createPublicKey(privateKey).export({type: 'spki', format: 'der'});
  return Buffer.from(spki).subarray(-32).toString('base64');
}

if (showOnly) {
  if (!fs.existsSync(outPath)) {
    console.error('[update-signing-key] ERROR: key not found:', outPath);
    process.exit(1);
  }
  const privateKey = crypto.createPrivateKey(fs.readFileSync(outPath, 'utf8'));
  console.log('key file:        ', outPath);
  console.log('public key (raw):', rawPublicKeyBase64(privateKey));
  process.exit(0);
}

if (fs.existsSync(outPath) && !force) {
  const privateKey = crypto.createPrivateKey(fs.readFileSync(outPath, 'utf8'));
  console.log('[update-signing-key] key already exists:', outPath);
  console.log('[update-signing-key] public key (raw base64, embed in agent_updater.cc):',
              rawPublicKeyBase64(privateKey));
  console.log('[update-signing-key] pass --force to rotate the key (remember to update agent_updater.cc)');
  process.exit(0);
}

const {privateKey, publicKey} = crypto.generateKeyPairSync('ed25519');
fs.mkdirSync(path.dirname(outPath), {recursive: true});
fs.writeFileSync(outPath, privateKey.export({type: 'pkcs8', format: 'pem'}), {mode: 0o600});
const raw = rawPublicKeyBase64(privateKey);
console.log('[update-signing-key] private key written:', outPath);
console.log('[update-signing-key] public key (raw base64):', raw);
console.log('[update-signing-key] embed this in chromium/src/chrome/browser/agent/agent_updater.cc:');
console.log('  kUpdateSigningPublicKeyB64 = "' + raw + '";');
console.log('[update-signing-key] make-update-feed.mjs will sign feeds automatically when the key file exists');
