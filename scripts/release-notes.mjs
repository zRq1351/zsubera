#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Concise release notes helper (0.26.0): extracts only the feature headings
// (### ...) of a version's CHANGELOG section instead of the full detailed
// changelog, so GitHub Release notes and update.json notes stay a short list
// of what the release adds.
//
// CLI: node scripts/release-notes.mjs --version 0.25.0 [--out release/RELEASE_NOTES.md]
//      node scripts/release-notes.mjs --version 0.25.0 --plain
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function featureHeadingsForVersion(changelog, version) {
  const lines = String(changelog || '').replace(/\r\n/g, '\n').split('\n');
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const startRe = new RegExp('^##\\s+' + escaped + '(\\s|$)');
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (startRe.test(lines[i])) {
      start = i;
      break;
    }
  }
  // Pre-release preview: allow matching an Unreleased section that names the
  // target version, e.g. "## 未发布（Unreleased，目标 0.26.0）".
  if (start < 0) {
    const unreleasedRe = new RegExp('^##\\s+未发布.*目标\\s*' + escaped);
    for (let i = 0; i < lines.length; i++) {
      if (unreleasedRe.test(lines[i])) {
        start = i;
        break;
      }
    }
  }
  if (start < 0) return [];
  const headings = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) break;
    const m = lines[i].match(/^###\s+(.+?)\s*$/);
    if (!m) continue;
    let title = m[1]
        .replace(/（[^）]*待随下个里程碑发布[^）]*）/g, '')
        .replace(/（待随下个里程碑发布）/g, '')
        .trim();
    if (title) headings.push(title);
  }
  return headings;
}

export function buildConciseMarkdown(changelog, version) {
  const features = featureHeadingsForVersion(changelog, version);
  const title = `# Zsubera ${version}`;
  if (features.length === 0) {
    return `${title}\n\n- Windows x64 更新。\n`;
  }
  return `${title}\n\n## 更新内容\n\n${features.map((f) => '- ' + f).join('\n')}\n`;
}

export function buildConciseNotes(changelog, version) {
  const features = featureHeadingsForVersion(changelog, version);
  if (features.length === 0) return '';
  return `Zsubera ${version} 更新内容：\n` +
      features.map((f) => '- ' + f).join('\n');
}

function argValue(argv, name) {
  const i = argv.indexOf('--' + name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : '';
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const version = argValue(process.argv, 'version') ||
      fs.readFileSync(path.join(REPO, 'VERSION'), 'utf8').trim();
  const changelog = fs.readFileSync(path.join(REPO, 'CHANGELOG.md'), 'utf8');
  const out = argValue(process.argv, 'out');
  if (process.argv.includes('--plain')) {
    const notes = buildConciseNotes(changelog, version);
    if (!notes) {
      console.error(`[release-notes] no feature headings found for ${version}`);
      process.exit(1);
    }
    process.stdout.write(notes + '\n');
  } else {
    const markdown = buildConciseMarkdown(changelog, version);
    if (out) {
      fs.mkdirSync(path.dirname(path.resolve(REPO, out)), {recursive: true});
      fs.writeFileSync(path.resolve(REPO, out), markdown, 'utf8');
      console.log(`[release-notes] wrote ${out} (${featureHeadingsForVersion(changelog, version).length} features)`);
    } else {
      process.stdout.write(markdown);
    }
  }
}
