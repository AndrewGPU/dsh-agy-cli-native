import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
    assert.deepEqual(await adapter.resolveModel(provider, options.model), models[1]);
    assert.deepEqual(models.map(row => row.reasoning.efforts.map(({ id }) => id)), [['high', 'low'], ['high', 'medium']]);
    assert.ok(models.every(row => !Object.hasOwn(row.reasoning, 'defaultEffort')));

    const first = await run([user()]);
    const initial = stats(first);
    assert.deepEqual(initial, {
      pid: initial.pid, promptCount: 1, sessionCount: 1, textLength: 10, model: 'fake-pro', effort: 'high',
    });
    assert.ok(Number.isSafeInteger(initial.pid) && initial.pid > 0);
    assert.deepEqual(await adapter.resolveModel(provider, options.model), models[1]);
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
async function withPeer(handler, run, ctx = {}, { trace = false, ...config } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-agy-test-'));
  const executable = join(cwd, 'peer.mjs');
  const tracePath = join(cwd, 'trace.ndjson');
  const previousPath = process.env.PATH;
  let adapter;
  try {
    process.env.PATH = dirname(process.execPath);
    await writeFile(executable, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
${trace ? "import { appendFileSync } from 'node:fs';" : ''}
${trace === 'spawn' ? `appendFileSync(${JSON.stringify(tracePath)}, JSON.stringify({ pid: process.pid, method: 'spawn' }) + '\\n');` : ''}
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
  ${trace ? `
  const row = { pid: process.pid, method };
  if (method === 'initialize') {
    const args = process.argv.slice(2);
    row.argCount = args.length;
    row.flags = args.filter(arg => ['acp', '--stdio', '--disable-telemetry', '--sandbox'].includes(arg));
    row.privacyArgs = args.slice(4);
  } else if (method === 'session/new') {
    const enabledTools = params?._meta?.antigravity?.enabledTools;
    row.mcpCount = Array.isArray(params?.mcpServers) ? params.mcpServers.length : undefined;
    row.toolCount = Array.isArray(enabledTools) ? enabledTools.length : undefined;
  } else if (method === 'session/set_config_option') {
    row.configId = params?.configId;
    if (row.configId === 'model') ({ value: row.value, sessionId: row.sessionId } = params);
  }
  appendFileSync(${JSON.stringify(tracePath)}, JSON.stringify(row) + '\\n');` : ''}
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
    adapter = createAdapter(class {}, ctx, { binary: executable, idleTimeoutMs: 3000, ...config });
    const stream = (text = 'test', overrides) => adapter.stream({
      provider, model: 'fake-fast', sessionId: 'test-session', messages: [user(text)], ...overrides,
    });
    const transcript = async () => (await readFile(tracePath, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
    await run({ adapter, stream, transcript });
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

test('dense output keeps its first delta, order and block boundaries', fakeCliTest, async () => {
  await withPeer(`if (method === 'session/prompt') {
    chunk('message', 'first');
    for (let i = 0; i < 512; i++) chunk('message', String(i % 10));
    chunk('thought', 'reason');
    chunk('message', 'last');
    respond({ stopReason: 'end_turn' });
  }`, async ({ stream }) => {
    const pending = stream();
    const first = await pending.next();
    assert.deepEqual(first.value, { type: 'block-start', index: 0, blockType: 'text' });
    // Let the local peer outpace a paused consumer; only its backlog is batched.
    await new Promise(resolve => setTimeout(resolve, 40));
    const events = [first.value, ...await collect(pending)];
    const deltas = events.filter(event => event.type === 'text-delta');
    assert.ok(deltas.length < 512, 'a dense backlog should reduce emitted deltas');
    assert.equal(deltas[0].text, 'first');
    assert.equal(deltas.map(event => event.text).join(''), 'first' + Array.from({ length: 512 }, (_, i) => i % 10).join('') + 'last');
    assert.deepEqual(events.filter(event => event.type === 'block-start').map(event => event.blockType), ['text', 'reasoning', 'text']);
    assert.deepEqual(events.filter(event => event.type === 'reasoning-delta').map(event => event.text), ['reason']);
    assert.deepEqual(events.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  });
});

test('busy session never sends a concurrent prompt or cancels its running turn', fakeCliTest, async () => {
  await withPeer(`if (method === 'session/prompt') {
    chunk('message', 'running');
    setTimeout(() => respond({ stopReason: 'end_turn' }), 80);
  }`, async ({ stream, transcript }) => {
    const first = stream('first');
    assert.deepEqual(await first.next(), { value: { type: 'block-start', index: 0, blockType: 'text' }, done: false });
    await assert.rejects(collect(stream('second')), { code: 'AGY_SESSION_BUSY' });
    assert.equal((await transcript()).filter(row => row.method === 'session/prompt').length, 1);
    assert.equal((await collect(first)).at(-1).type, 'finish');
    assert.equal((await collect(stream('second'))).at(-1).type, 'finish');
    assert.equal((await transcript()).filter(row => row.method === 'session/prompt').length, 2);
  }, {}, { trace: true });
});

test('host next-step input during thinking ends after visible text without consuming inbox', fakeCliTest, async () => {
  const listeners = new Map();
  const agent = { session: { id: 'test-session' }, inbox: { nextStep: [] } };
  const ctx = {
    get: name => name === 'agents' ? { get: id => id === agent.session.id ? agent : undefined } : undefined,
    on(event, listener) { listeners.set(event, listener); return () => listeners.delete(event); },
  };
  await withPeer(`if (method === 'session/prompt') {
    chunk('thought', 'thinking');
    chunk('message', 'visible:' + process.pid);
    setTimeout(() => respond({ stopReason: 'end_turn' }), 2000);
  }`, async ({ stream }) => {
    const controller = new AbortController();
    const active = stream('first', { signal: controller.signal });
    assert.deepEqual((await active.next()).value, { type: 'block-start', index: 0, blockType: 'reasoning' });
    assert.deepEqual((await active.next()).value, { type: 'reasoning-delta', index: 0, text: 'thinking' });
    const followUp = { id: 'inbox-1', source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text: 'follow up' }] };
    agent.inbox.nextStep.push(followUp);
    listeners.get('agent/inbox/inserted')?.({ agent, message: followUp });
    assert.deepEqual((await active.next()).value, { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'thinking' } });
    assert.deepEqual((await active.next()).value, { type: 'block-start', index: 1, blockType: 'text' });
    const delta = (await active.next()).value;
    assert.match(delta.text, /^visible:[1-9][0-9]*$/);
    const started = Date.now();
    assert.deepEqual((await active.next()).value, { type: 'block-end', index: 1, block: { type: 'text', text: delta.text } });
    assert.throws(() => process.kill(Number(delta.text.split(':')[1]), 0), { code: 'ESRCH' },
      'the interrupted CLI must be closed before block-end is yielded');
    assert.deepEqual(await collect(active), [{ type: 'finish', reason: { kind: 'stop' } }]);
    assert.ok(Date.now() - started < 1500, 'next-step follow-up should not wait for the peer turn');
    assert.deepEqual(agent.inbox.nextStep, [followUp], 'the host still owns the queued input');
    assert.equal(controller.signal.aborted, false, 'an adapter steer must not abort the host turn');
    assert.equal(listeners.has('agent/inbox/inserted'), false);
  }, ctx);
});

function steerHost() {
  const listeners = new Map();
  const agent = { session: { id: 'test-session' }, inbox: { nextStep: [], nextTurn: [] } };
  const ctx = {
    get: name => name === 'agents' ? { get: id => id === agent.session.id ? agent : undefined } : undefined,
    on(event, listener) { listeners.set(event, listener); return () => listeners.delete(event); },
  };
  const insert = message => listeners.get('agent/inbox/inserted')?.({ agent, message });
  return { agent, listeners, ctx, insert };
}

test('preparation-period promotion survives newer next-step retraction', fakeCliTest, async () => {
  const { agent, listeners, ctx, insert } = steerHost();
  await withPeer(`if (method === 'session/new') {
    setTimeout(() => respond({ sessionId, configOptions: config() }), 80); continue;
  }
  if (method === 'session/prompt') {
    chunk('message', 'visible');
    setTimeout(() => respond({ stopReason: 'end_turn' }), 500);
  }`, async ({ stream, transcript }) => {
    const active = stream('first');
    const first = { id: 'promoted', source: { kind: 'user' } };
    agent.inbox.nextTurn.push(first);
    const started = active.next();
    assert.ok(listeners.has('agent/inbox/inserted'));
    const second = { id: 'withdrawn', source: { kind: 'user' } };
    agent.inbox.nextTurn.pop();
    agent.inbox.nextStep.push(first); insert(first);
    agent.inbox.nextStep.push(second); insert(second);
    agent.inbox.nextStep.pop();
    assert.equal((await started).value.type, 'block-start');
    assert.equal((await active.next()).value.text, 'visible');
    assert.equal((await collect(active)).at(-1).type, 'finish');
    assert.ok((await transcript()).some(row => row.method === 'session/cancel'));
    assert.deepEqual(agent.inbox.nextStep, [first]);
  }, ctx, { trace: true });
});

test('withdrawn next-steps do not steer or consume host queue', fakeCliTest, async () => {
  const { agent, ctx, insert } = steerHost();
  const old = { id: 'old', source: { kind: 'user' } };
  agent.inbox.nextStep.push(old);
  await withPeer(`if (method === 'session/prompt') {
    chunk('message', 'visible');
    setTimeout(() => respond({ stopReason: 'end_turn' }), 80);
  }`, async ({ stream, transcript }) => {
    const active = stream('first');
    await active.next(); await active.next();
    const message = { id: 'withdrawn', source: { kind: 'user' } };
    agent.inbox.nextStep.push(message); insert(message);
    agent.inbox.nextStep.pop();
    agent.inbox.nextTurn.push(message);
    assert.equal((await collect(active)).at(-1).type, 'finish');
    assert.equal((await transcript()).some(row => row.method === 'session/cancel'), false);
    assert.deepEqual(agent.inbox.nextStep, [old]);
    assert.deepEqual(agent.inbox.nextTurn, [message]);
  }, ctx, { trace: true });
});

test('declared but inactive MCP tools do not block a host next-step steer', fakeCliTest, async () => {
  const listeners = new Map();
  const agent = { session: { id: 'test-session' }, inbox: { nextStep: [] } };
  const tool = { name: 'eligible', description: 'Fixture tool', parameters: { type: 'object' } };
  const toolStep = { agent, declarations: [tool], declares: definition => definition === tool };
  const services = {
    agents: { get: id => id === agent.session.id ? agent : undefined },
    tools: { get: name => name === tool.name ? tool : undefined },
  };
  const ctx = {
    get: name => services[name],
    on(event, listener) { listeners.set(event, listener); return () => listeners.delete(event); },
  };
  await withPeer(`if (method === 'initialize') {
    respond({ protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } });
    continue;
  }
  if (method === 'session/prompt') {
    chunk('message', 'visible');
    setTimeout(() => respond({ stopReason: 'end_turn' }), 2000);
  }`, async ({ stream }) => {
    const controller = new AbortController();
    await listeners.get('system-prompt/assemble')?.({}, {
      agent, session: agent.session, signal: controller.signal, modelSelection: { provider }, toolStep,
    }, async () => ({}));
    const active = stream('first', { signal: controller.signal, tools: [tool] });
    assert.equal((await active.next()).value.type, 'block-start');
    assert.equal((await active.next()).value.text, 'visible');
    const followUp = { id: 'inbox-tools', source: { kind: 'user' } };
    agent.inbox.nextStep.push(followUp);
    listeners.get('agent/inbox/inserted')?.({ agent, message: followUp });
    assert.deepEqual((await collect(active)).at(-1), { type: 'finish', reason: { kind: 'stop' } });
    assert.deepEqual(agent.inbox.nextStep, [followUp]);
    assert.equal(controller.signal.aborted, false);
  }, ctx);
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
  let inserted;
  const agent = { session: { id: 'test-session' }, inbox: { nextStep: [] } };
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
    on(event, listener) {
      if (event === 'system-prompt/assemble') assemble = listener;
      if (event === 'agent/inbox/inserted') inserted = listener;
      return () => {
        if (event === 'system-prompt/assemble') assemble = undefined;
        if (event === 'agent/inbox/inserted') inserted = undefined;
      };
    },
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
    const guidance = params.prompt[0]?.text;
    if (!guidance?.includes('MCP server ' + memo.server.name) ||
        !guidance.includes('Do not use built-in tools') ||
        params.prompt.at(-1)?.text !== 'test') throw new Error('Missing tool guidance');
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
    // ACP completion patches may omit the name and all but the call identity.
    update('tool_call_update', { toolCallId: memo.call.toolCallId, status: 'completed' });
    chunk('message', value.content[0].text + ':' + process.pid);
    setTimeout(() => send({ id: memo.promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } } }), 120);
  }`, async ({ stream }) => {
    const signal = new AbortController().signal;
    await assemble({}, { agent, scope: agent, session: agent.session, signal,
      modelSelection: { provider }, toolStep }, async () => ({}));
    const active = stream('test', { signal, tools: [tool] });
    const first = (await active.next()).value;
    const delta = (await active.next()).value;
    assert.equal(delta.type, 'text-delta');
    const followUp = { id: 'after-tool', source: { kind: 'user' } };
    agent.inbox.nextStep.push(followUp);
    inserted?.({ agent, message: followUp });
    const events = [first, delta, ...await collect(active)];
    assert.deepEqual(events.map(event => event.type), ['block-start', 'text-delta', 'block-end', 'usage', 'finish']);
    assert.match(events[1].text, /^local result:[1-9][0-9]*$/);
    assert.deepEqual(events[3].usage, { inputTokens: 1, outputTokens: 1, totalTokens: 2 });
    assert.deepEqual(events.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    assert.deepEqual(agent.inbox.nextStep, [followUp]);
    assert.throws(() => process.kill(Number(events[1].text.split(':')[1]), 0), { code: 'ESRCH' });
    assert.equal(batches.length, 1);
    assert.equal(batches[0].toolStep, toolStep);
    assert.equal(batches[0].calls[0].arguments, '{"n":1}');
  }, ctx);
});

test('model can correct a host tool error and use another authorized tool in the same turn', fakeCliTest, async () => {
  let assemble;
  const agent = { session: { id: 'test-session' } };
  const tools = ['first', 'second'].map(name => ({ name, description: `Fixture ${name}`,
    parameters: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] } }));
  const toolStep = { agent, declarations: tools, declares: definition => tools.includes(definition) };
  const calls = [];
  const services = {
    agents: { get: id => id === agent.session.id ? agent : undefined,
      withInitiator(owner, run) { assert.equal(owner, agent); return run(); } },
    tools: { get: (name, owner) => owner === agent ? tools.find(tool => tool.name === name) : undefined,
      async execute(input) {
        calls.push(input.calls[0].name);
        const result = input.calls[0].name === 'first'
          ? { isError: true, content: [{ type: 'text', text: 'Missing parameter: n; try second with n=2.' }],
            error: { stack: 'SECRET_INTERNAL_STACK' }, metadata: { token: 'SECRET_INTERNAL_TOKEN' } }
          : { isError: false, content: [{ type: 'text', text: 'second succeeded' }] };
        return { results: [{ callId: input.calls[0].id, result }] };
      } },
  };
  const ctx = { on(event, listener) {
    if (event === 'system-prompt/assemble') assemble = listener;
    return () => { if (event === 'system-prompt/assemble') assemble = undefined; };
  }, get: name => services[name] };
  await withPeer(`async function requestMcp(name, args) {
    const server = memo.server;
    const reply = await fetch(server.url, { method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json', ...Object.fromEntries(server.headers.map(h => [h.name, h.value])) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    return (await reply.json()).result;
  }
  function ask(index) {
    const name = 'mcp_' + memo.server.name + '_' + (index ? 'second' : 'first');
    const args = { n: index + 1 };
    const call = { toolCallId: 'recovery-' + index, name, args, rawInput: args, status: 'pending' };
    update('tool_call', call);
    send({ id: 'permission-' + index, method: 'session/request_permission', params: { sessionId,
      toolCall: call, options: [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'always', kind: 'allow_always' }] } });
  }
  if (method === 'initialize') {
    respond({ protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } });
    continue;
  }
  if (method === 'session/new') {
    [memo.server] = params.mcpServers;
    respond({ sessionId, configOptions: config() });
    continue;
  }
  if (method === 'session/prompt') { memo.promptId = id; ask(0); continue; }
  if (id === 'permission-0') {
    if (result?.outcome?.optionId !== 'once') throw new Error('First call not authorized once');
    const value = await requestMcp('first', { n: 1 });
    if (value.isError !== true || value.content?.[0]?.text !== 'Missing parameter: n; try second with n=2.' ||
        JSON.stringify(value).includes('SECRET_INTERNAL') || 'error' in value || 'metadata' in value)
      throw new Error('Error was not safely projected');
    if (!(await requestMcp('first', { n: 1 })).isError || !(await requestMcp('unknown', {})).isError ||
        !(await requestMcp('second', { n: 2 })).isError) throw new Error('Unauthorized call succeeded');
    update('tool_call_update', { toolCallId: 'recovery-0', status: 'failed' });
    ask(1);
    continue;
  }
  if (id === 'permission-1') {
    if (result?.outcome?.optionId !== 'once') throw new Error('Second call not authorized once');
    const value = await requestMcp('second', { n: 2 });
    if (value?.content?.[0]?.text !== 'second succeeded' || (await requestMcp('second', { n: 2 })).isError !== true)
      throw new Error('Second call failed or reused permission');
    update('tool_call_update', { toolCallId: 'recovery-1', status: 'completed' });
    chunk('message', 'recovered:' + value.content[0].text);
    send({ id: memo.promptId, result: { stopReason: 'end_turn' } });
    continue;
  }`, async ({ stream }) => {
    const signal = new AbortController().signal;
    await assemble({}, { agent, scope: agent, session: agent.session, signal,
      modelSelection: { provider }, toolStep }, async () => ({}));
    const events = await collect(stream('test', { signal, tools }));
    assert.deepEqual(calls, ['first', 'second'], 'host executes each authorized call only once');
    assert.equal(events.find(event => event.type === 'text-delta')?.text, 'recovered:second succeeded');
    assert.deepEqual(events.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  }, ctx);
});

test('requires the CLI to confirm an explicit model change before prompting', fakeCliTest, async () => {
  await withPeer(`if (method === 'session/set_config_option') {
    respond({});
    continue;
  }
  if (method === 'session/prompt') respond({ stopReason: 'end_turn' });`, async ({ stream, adapter }) => {
    assert.equal((await adapter.resolveModel(provider, 'fake-pro')).reasoning, undefined,
      'an unconfirmed probe must not copy the default model’s efforts');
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

test('probes each advertised model in one unprompted session and keeps successful rows after a failure', fakeCliTest, async () => {
  await withPeer(`
    if (method === 'initialize') {
      respond({ protocolVersion: 1, agentCapabilities: {},
        agentInfo: { name: 'fake-peer', version: '1.2.3+' + process.pid,
          title: 'Fake ACP Peer', token: 'fixture-sensitive-field' } });
      continue;
    }
    const catalogConfig = () => {
      const options = config();
      options[0].options[0].options.splice(1, 0,
        { value: 'fake-broken', name: 'Broken' }, { value: 'fake-plain', name: 'Plain' });
      options[0].options[0].options.at(-1).name = 'Pro ' + process.pid;
      if (model === 'fake-plain') options.pop();
      if (model === 'fake-pro') options[1].options = [
        { value: 'careful', name: 'Careful' }, { value: 'vendor/deep-v2', name: 'Deep v2' },
        { value: 'not a selector', name: 'Invalid' }, { value: 'bad' + String.fromCharCode(0), name: 'Invalid' },
      ];
      return options;
    };
    if (method === 'session/new') {
      respond({ sessionId, configOptions: catalogConfig() });
      continue;
    }
    if (method === 'session/set_config_option' && params.configId === 'model') {
      if (params.value === 'fake-broken') {
        const options = catalogConfig();
        options[0].currentValue = params.value;
        update('config_option_update', { configOptions: options });
        send({ id, error: { code: -32000, message: 'Not selectable' } });
      } else {
        model = params.value;
        effort = model === 'fake-pro' ? 'careful' : 'unlisted-default';
        respond({ configOptions: catalogConfig() });
      }
      continue;
    }
    if (method === 'session/set_config_option' && params.configId === 'thought_level') {
      effort = params.value;
      respond({ configOptions: catalogConfig() });
      continue;
    }
    if (method === 'session/prompt') { chunk('message', effort); respond({ stopReason: 'end_turn' }); }
  `, async ({ adapter, stream, transcript }) => {
    const models = await adapter.listModels();
    assert.deepEqual(models.map(({ id, reasoning }) => [id, reasoning?.efforts]), [
      ['fake-fast', [{ id: 'low', name: 'Low' }]], ['fake-broken', undefined], ['fake-plain', undefined],
      ['fake-pro', [{ id: 'careful', name: 'Careful' }, { id: 'vendor/deep-v2', name: 'Deep v2' }]],
    ]);
    assert.ok(!Object.hasOwn(models.at(-1).reasoning, 'defaultEffort'));
    const first = await transcript();
    assert.equal(new Set(first.map(row => row.pid)).size, 1);
    assert.equal(first.filter(row => row.method === 'initialize').length, 1);
    const opens = first.filter(row => row.method === 'session/new');
    assert.equal(opens.length, 1);
    assert.equal(opens[0].mcpCount, 0);
    assert.equal(opens[0].toolCount, 0);
    const setters = first.filter(row => row.method === 'session/set_config_option');
    assert.deepEqual(setters.map(row => row.value).sort(), ['fake-broken', 'fake-plain', 'fake-pro']);
    assert.ok(setters.every(row => row.sessionId === 'fake-session' && row.configId === 'model'));
    assert.ok(first.every(({ method }) => ['initialize', 'session/new', 'session/set_config_option'].includes(method)));

    assert.deepEqual(await adapter.listModels(), models);
    assert.deepEqual(await adapter.resolveModel(provider, 'fake-pro'), models.at(-1));
    assert.deepEqual(await transcript(), first);
    const { models: refreshed, agentInfo } = await adapter.refreshCatalogStatus();
    const rows = await transcript();
    const sessions = rows.filter(row => row.method === 'session/new');
    assert.equal(sessions.length, 2);
    assert.equal(rows.filter(row => row.method === 'initialize').length, 2);
    assert.deepEqual(agentInfo, { name: 'fake-peer', version: `1.2.3+${sessions[1].pid}` });
    assert.equal(models.at(-1).name, `Pro ${sessions[0].pid}`);
    assert.equal(refreshed.at(-1).name, `Pro ${sessions[1].pid}`);
    assert.notEqual(refreshed.at(-1).name, models.at(-1).name);
    assert.deepEqual(await adapter.listModels(), refreshed);
    const selected = await collect(stream('test', { model: 'fake-pro', reasoningEffort: 'vendor/deep-v2' }));
    assert.equal(selected.find(event => event.type === 'text-delta').text, 'vendor/deep-v2');
  }, {}, { trace: true });
});

test('keeps a legacy ACP catalog without effort metadata and still selects its models', fakeCliTest, async () => {
  await withPeer(`
    if (method === 'session/new') {
      respond({ sessionId, models: { currentModelId: model, availableModels: [
        { modelId: 'fake-fast', name: 'Fake Fast' }, { modelId: 'fake-pro', name: 'Fake Pro' },
      ] } });
      continue;
    }
    if (method === 'session/set_model') { model = params.modelId; respond({}); }
    if (method === 'session/prompt') { chunk('message', model); respond({ stopReason: 'end_turn' }); }
  `, async ({ adapter, stream }) => {
    const { models, agentInfo } = await adapter.refreshCatalogStatus();
    assert.equal(agentInfo, undefined);
    assert.deepEqual(models.map(row => [row.id, row.reasoning]), [['fake-fast', undefined], ['fake-pro', undefined]]);
    const selected = await collect(stream('test', { model: 'fake-pro' }));
    assert.equal(selected.find(event => event.type === 'text-delta').text, 'fake-pro');
    await assert.rejects(collect(stream('test', { model: 'fake-pro', reasoningEffort: 'low' })),
      { code: 'AGY_EFFORT_UNAVAILABLE' });
  });
});

test('zero catalog TTL and custom idle timeout apply to the configured binary with no mode override', fakeCliTest, async () => {
  await withPeer('', async ({ adapter, stream, transcript }) => {
    const [catalog, pro] = await Promise.all([adapter.listModels(), adapter.resolveModel(provider, 'fake-pro')]);
    assert.deepEqual(pro, catalog[1]);
    assert.equal((await transcript()).filter(row => row.method === 'session/new').length, 1);
    assert.deepEqual(await adapter.listModels(), catalog);
    assert.equal((await transcript()).filter(row => row.method === 'session/new').length, 2);
    await assert.rejects(collect(stream()), { code: 'TIMEOUT' });
    const rows = await transcript();
    for (const { argCount, flags, privacyArgs } of rows.filter(row => row.method === 'initialize')) {
      assert.equal(argCount, 6);
      assert.deepEqual(flags, ['acp', '--stdio', '--disable-telemetry', '--sandbox']);
      assert.deepEqual(privacyArgs, ['--override_user_agent_name', 'antigravity/hub']);
    }
    assert.equal(rows.filter(({ method }) => method === 'session/prompt').length, 1);
    assert.ok(rows.every(({ method, configId }) => method !== 'session/set_mode' && configId !== 'mode'));
  }, {}, { trace: true, catalogTtlMs: 0, idleTimeoutMs: 60 });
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
    assert.deepEqual(pro.reasoning.efforts.map(row => row.id), ['max', 'high']);
    assert.deepEqual(fast.reasoning.efforts.map(row => row.id), ['low']);
    catalog[1].name = 'changed';
    fast.reasoning.efforts[0].id = 'changed';
    assert.equal((await adapter.listModels())[1].name, 'Fake Pro');
    assert.equal((await adapter.resolveModel(provider, 'fake-fast')).reasoning.efforts[0].id, 'low');
  });
});

test('limits active processes to eight by default and at most, or to a lower configured cap', fakeCliTest, async () => {
  for (const [config, limit] of [[{}, 8], [{ maxProcesses: 9 }, 8], [{ maxProcesses: 1 }, 1]]) {
    await withPeer(`if (method === 'session/prompt') {
      chunk('message', 'ready');
      if (params.prompt[0].text !== 'stall') respond({ stopReason: 'end_turn' });
    }`, async ({ adapter, stream }) => {
      await adapter.listModels();
      const active = [];
      try {
        for (let i = 0; i < limit; i++) {
          const iter = stream('stall', { sessionId: `pool-${i}` })[Symbol.asyncIterator]();
          active.push(iter);
          assert.equal((await iter.next()).value.type, 'block-start');
        }
        await assert.rejects(collect(stream('overflow')), { code: 'AGY_POOL_BUSY' });
      } finally {
        await Promise.all(active.map(iter => iter.return()));
      }
    }, {}, { idleTimeoutMs: 30_000, ...config });
  }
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

test('reuses idle text sessions on explicit effort changes and restores initial effort', fakeCliTest, async () => {
  await withPeer(`if (method === 'session/set_config_option') memo.sets = (memo.sets ?? 0) + 1;
  if (method === 'session/prompt') {
    memo.prompts = (memo.prompts ?? 0) + 1;
    chunk('message', JSON.stringify({ pid: process.pid, prompts: memo.prompts, sets: memo.sets ?? 0, model, effort }));
    respond({ stopReason: 'end_turn' });
  }`, async ({ adapter }) => {
    const send = async (messages, overrides, sessionId = 'reuse') => JSON.parse((await collect(adapter.stream({
      provider, model: 'fake-pro', sessionId, messages, ...overrides,
    }))).find(e => e.type === 'text-delta').text);
    const next = (h, s) => [...h, message('assistant', JSON.stringify(s)), user()];
    const rebuilt = (prev, cur) => { assert.notEqual(cur.pid, prev.pid); assert.equal(cur.prompts, 1); };

    const h1 = [user()];
    const s1 = await send(h1);
    assert.deepEqual({ prompts: s1.prompts, model: s1.model, effort: s1.effort }, { prompts: 1, model: 'fake-pro', effort: 'high' });
    const h2 = next(h1, s1);
    const s2 = await send(h2); // undefined -> undefined (no RPC)
    assert.deepEqual(s2, { ...s1, prompts: 2 });
    const h3 = next(h2, s2);
    const s3 = await send(h3, { reasoningEffort: 'max' }); // undefined -> explicit
    assert.deepEqual(s3, { pid: s1.pid, prompts: 3, sets: s1.sets + 1, model: 'fake-pro', effort: 'max' });
    const h4 = next(h3, s3);
    const s4 = await send(h4); // explicit -> undefined (restores high)
    assert.deepEqual(s4, { pid: s1.pid, prompts: 4, sets: s3.sets + 1, model: 'fake-pro', effort: 'high' });
    const h5 = next(h4, s4);
    const s5 = await send(h5, { reasoningEffort: 'high' }); // already at initial (no RPC)
    assert.deepEqual(s5, { ...s4, prompts: 5 });
    const h6 = next(h5, s5);
    const s6 = await send(h6); // same value high -> undefined (no RPC)
    assert.deepEqual(s6, { ...s5, prompts: 6 });

    // '' and null are not treated as default: they close the parked session and fail selection.
    await assert.rejects(send(next(h6, s6), { reasoningEffort: '' }), { code: 'AGY_EFFORT_UNAVAILABLE' });
    assert.throws(() => process.kill(s6.pid, 0), { code: 'ESRCH' });
    const s7 = await send(next(h6, s6));
    rebuilt(s6, s7);
    await assert.rejects(send(next(next(h6, s6), s7), { reasoningEffort: null }), { code: 'AGY_EFFORT_UNAVAILABLE' });
    assert.throws(() => process.kill(s7.pid, 0), { code: 'ESRCH' });
    const s8 = await send(next(next(h6, s6), s7));
    rebuilt(s7, s8);
    const hAux = next(next(next(h6, s6), s7), s8);
    rebuilt(s8, await send(hAux, { reasoningEffort: 'max', purpose: 'aux' }));
    const hFork = [...h6, message('assistant', 'edited'), user()];
    const sFork = await send(hFork, { reasoningEffort: 'max' });
    rebuilt(s8, sFork);
    const hModel = next(hFork, sFork);
    const sModel = await send(hModel, { model: 'fake-fast', reasoningEffort: 'low' });
    rebuilt(sFork, sModel);
    rebuilt(sModel, await send(next(hModel, sModel), { model: 'fake-fast', reasoningEffort: 'low', toolHistory: 'none' }));

    // First turn explicit -> second turn undefined restores CLI-reported initial effort.
    const e1 = await send([user()], { reasoningEffort: 'max' }, 'explicit-first');
    assert.deepEqual({ model: e1.model, effort: e1.effort }, { model: 'fake-pro', effort: 'max' });
    const e2 = await send(next([user()], e1), {}, 'explicit-first');
    assert.deepEqual(e2, { pid: e1.pid, prompts: 2, sets: e1.sets + 1, model: 'fake-pro', effort: 'high' });
  });
});

test('guards explicit effort failures and cold-restarts safely when restore cannot be confirmed', fakeCliTest, async () => {
  await withPeer(`if (method === 'session/set_config_option' && params.configId === 'thought_level' && memo.prompts) {
    if (memo.mode === 'reject' || (memo.mode === 'restore-reject' && params.value === 'high')) { respond({}); continue; }
    if (memo.mode === 'restore-rpc-error' && params.value === 'high') { send({ id, error: { code: -32000, message: 'denied' } }); continue; }
    if (memo.mode === 'restore-transport' && params.value === 'high') process.exit(1);
    effort = params.value;
    const options = config();
    if (memo.mode === 'mismatch' || (memo.mode === 'restore-mismatch' && params.value === 'high')) options[0].currentValue = 'fake-fast';
    if (memo.mode === 'restore-drop' && params.value === 'max') options[1].options = [{ value: 'max', name: 'Max' }];
    const omitModel = memo.mode === 'nomodel' || (memo.mode === 'restore-nomodel' && params.value === 'high');
    respond({ configOptions: omitModel ? [options[1]] : options });
    continue;
  }
  if (method === 'session/prompt') {
    memo.mode = params.prompt.at(-1)?.text;
    memo.prompts = (memo.prompts ?? 0) + 1;
    chunk('message', JSON.stringify({ pid: process.pid, prompts: memo.prompts, model, effort }));
    respond({ stopReason: 'end_turn' });
  }`, async ({ adapter }) => {
    const send = async (messages, overrides, sessionId = 'effort-guard') => JSON.parse((await collect(adapter.stream({
      provider, model: 'fake-pro', sessionId, messages, ...overrides,
    }))).find(e => e.type === 'text-delta').text);
    const next = (h, s) => [...h, message('assistant', JSON.stringify(s)), user('next')];

    for (const mode of ['reject', 'mismatch']) {
      const h1 = [user(mode)];
      const first = await send(h1, { reasoningEffort: 'high' });
      const h2 = next(h1, first);
      await assert.rejects(send(h2, { reasoningEffort: 'max' }), { code: 'AGY_CONFIG_REJECTED' });
      assert.throws(() => process.kill(first.pid, 0), { code: 'ESRCH' });
      const after = await send(h2, { reasoningEffort: 'high' });
      assert.notEqual(after.pid, first.pid);
      assert.equal(after.prompts, 1);
    }

    const hNoModel = [user('nomodel')];
    const n1 = await send(hNoModel, { reasoningEffort: 'high' });
    assert.deepEqual(await send(next(hNoModel, n1), { reasoningEffort: 'max' }),
      { pid: n1.pid, prompts: 2, model: 'fake-pro', effort: 'max' });

    for (const mode of ['restore-reject', 'restore-rpc-error', 'restore-mismatch', 'restore-nomodel']) {
      const h1 = [user(mode)];
      const r1 = await send(h1, { reasoningEffort: 'max' }, mode);
      const r2 = await send(next(h1, r1), {}, mode);
      assert.throws(() => process.kill(r1.pid, 0), { code: 'ESRCH' });
      assert.notEqual(r2.pid, r1.pid);
      assert.deepEqual({ prompts: r2.prompts, model: r2.model, effort: r2.effort }, { prompts: 1, model: 'fake-pro', effort: 'high' });
    }

    const hd1 = [user('restore-drop')];
    const d1 = await send(hd1, {}, 'restore-drop');
    const hd2 = [...hd1, message('assistant', JSON.stringify(d1)), user('restore-drop')];
    const d2 = await send(hd2, { reasoningEffort: 'max' }, 'restore-drop');
    assert.equal(d2.pid, d1.pid);
    const d3 = await send(next(hd2, d2), {}, 'restore-drop');
    assert.throws(() => process.kill(d1.pid, 0), { code: 'ESRCH' });
    assert.notEqual(d3.pid, d1.pid);
    assert.deepEqual({ prompts: d3.prompts, model: d3.model, effort: d3.effort }, { prompts: 1, model: 'fake-pro', effort: 'high' });

    const hTx = [user('restore-transport')];
    const t1 = await send(hTx, { reasoningEffort: 'max' }, 'restore-transport');
    await assert.rejects(send(next(hTx, t1), {}, 'restore-transport'), { code: 'TRANSPORT' });
  });
});

test('conversation model and effort changes cannot overwrite or publish a catalog snapshot', fakeCliTest, async () => {
  const events = [];
  const ctx = { emit(event, name) { events.push([event, name]); } };
  await withPeer(`if (method === 'session/set_config_option') {
    memo.sets = (memo.sets ?? 0) + 1;
    if (params.configId === 'thought_level') {
      effort = params.value;
      const options = config();
      options[1].options.push({ value: 'xhigh', name: 'Extra high' });
      respond({ configOptions: options });
      continue;
    }
  }
  if (method === 'session/prompt') { chunk('message', memo.sets + ':' + effort); respond({ stopReason: 'end_turn' }); }`,
  async ({ adapter, stream }) => {
    const initial = await adapter.listModels();
    assert.deepEqual(initial[0].reasoning.efforts.map(e => e.id), ['low']);
    assert.deepEqual(initial[1].reasoning.efforts.map(e => e.id), ['max', 'high']);
    assert.ok(!Object.hasOwn(initial[1].reasoning, 'defaultEffort'));
    assert.deepEqual(events, []);

    const first = await collect(stream('hi', { model: 'fake-pro' }));
    assert.equal(first.find(e => e.type === 'text-delta').text, '1:high');
    assert.deepEqual(first.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    const explicit = await collect(stream('again', { sessionId: 'explicit', model: 'fake-pro', reasoningEffort: 'max' }));
    assert.equal(explicit.find(e => e.type === 'text-delta').text, '2:max');
    assert.deepEqual(await adapter.resolveModel(provider, 'fake-pro'), initial[1]);
    assert.deepEqual(await adapter.refreshCatalog(), initial);
    assert.deepEqual(events, []);
  }, ctx);

  await withPeer(`if (method === 'initialize') {
    respond({ protocolVersion: 1, agentCapabilities: {},
      agentInfo: { name: 'fake-peer', version: '/fixture/private/not-a-version' } });
    continue;
  }
  if (method === 'session/new') {
    respond({ sessionId, models: { currentModelId: 'm1', availableModels: [{ modelId: 'm1', name: 'M1' }, { modelId: 'm2', name: 'M2' }] },
      configOptions: [{ id: 'thought_level', type: 'select', currentValue: 'low', options: [{ value: 'low', name: 'Low' }] }] });
    continue;
  }
  if (method === 'session/set_model') { respond({}); continue; }
  if (method === 'session/prompt') respond({ stopReason: 'end_turn' });`, async ({ adapter, stream }) => {
    const { models: initial, agentInfo } = await adapter.refreshCatalogStatus();
    assert.equal(agentInfo, undefined);
    assert.deepEqual(initial[0].reasoning.efforts.map(e => e.id), ['low']);
    assert.deepEqual(await collect(stream('t', { model: 'm2' })), [{ type: 'finish', reason: { kind: 'stop' } }]);
    await assert.rejects(collect(stream('t', { model: 'm2', reasoningEffort: 'low' })),
      { code: 'AGY_EFFORT_UNAVAILABLE' });
    assert.equal((await adapter.resolveModel(provider, 'm2')).reasoning, undefined);
    assert.deepEqual(events, []);
  }, ctx);
});

test('tool turns spawn one isolated warm CLI only with spare capacity', fakeCliTest, async () => {
  for (const maxProcesses of [2, 1]) {
    let assemble;
    const agent = { session: { id: 'test-session' } };
    const tool = { name: 'eligible', description: 'fixture', parameters: { type: 'object' } };
    const toolStep = { agent, declarations: [tool], declares: definition => definition === tool };
    const services = { agents: { get: id => id === agent.session.id ? agent : undefined },
      tools: { get: (name, owner) => name === tool.name && owner === agent ? tool : undefined } };
    const ctx = { on(event, callback) { if (event === 'system-prompt/assemble') assemble = callback; return () => {}; },
      get: name => services[name] };
    await withPeer(`if (method === 'initialize') {
      respond({ protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } });
      continue;
    }
    if (method === 'session/prompt') {
      const hasTools = params.prompt[0]?.text?.startsWith('For this turn, use only tools');
      setTimeout(() => {
        chunk('message', String(process.pid));
        respond({ stopReason: 'end_turn' });
      }, hasTools ? 200 : 0);
      continue;
    }`, async ({ stream, transcript }) => {
      const signal = new AbortController().signal;
      await assemble({}, { agent, session: agent.session, signal, modelSelection: { provider }, toolStep }, async () => ({}));
      const first = await collect(stream('tool', { signal, tools: [tool] }));
      const firstPid = Number(first.find(event => event.type === 'text-delta').text);
      const before = await transcript();
      const spawned = before.filter(row => row.method === 'spawn');
      assert.equal(spawned.length, maxProcesses, 'only a spare slot may launch the warm process');
      assert.equal(spawned[0].pid, firstPid);
      assert.equal(before.filter(row => row.method === 'initialize').length, 1,
        'a warm process must not initialize before a request claims it');
      assert.equal(before.filter(row => row.method === 'session/new').length, 1,
        'a warm process must not open a session before a request claims it');
      const second = await collect(stream('plain', { tools: [] }));
      const secondPid = Number(second.find(event => event.type === 'text-delta').text);
      assert.notEqual(secondPid, firstPid, 'the tool bridge and ACP session must not carry to the next request');
      const rows = await transcript();
      const sessions = rows.filter(row => row.method === 'session/new');
      assert.equal(rows.filter(row => row.method === 'initialize').length, 2,
        'the claimed warm CLI must not initialize twice');
      assert.deepEqual(sessions.map(row => row.mcpCount), [1, 0]);
      assert.equal(new Set(sessions.map(row => row.pid)).size, 2);
      const launched = rows.filter(row => row.method === 'spawn');
      assert.equal(launched.length, 2, 'the second request uses the spare or starts its own CLI');
      assert.equal(launched[1].pid, secondPid);
      if (maxProcesses === 2) assert.equal(spawned[1].pid, secondPid,
        'the second request must claim the already started process');
    }, ctx, { trace: 'spawn', maxProcesses });
  }
});
