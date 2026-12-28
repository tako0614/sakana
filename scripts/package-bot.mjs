#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  linkSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const archiveRoot = 'lexernel-bot';
const allowedExtensions = new Set(['.ts', '.tsx', '.js', '.mjs', '.py', '.sql', '.md', '.css', '.html', '.svg']);
const explicitFiles = [
  'tests/fixtures/mandate-replay.json', 'tests/fixtures/mandate-replay-split.json', 'LICENSE', '.gitignore', 'requirements.txt', '.env.example', 'README.md', 'config.ts', 'package.json', 'package-lock.json', 'tsconfig.json',
];
const sourceDirectories = [
  'constitution', 'docs', 'engines', 'host', 'laws', 'tests',
  'worker/migrations', 'worker/src', 'worker/test',
];
const workerFiles = [
  'worker/README.md', 'worker/package.json', 'worker/package-lock.json', 'worker/tsconfig.json',
];

function fail(message) {
  throw new Error(message);
}

function parseOutput(args) {
  let output;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--output') {
      if (output || !args[i + 1] || args[i + 1].startsWith('--')) fail('use --output <path.zip> exactly once');
      output = args[i + 1];
      i += 1;
    } else {
      fail(`unknown argument: ${args[i]}`);
    }
  }
  if (!output) output = 'dist/lexernel-bot.zip';
  const result = path.resolve(output);
  if (!result.toLowerCase().endsWith('.zip')) fail('output filename must end in .zip');
  return result;
}

function collectTree(relativeDir, files) {
  const absoluteDir = path.join(root, relativeDir);
  const info = lstatSync(absoluteDir);
  if (info.isSymbolicLink() || !info.isDirectory()) fail(`source directory is not a plain directory: ${relativeDir}`);
  for (const name of readdirSync(absoluteDir).sort()) {
    if (name.startsWith('.') || /^(?:data|secrets?|credentials?|tokens?|private|dist|logs?|backups?)(?:[.-]|$)/i.test(name)
        && path.posix.join(relativeDir, name) !== 'worker/src/polity/styles/tokens.ts') continue;
    if (name === 'node_modules' || name === '__pycache__') continue;
    const relative = path.posix.join(relativeDir, name);
    const absolute = path.join(root, relative);
    const entry = lstatSync(absolute);
    if (entry.isSymbolicLink()) fail(`symlink in package source: ${relative}`);
    if (entry.isDirectory()) {
      collectTree(relative, files);
    } else if (entry.isFile() && allowedExtensions.has(path.extname(name).toLowerCase())) {
      files.add(relative);
    }
  }
}

function collectFiles() {
  const files = new Set();
  for (const relative of [...explicitFiles, ...workerFiles]) {
    const absolute = path.join(root, relative);
    const info = lstatSync(absolute);
    if (info.isSymbolicLink() || !info.isFile()) fail(`required source file is not a plain file: ${relative}`);
    files.add(relative);
  }
  const scriptsDir = path.join(root, 'scripts');
  for (const name of readdirSync(scriptsDir).sort()) {
    const relative = path.posix.join('scripts', name);
    const info = lstatSync(path.join(root, relative));
    if (info.isSymbolicLink()) fail(`symlink in package source: ${relative}`);
    if (info.isFile() && allowedExtensions.has(path.extname(name).toLowerCase())) files.add(relative);
  }
  for (const relative of sourceDirectories) collectTree(relative, files);
  return [...files].sort();
}

function main() {
  const output = parseOutput(process.argv.slice(2));
  const checksum = `${output}.sha256`;
  const outputDir = path.dirname(output);
  mkdirSync(outputDir, { recursive: true });
  for (const target of [output, checksum]) {
    try {
      lstatSync(target);
      fail(`refusing to replace existing output: ${target}`);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  const tempBase = outputDir;
  const tempDir = mkdtempSync(path.join(tempBase, 'lexernel-package-'));
  const stageRoot = path.join(tempDir, archiveRoot);
  const stagedZip = path.join(tempDir, 'package.zip');
  const stagedChecksum = path.join(tempDir, 'package.zip.sha256');
  try {
    const files = collectFiles();
    for (const relative of files) {
      const source = path.join(root, relative);
      const destination = path.join(stageRoot, relative);
      mkdirSync(path.dirname(destination), { recursive: true });
      let descriptor;
      try {
        descriptor = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW);
        if (!fstatSync(descriptor).isFile()) fail(`source changed during packaging: ${relative}`);
        writeFileSync(destination, readFileSync(descriptor), { flag: 'wx' });
      } catch (error) {
        if (error?.code === 'ELOOP') fail(`source changed to a symlink during packaging: ${relative}`);
        throw error;
      } finally {
        if (descriptor !== undefined) closeSync(descriptor);
      }
      if (!statSync(destination).isFile()) fail(`failed to stage source: ${relative}`);
    }
    const zipScript = [
      'import os, sys, zipfile',
      'base, output = sys.argv[1:]',
      'with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as z:',
      '  for root, dirs, files in os.walk(base, followlinks=False):',
      '    dirs.sort(); files.sort()',
      '    for name in files:',
      '      p = os.path.join(root, name)',
      '      if os.path.islink(p): raise RuntimeError("symlink found in staging")',
      '      info = zipfile.ZipInfo(os.path.relpath(p, os.path.dirname(base)).replace(os.sep, "/"))',
      '      info.external_attr = 0o100644 << 16',
      '      with open(p, "rb") as f: z.writestr(info, f.read(), compress_type=zipfile.ZIP_DEFLATED)',
    ].join('\n');
    const zipResult = spawnSync('python3', ['-c', zipScript, stageRoot, stagedZip], { encoding: 'utf8' });
    if (zipResult.error || zipResult.status !== 0) fail(`python3 zip creation failed: ${zipResult.stderr || zipResult.error?.message || zipResult.status}`);
    const digest = createHash('sha256').update(readFileSync(stagedZip)).digest('hex');
    writeFileSync(stagedChecksum, `${digest}  ${path.basename(output)}\n`, { flag: 'wx' });
    linkSync(stagedZip, output);
    try {
      linkSync(stagedChecksum, checksum);
    } catch (error) {
      rmSync(output, { force: true });
      throw error;
    }
    console.log(`Created ${output}`);
    console.log(`SHA-256 ${digest} (${checksum})`);
    console.log(`Included ${files.length} source files under ${archiveRoot}/`);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(`package:bot: ${error.message}`);
  process.exitCode = 1;
}
