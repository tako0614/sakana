import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'sakana-luna-'));
delete process.env.CREDENTIALS_DIRECTORY;
Object.assign(process.env, {
  SAKANA_AI_PROVIDER: 'openai', OPENAI_API_KEY: 'direct-check', OPENROUTER_API_KEY: 'never-send',
  AI_MODEL: 'legacy', GOVERNANCE_JUDGE_MODELS: 'old', GOVERNANCE_DRAFTER_MODEL: 'old',
  GOVERNANCE_APPEAL_MODELS: 'old', MEMORY_V2_EXTRACT_MODELS: 'old', MEMORY_TREE_MODELS: 'old',
  DATABASE_PATH: join(dir, 'main.sqlite'), MEMORY_DB_PATH: join(dir,'memory.sqlite'),
  ARCHIVE_DB_PATH: join(dir, 'archive.sqlite'), DOTENV_CONFIG_PATH: '/dev/null',
});
const original = globalThis.fetch;
const requests = [];
let content = '{}', failure = false;
try {
  globalThis.fetch = async (url, options) => {
    assert.equal(url,'https://api.openai.com/v1/responses');
    assert.equal(options.headers.authorization,'Bearer direct-check');
    assert.equal(options.redirect,'error');
    const body = JSON.parse(options.body);
    requests.push(body);
    assert.equal(body.model, 'gpt-6-luna');
    assert.equal(body.store, false);
    assert.equal(Object.hasOwn(body, 'temperature'), false);
    if (failure) return Response.json({ error: {code:'insufficient_quota'} }, {status:429});
    return Response.json({ model: body.model, status:'completed', service_tier:body.service_tier,
      output:[{ type:'message', content:[{type:'output_text',text:content}]}],
      usage: { input_tokens: 10, output_tokens: 1 } });
  };
  const { requestModel, fetchKeyUsage } = await import('../src/ai/provider.js');
  const { governanceConfig: gov } = await import('../src/governance/config.js');
  const { treeConfig } = await import('../src/memory/build.js');
  const { v2Config } = await import('../src/memory/v2/call.js');
  for (const names of [[gov.drafterModel],gov.judgeModels,gov.appealModels,treeConfig.models,
    v2Config.extract.models,v2Config.verify.models,v2Config.compose.models]) assert.deepEqual(names,['gpt-6-luna']);
  const opts = {model:'old',fallbackModels:['old/other'],temperature:0,jsonOnly:true,
    messages:[{role:'user',content:[{type:'text',text:'read'},{type:'image_url',image_url:{url:'data:image/png;base64,AA=='}}]}]};
  await requestModel(opts);
  assert.equal(requests[0].input.at(-1).content[1].type,'input_image');
  assert.equal(requests[0].text.format.type,'json_object');
  await requestModel({...opts,maxPrice:{prompt:0.1,completion:0.3}});
  assert.equal(requests[1].service_tier,'flex');
  await assert.rejects(requestModel({...opts,maxPrice:{completion:0.1}}),/price exceeds/);
  assert.equal((await fetchKeyUsage()).total,null);
  const {selectArticleMemories: select} = await import('../src/memory/article-tree/jev.js');
  const recall = () => select([{title:'A',text:'test'}],{request:'test',recent:[]});
  content = '{"ids":["m000"]}';
  assert.deepEqual(await recall(),[0]);
  content = '{"ids":["m999"]}';
  await assert.rejects(recall(),/Invalid article/);
  failure = true;
  await assert.rejects(requestModel({...opts,retries:2}),/quota exhausted/);
  assert.equal(requests.length,5);
  console.log('Luna direct-only routing, governance, memory, vision, caps and no fallback passed');
} finally {
  globalThis.fetch = original;
  rmSync(dir, { recursive: true, force: true });
}
