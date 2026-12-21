// Native Polity OS Console smoke check (replaces retired legacy v3.5 render.js check).
import assert from 'node:assert/strict';
import { normalizeAllowedCodePath, renderSafeMarkdown } from '../worker/src/polity/security.ts';

assert.equal(normalizeAllowedCodePath('constitution/charter.ts'), 'constitution/charter.ts');
assert.equal(normalizeAllowedCodePath('laws/rules/spam-flood/index.ts'), 'laws/rules/spam-flood/index.ts');
assert.equal(normalizeAllowedCodePath('host/watchdog/index.ts'), null);
assert.equal(normalizeAllowedCodePath('src/agent/llm.ts'), null);
assert.equal(normalizeAllowedCodePath('../secret.key'), null);

const safeHtml = renderSafeMarkdown('# 見出し\n<script>alert(1)</script>\n[bad](javascript:alert(1))\n[good](https://sakana.takos.jp)');
assert.equal(safeHtml.includes('<script>'), false);
assert.equal(safeHtml.includes('href="javascript:'), false);
assert.match(safeHtml, /href="https:\/\/sakana\.takos\.jp"/);

console.log('check-lawsite: ok (native Polity OS 2B path guard & XSS-safe markdown passed)');
