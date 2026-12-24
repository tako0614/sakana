import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'sakana-check-luna-engines-'));
const child = String.raw`
  import assert from 'node:assert/strict';
  const [{ AGENT_ENGINES, DEFAULT_AGENT_ENGINE, agentFallbackModels }, prefs, { agentConfig }, image, { db }] = await Promise.all([
    import('./laws/society/vex-bot/agent/engines.ts'), import('./laws/society/vex-bot/mimic/prefs.ts'),
    import('./laws/society/vex-bot/agent/config.ts'), import('./laws/society/vex-bot/agent/image.ts'), import('./laws/society/shared/db.ts')
  ]);
  const openai = process.env.SAKANA_AI_PROVIDER === 'openai';
  if (openai) {
    assert.deepEqual(Object.keys(AGENT_ENGINES), ['luna']);
    assert.equal(AGENT_ENGINES.luna, 'gpt-6-luna');
    assert.equal(DEFAULT_AGENT_ENGINE, 'luna');
    assert.deepEqual(Object.keys(prefs.ENGINES), ['luna', 'evex-3.5', 'evex-6-luna']);
    assert.equal(prefs.ENGINES.luna.label, 'gpt-6-luna');
    assert.equal(agentConfig.model, 'gpt-6-luna');
    assert.equal(image.visionModel(), 'gpt-6-luna');
    assert.deepEqual(agentFallbackModels('gpt-6-luna'), []);
    assert.deepEqual(prefs.engineCounts('guild').map((x) => x.engine), ['luna', 'evex-3.5', 'evex-6-luna']);
    db.prepare("INSERT INTO agent_engine (guild_id, user_id, engine, updated_at) VALUES ('guild', 'legacy', 'deepseek', 1)").run();
    assert.equal(prefs.engineFor('legacy', 'guild'), 'luna');
  } else {
    assert.deepEqual(Object.keys(AGENT_ENGINES), ['ling', 'glm', 'qwen', 'deepseek', 'mimo']);
    assert.equal(DEFAULT_AGENT_ENGINE, 'deepseek');
    assert.ok(prefs.ENGINES.deepseek);
    assert.ok(prefs.ENGINES.ling);
    assert.equal(image.visionModel(), process.env.AGENT_VISION_MODEL || AGENT_ENGINES.glm);
    assert.ok(agentFallbackModels(AGENT_ENGINES.deepseek).length > 0);
    db.prepare("INSERT INTO agent_engine (guild_id, user_id, engine, updated_at) VALUES ('guild', 'legacy', 'luna', 1)").run();
    assert.equal(prefs.engineFor('legacy', 'guild'), 'deepseek');
  }
`;

try {
  for (const provider of ['openai', 'openrouter']) {
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', child], {
      cwd: process.cwd(), encoding: 'utf8',
      env: {
        ...process.env,
        SAKANA_AI_PROVIDER: provider,
        DOTENV_CONFIG_PATH: '/dev/null',
        DATABASE_PATH: join(root, `${provider}-main.sqlite`),
        ARCHIVE_DB_PATH: join(root, `${provider}-archive.sqlite`),
      }
    });
    if (result.status !== 0) {
      throw new Error(`${provider} mode failed:\n${result.stdout}${result.stderr}`);
    }
  }
  console.log('Luna engine selection and legacy mode checks passed');
} finally {
  rmSync(root, { recursive: true, force: true });
}
