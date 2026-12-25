// Native Unified Polity OS Code Console smoke check.
import assert from 'node:assert/strict';
import { normalizeAllowedCodePath, renderSafeMarkdown } from '../worker/src/polity/security.ts';

assert.equal(normalizeAllowedCodePath('constitution/charter.ts'), 'constitution/charter.ts');
assert.equal(normalizeAllowedCodePath('constitution/CONSTITUTION.md'), 'constitution/CONSTITUTION.md');
assert.equal(normalizeAllowedCodePath('laws/index.ts'), 'laws/index.ts');
assert.equal(normalizeAllowedCodePath('laws/society/vex-bot/index.ts'), 'laws/society/vex-bot/index.ts');
assert.equal(normalizeAllowedCodePath('engines/vex-bot/agent/llm.ts'), null);
assert.equal(normalizeAllowedCodePath('worker/src/polity/router.ts'), 'worker/src/polity/router.ts');
assert.equal(normalizeAllowedCodePath('host/watchdog/index.ts'), null);
assert.equal(normalizeAllowedCodePath('host/boot.ts'), null);
assert.equal(normalizeAllowedCodePath('.env'), null);
assert.equal(normalizeAllowedCodePath('worker/wrangler.jsonc'), null);
assert.equal(normalizeAllowedCodePath('worker/.dev.vars'), null);
assert.equal(normalizeAllowedCodePath('../secret.key'), null);

const safeHtml = renderSafeMarkdown('# 見出し\n<script>alert(1)</script>\n[bad](javascript:alert(1))\n[good](https://sakana.takos.jp)');
assert.equal(safeHtml.includes('<script>'), false);
assert.equal(safeHtml.includes('href="javascript:'), false);
assert.match(safeHtml, /href="https:\/\/sakana\.takos\.jp"/);

console.log('check-lawsite: ok (unified public code allowlist & XSS-safe markdown passed)');
