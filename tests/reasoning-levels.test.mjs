import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

const packageDirectory = process.env.MAGPIE_PLUGIN_UNDER_TEST;
const pluginPath = packageDirectory
  ? pathToFileURL(join(packageDirectory, 'index.mjs')).href
  : new URL('../index.mjs', import.meta.url).href;
const plugins = await import(pluginPath);
const { _internal } = plugins;

const sharedProviders = [
  ['xingchi', plugins.XingchiPlugin],
  ['chatflowsai', plugins.ChatflowsAIPlugin],
  ['omniai', plugins.OmniAIPlugin],
  ['apifuli', plugins.ApifuliPlugin],
  ['apikey-casa', plugins.ApikeyCasaPlugin],
  ['qingxiang', plugins.QingxiangPlugin],
  ['openminds', plugins.OpenMindsPlugin],
  ['yonghe', plugins.YonghePlugin],
];

const expectedEfforts = ['low', 'medium', 'high', 'xhigh', 'max', 'persistent'];

test('GPT-6.3-Astra offers persistent for every shared provider and preserves it on the request', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'magpie-reasoning-levels-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  for (const [id, factory] of sharedProviders) {
    const plugin = await factory({ directory });
    const config = {};
    await plugin.config(config);
    const model = config.provider[id]?.models?.['gpt-6.3-astra'];
    assert.ok(model, `${id} should register GPT-6.3-Astra`);
    assert.deepEqual(Object.keys(model.variants), expectedEfforts, id);
    assert.equal(model.reasoning, true, id);
  }

  const body = JSON.parse(_internal.normalizeResponsesBody(JSON.stringify({
    model: 'gpt-6.3-astra', input: 'fixture', reasoning: { effort: 'persistent' }
  })));
  assert.equal(body.reasoning.effort, 'persistent');
});

test('GPT-6.2-Sol keeps the GPT-6 limits for every shared provider', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'magpie-reasoning-levels-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  for (const [id, factory] of sharedProviders) {
    const plugin = await factory({ directory });
    const config = {};
    await plugin.config(config);
    const model = config.provider[id]?.models?.['gpt-6.2-sol'];
    assert.ok(model, `${id} should register GPT-6.2-Sol`);
    assert.deepEqual(model.limit, { context: 1050000, output: 128000 }, id);
    assert.equal(model.reasoning, true, id);
    assert.deepEqual(Object.keys(model.variants), ['low', 'medium', 'high', 'xhigh', 'max'], id);
  }
});
