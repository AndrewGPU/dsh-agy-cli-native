import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAdapter } from '../adapter.js';

const binary = fileURLToPath(new URL('../fixtures/agy.mjs', import.meta.url));
const provider = 'agy-cli-native';
const message = (role, text) => ({ role, content: [{ type: 'text', text }] });
const user = (text = 'test:stats') => message('user', text);

async function collect(stream) {
  const events = [];
  for await (const event of stream) events.push(event);
  return events;
}

function stats(events) {
  assert.deepEqual(events.map(({ type }) => type), [
    'block-start', 'text-delta', 'text-delta', 'block-end', 'finish',
  ]);
  assert.equal(events[0].blockType, 'text');
  assert.equal(events[1].text, 'stats:');
  assert.equal(events[3].block.text, events[1].text + events[2].text);
  assert.deepEqual(events[4].reason, { kind: 'stop' });
  return JSON.parse(events[2].text);
}

test('discovers models, streams deltas, reuses verified history and isolates fork/aux sessions', {
  skip: process.platform === 'win32' ? 'fixture uses a POSIX shebang' : false,
  timeout: 10000,
}, async () => {
  const originalEnv = process.env;
  process.env = { PATH: dirname(process.execPath), TMPDIR: '/tmp' };
  const adapter = createAdapter(class {}, {}, { binary, idleTimeoutMs: 3000 });
  const options = { provider, model: 'fake-pro', reasoningEffort: 'high', sessionId: 'test-session' };
  const run = (messages, overrides) => collect(adapter.stream({ ...options, messages, ...overrides }));
  try {
    const models = await adapter.listModels();
    assert.deepEqual(models.map(({ id }) => id), ['fake-fast', 'fake-pro']);
    assert.deepEqual(models[1].inputModalities, ['text', 'image']);
    assert.equal(models[1].reasoning, undefined);
    assert.deepEqual(await adapter.resolveModel(provider, options.model), models[1]);
    assert.deepEqual(models[0].reasoning.efforts.map(({ id }) => id), ['low', 'high']);

    const first = await run([user()]);
    const initial = stats(first);
    assert.deepEqual(initial, {
      pid: initial.pid, promptCount: 1, sessionCount: 1, textLength: 10, model: 'fake-pro', effort: 'high',
    });
    assert.ok(Number.isSafeInteger(initial.pid) && initial.pid > 0);
    const continuation = [user(), message('assistant', first[3].block.text), user()];
    const aux = stats(await run(continuation, { purpose: 'aux' }));
    assert.notEqual(aux.pid, initial.pid);
    assert.equal(aux.promptCount, 1);
    assert.ok(aux.textLength > initial.textLength);
    assert.deepEqual(stats(await run(continuation)), { ...initial, promptCount: 2 });

    const fork = stats(await run([user(), message('assistant', `${first[3].block.text} (edited)`), user()]));
    assert.notEqual(fork.pid, initial.pid);
    assert.equal(fork.promptCount, 1);
    assert.ok(fork.textLength > initial.textLength);
    await adapter.dispose();
    await assert.rejects(run([user()]), { code: 'CLOSED' });
    assert.throws(() => process.kill(fork.pid, 0), { code: 'ESRCH' });
  } finally {
    try { await adapter.dispose(); }
    finally { process.env = originalEnv; }
  }
});

const fakeCliTest = { skip: process.platform === 'win32' ? 'fixture uses a POSIX shebang' : false, timeout: 10000 };

// A separate local JSON-RPC peer lets tests drive the response ordering and
// values without changing the shared transport fixture or invoking real agy.
async function withPeer(handler, run, ctx = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-agy-test-'));
  const executable = join(cwd, 'peer.mjs');
  const previousPath = process.env.PATH;
  let adapter;
  try {
    process.env.PATH = dirname(process.execPath);
    await writeFile(executable, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const memo = {};
let model = 'fake-fast';
let effort = 'low';
const config = () => [
  { id: 'model', type: 'select', currentValue: model, options: [{ group: 'fake', name: 'Fake', options: [
    { value: 'fake-fast', name: 'Fake Fast' }, { value: 'fake-pro', name: 'Fake Pro' },
  ] }] },
  { id: 'thought_level', type: 'select', currentValue: effort, options: model === 'fake-pro'
    ? [{ value: 'max', name: 'Max' }, { value: 'high', name: 'High' }]
    : [{ value: 'low', name: 'Low' }],
  },
];
const sessionId = 'fake-session';
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  const respond = (result) => send({ id, result });
  const update = (sessionUpdate, fields, sid = sessionId) => send({
    method: 'session/update', params: { sessionId: sid, update: { sessionUpdate, ...fields } },
  });
  const chunk = (kind, text, sid) => update('agent_' + kind + '_chunk', { content: { type: 'text', text } }, sid);
  ${handler}
  if (method === 'initialize') respond({ protocolVersion: 1, agentCapabilities: {} });
  if (method === 'session/new') respond({ sessionId, configOptions: config() });
  if (method === 'session/set_config_option') {
    if (params.configId === 'model') {
      model = params.value;
      effort = model === 'fake-pro' ? 'high' : 'low';
    }
    if (params.configId === 'thought_level') effort = params.value;
    respond({ configOptions: config() });
  }
}
`, { mode: 0o700 });
    adapter = createAdapter(class {}, ctx, { binary: executable, idleTimeoutMs: 3000 });
    const stream = (text = 'test', overrides) => adapter.stream({
      provider, model: 'fake-fast', sessionId: 'test-session', messages: [user(text)], ...overrides,
    });
    await run({ adapter, stream });
  } finally {
    try { await adapter?.dispose(); }
    finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await rm(cwd, { force: true, recursive: true });
    }
  }
}

test('streams ordered reasoning and text, ignores other sessions, and reports usage before finish', fakeCliTest, async () => {
  await withPeer(`if (method === 'session/prompt') {
    chunk('message', 'ignore me', 'other-session');
    chunk('thought', 'think');
    chunk('message', 're');
    chunk('message', 'ply');
    update('usage_update', { used: 12345, size: 23456 });
    respond({ stopReason: 'max_tokens', usage: { inputTokens: 2303, outputTokens: 26, cachedReadTokens: 9562,
      cachedWriteTokens: 0, thoughtTokens: 24, totalTokens: 11891 } });
  }`, async ({ stream }) => {
    assert.deepEqual(await collect(stream()), [
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'think' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'think' } },
      { type: 'block-start', index: 1, blockType: 'text' },
      { type: 'text-delta', index: 1, text: 're' },
      { type: 'text-delta', index: 1, text: 'ply' },
      { type: 'block-end', index: 1, block: { type: 'text', text: 'reply' } },
      { type: 'usage', usage: { inputTokens: 2303, outputTokens: 26, totalTokens: 11891,
        cacheReadTokens: 9562, cacheWriteTokens: 0, reasoningTokens: 24 } },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ]);
  });
});

test('deducts cache from input only when the reported total confirms folded accounting', fakeCliTest, async () => {
  await withPeer(`if (method === 'session/prompt') {
    const cases = { folded: 11891, absent: undefined, inconsistent: 12 };
    respond({ stopReason: 'end_turn', usage: { inputTokens: 11865, outputTokens: 26, cachedReadTokens: 9562,
      thoughtTokens: 24, totalTokens: cases[params.prompt[0].text] } });
  }`, async ({ stream }) => {
    for (const [variant, inputTokens, totalTokens] of [['folded', 2303, 11891], ['absent', 11865, 21453]]) {
      const usage = (await collect(stream(variant))).find(event => event.type === 'usage')?.usage;
      assert.deepEqual(usage, { inputTokens, outputTokens: 26, totalTokens, cacheReadTokens: 9562, reasoningTokens: 24 });
    }
    assert.deepEqual(await collect(stream('inconsistent')), [{ type: 'finish', reason: { kind: 'stop' } }]);
  });
});

test('normalizes peer cancellation and rejects unadvertised native tools', fakeCliTest, async () => {
  await withPeer(`if (method === 'session/prompt') {
    if (params.prompt[0].text === 'cancel') respond({ stopReason: 'cancelled' });
    else {
      update('tool_call', { toolCallId: 'builtin', title: 'Fake native tool' });
      respond({ stopReason: 'end_turn' });
    }
  }`, async ({ stream }) => {
    await assert.rejects(collect(stream('cancel')), { code: 'ABORTED', name: 'AbortError' });
    await assert.rejects(collect(stream('tool')), { code: 'AGY_NATIVE_TOOL_DENIED' });
    await assert.rejects(collect(stream('tool', {
      tools: [{ name: 'fake', description: 'Not a live DSH tool', parameters: { type: 'object' } }],
    })), { code: 'AGY_TOOL_CONTEXT_UNAVAILABLE' });
  });
});

test('lists live DSH tools eagerly and executes a verified ACP/MCP tool exactly once', fakeCliTest, async () => {
  let assemble;
  const agent = { session: { id: 'test-session' } };
  const tool = { name: 'eligible', description: 'Local fixture tool', parameters: { type: 'object', properties: { n: { type: 'number' } } } };
  const toolStep = { agent, declarations: [tool], declares: definition => definition === tool };
  const batches = [];
  const services = {
    agents: {
      get: id => id === agent.session.id ? agent : undefined,
      withInitiator(owner, run) { assert.equal(owner, agent); return run(); },
    },
    tools: {
      get: (name, owner) => name === tool.name && owner === agent ? tool : undefined,
      async execute(input) {
        batches.push(input);
        return { results: [{ callId: input.calls[0].id, result: { isError: false, content: [{ type: 'text', text: 'local result' }] } }] };
      },
    },
  };
  const ctx = {
    on(_event, listener) { assemble = listener; return () => { assemble = undefined; }; },
    get: name => services[name],
  };
  await withPeer(`async function requestMcp(method, params) {
    const { server } = memo;
    const url = new URL(server.url);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') throw new Error('Expected local bridge');
    const reply = await fetch(url, {
      method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json', ...Object.fromEntries(server.headers.map(h => [h.name, h.value])) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return (await reply.json()).result;
  }
  if (method === 'initialize') {
    respond({ protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } });
    continue;
  }
  if (method === 'session/new') {
    [memo.server] = params.mcpServers;
    const { enabledTools, eagerMcpServers } = params._meta.antigravity;
    if (enabledTools.length || eagerMcpServers.join(',') !== memo.server.name) throw new Error('Wrong session tool settings');
    if ((await requestMcp('tools/list', {})).tools.map(tool => tool.name).join(',') !== 'eligible') throw new Error('List not bound');
    if (!(await requestMcp('tools/call', { name: 'eligible', arguments: { n: 1 } })).isError) throw new Error('Execution before prompt');
    respond({ sessionId, configOptions: config() });
    continue;
  }
  if (method === 'session/prompt') {
    memo.promptId = id;
    const args = { n: 1, toolSummary: 'Fixture tool' };
    const name = 'mcp_' + memo.server.name + '_eligible';
    memo.call = { toolCallId: 'fixture-call', name, args, rawInput: args, status: 'pending' };
    update('tool_call', memo.call);
    send({ id: 'permission', method: 'session/request_permission', params: { sessionId, toolCall: memo.call,
      options: [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'always', kind: 'allow_always' }] } });
    continue;
  }
  if (id === 'permission') {
    if (result.outcome.outcome !== 'selected' || result.outcome.optionId !== 'once') throw new Error('Permission not verified');
    const attempt = n => requestMcp('tools/call', { name: 'eligible', arguments: { n } });
    if (!(await attempt(2)).isError) throw new Error('Wrong arguments accepted');
    const value = await attempt(1);
    if (value.content?.[0].text !== 'local result') throw new Error('Tool result not relayed');
    if (!(await attempt(1)).isError) throw new Error('Permission reused');
    update('tool_call_update', { toolCallId: memo.call.toolCallId, name: memo.call.name, status: 'completed' });
    chunk('message', value.content[0].text + ':' + process.pid);
    send({ id: memo.promptId, result: { stopReason: 'end_turn' } });
  }`, async ({ stream }) => {
    const signal = new AbortController().signal;
    await assemble({}, { agent, scope: agent, session: agent.session, signal,
      modelSelection: { provider }, toolStep }, async () => ({}));
    const events = await collect(stream('test', { signal, tools: [tool] }));
    assert.deepEqual(events.map(event => event.type), ['block-start', 'text-delta', 'block-end', 'finish']);
    assert.match(events[1].text, /^local result:[1-9][0-9]*$/);
    assert.deepEqual(events.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    assert.throws(() => process.kill(Number(events[1].text.split(':')[1]), 0), { code: 'ESRCH' });
    assert.equal(batches.length, 1);
    assert.equal(batches[0].toolStep, toolStep);
    assert.equal(batches[0].calls[0].arguments, '{"n":1}');
  }, ctx);
});

test('requires the CLI to confirm an explicit model change before prompting', fakeCliTest, async () => {
  await withPeer(`if (method === 'session/set_config_option') {
    respond({});
    continue;
  }
  if (method === 'session/prompt') respond({ stopReason: 'end_turn' });`, async ({ stream, adapter }) => {
    assert.equal((await adapter.resolveModel(provider, 'fake-pro')).reasoning, undefined,
      'lookup must neither issue the rejected setter nor copy the default model’s efforts');
    await assert.rejects(collect(stream('test', { model: 'fake-pro' })), { code: 'AGY_CONFIG_REJECTED' });
  });
});

test('validates requested effort using the selected model’s returned options', fakeCliTest, async () => {
  await withPeer(`if (method === 'session/prompt') {
    chunk('message', model + ':' + effort);
    respond({ stopReason: 'end_turn' });
  }`, async ({ stream }) => {
    const selected = await collect(stream('test', { model: 'fake-pro', reasoningEffort: 'max' }));
    assert.equal(selected.find(event => event.type === 'text-delta').text, 'fake-pro:max');
    await assert.rejects(collect(stream('test', { model: 'fake-pro', reasoningEffort: 'low' })),
      { code: 'AGY_EFFORT_UNAVAILABLE' });
  });
});

test('catalog cancellation does not cancel a shared discovery or mutate cached metadata', fakeCliTest, async () => {
  await withPeer(`if (method === 'session/new') {
    await new Promise(resolve => setTimeout(resolve, 80));
    respond({ sessionId, configOptions: config() });
    continue;
  }`, async ({ adapter }) => {
    const controller = new AbortController();
    const refresh = adapter.refreshCatalog(controller.signal);
    const survivors = Promise.all([
      adapter.listModels(provider), adapter.resolveModel(provider, 'fake-pro'), adapter.resolveModel(provider, 'fake-fast'),
    ]);
    controller.abort(new Error('private cancel reason'));
    await assert.rejects(refresh, { code: 'ABORTED', message: 'Antigravity CLI request was cancelled.' });
    const [catalog, pro, fast] = await survivors;
    assert.deepEqual(catalog.map(row => row.id), ['fake-fast', 'fake-pro']);
    assert.deepEqual(pro, catalog[1]);
    assert.equal(pro.reasoning, undefined);
    assert.deepEqual(fast.reasoning.efforts.map(row => row.id), ['low']);
    catalog[1].name = 'changed';
    fast.reasoning.efforts[0].id = 'changed';
    assert.equal((await adapter.listModels())[1].name, 'Fake Pro');
    assert.equal((await adapter.resolveModel(provider, 'fake-fast')).reasoning.efforts[0].id, 'low');
  });
});

test('explicit iterator return cancels a pending prompt and releases its session key', fakeCliTest, async () => {
  await withPeer(`if (method === 'session/prompt') {
    chunk('message', 'ready');
    if (params.prompt[0].text !== 'stall') respond({ stopReason: 'end_turn' });
  }`, async ({ stream }) => {
    const iterator = stream('stall')[Symbol.asyncIterator]();
    assert.deepEqual((await iterator.next()).value, { type: 'block-start', index: 0, blockType: 'text' });
    assert.deepEqual((await iterator.next()).value, { type: 'text-delta', index: 0, text: 'ready' });
    await assert.rejects(collect(stream()), { code: 'AGY_SESSION_BUSY' });
    const pending = assert.rejects(iterator.next(), { code: 'ABORTED' });
    assert.equal((await iterator.return()).done, true);
    await pending;
    assert.deepEqual((await collect(stream())).at(-1), { type: 'finish', reason: { kind: 'stop' } });
  });
});
