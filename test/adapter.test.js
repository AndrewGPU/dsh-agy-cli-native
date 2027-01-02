import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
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
    assert.deepEqual(adapter.imageRequestTarget(provider, options.model, { width: 4096, height: 3072, bytes: 5_000_000 }),
      { width: 2048, height: 2048, maxImageBytes: 2_000_000, imageTargetBytes: 2_000_000 });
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
    const tool = Object.freeze({ name: 'lookup', description: 'prefix only', parameters: Object.freeze({ type: 'object' }) });
    const tools = Object.freeze([tool]);
    const toolHistory = Object.freeze({ marker: 'host-history' });
    const compacted = stats(await run([user('test:stats compact')], { purpose: 'compaction', tools, toolHistory }));
    assert.notEqual(compacted.pid, initial.pid);
    assert.equal(compacted.promptCount, 1);
    assert.equal(compacted.model, 'fake-pro');
    assert.equal(compacted.effort, 'high');
    assert.equal(tools[0], tool);
    assert.equal(toolHistory.marker, 'host-history');
    await assert.rejects(run([...continuation, user('x'.repeat(150_000))]), { code: 'AGY_PROMPT_TOO_LARGE' });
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

test('offloaded images require official helpers and a valid host mapping', fakeCliTest, async () => {
  const ref = { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', bytes: 3, width: 1, height: 1 };
  let reads = 0, maps = 0, renders = 0;
  const ctx = { get(name) {
    if (name === 'attachments') return { imageHostPath() { reads++; return '/private/host'; } };
    if (name === 'fs') return { processPathFromHostPath() { maps++; return undefined; } };
  } };
  const helpers = {
    resolveImageAttachmentAccess(store, map, image) {
      const path = map(store.imageHostPath(image));
      return path && { readonlyPath: path };
    },
    offloadedImageText() { renders++; return 'unexpected'; },
  };
  for (const api of [{}, helpers]) {
    const adapter = createAdapter(class {}, ctx, { binary, idleTimeoutMs: 3000 }, api);
    try {
      for (const attachment of [ref, { ...ref, attachmentId: 'invalid', readonlyPath: '/forged' }]) {
        const events = await collect(adapter.stream({ provider, model: 'fake-fast', messages: [
          { role: 'user', content: [{ type: 'image', offloaded: true, attachment }, { type: 'text', text: 'test:stats' }] },
        ] }));
        assert.equal(events.at(-1).type, 'finish');
      }
    } finally { await adapter.dispose(); }
  }
  assert.deepEqual([reads, maps, renders], [1, 1, 0]);
});

test('mixed image sessions retain the batch boundary and reject a stale mapped hint', fakeCliTest, async () => {
  const ref = { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', bytes: 3, width: 1, height: 1 };
  let mapped = true, imageReads = 0;
  const ctx = { get(name) {
    if (name === 'attachments') return { imageHostPath: () => '/private/host',
      async readImageRequest() { imageReads++; return { data: Uint8Array.of(1, 2, 3), mediaType: 'image/png' }; } };
    if (name === 'fs') return { processPathFromHostPath: () => mapped ? '/workspace/image.png' : undefined };
  } };
  const api = { resolveImageAttachmentAccess(store, map) {
    const readonlyPath = map(store.imageHostPath()); return readonlyPath && { readonlyPath };
  }, offloadedImageText: (_, access) => `mapped ${access.readonlyPath}` };
  const adapter = createAdapter(class {}, ctx, { binary, idleTimeoutMs: 3000 }, api);
  const input = { role: 'user', content: [{ type: 'image', attachment: ref },
    { type: 'image', attachment: ref, offloaded: true }, { type: 'text', text: 'test:stats' }] };
  const say = (messages, reasoningEffort) => collect(adapter.stream({ provider, model: 'fake-fast', sessionId: 'mixed', messages, reasoningEffort }));
  const stats = events => JSON.parse(events.filter(e => e.type === 'text-delta').map(e => e.text).join('').slice(6));
  const replyText = events => events.filter(e => e.type === 'text-delta').map(e => e.text).join('');
  try {
    const events = await say([input]);
    const answer = events.filter(e => e.type === 'text-delta').map(e => e.text).join('');
    const shifted = { ...input, content: [{ type: 'reasoning' }, ...input.content] };
    const history = [shifted, { role: 'assistant', content: [{ type: 'reasoning' }] },
      message('assistant', answer), user('test:stats next')];
    assert.equal((await say(history)).at(-1).type, 'finish');
    assert.equal(imageReads, 1);
    // A fresh session is needed after the second turn's answer is committed.
    const again = await say([user('reset')]);
    assert.equal(again.at(-1).type, 'finish');
    const initial = await say([input]);
    const reply = initial.filter(e => e.type === 'text-delta').map(e => e.text).join('');
    mapped = false;
    const retry = [input, message('assistant', reply), user('test:stats retry')];
    await assert.rejects(say(retry), { code: 'AGY_LOAD_REATTACH_REQUIRED' });
    await assert.rejects(say(retry, 'low'), { code: 'AGY_LOAD_REATTACH_REQUIRED' });
    const readsBeforeRetry = imageReads;
    mapped = true;
    const resumed = await say(retry);
    assert.equal(stats(resumed).pid, stats(initial).pid);
    assert.equal(stats(resumed).promptCount, stats(initial).promptCount + 1);
    assert.equal(stats(resumed).textLength, 'test:stats retry'.length);
    assert.equal(imageReads, readsBeforeRetry);
    const textOnly = { role: 'user', content: [{ type: 'image', attachment: ref, offloaded: true },
      { type: 'text', text: 'test:stats' }] };
    const textFirst = await say([textOnly]);
    mapped = false;
    const newImage = { role: 'user', content: [{ type: 'image', attachment: ref }] };
    const cold = await say([textOnly, message('assistant', replyText(textFirst)), newImage, user('test:stats next')]);
    assert.notEqual(stats(cold).pid, stats(textFirst).pid);
    assert.equal(imageReads, readsBeforeRetry + 1);
  } finally { await adapter.dispose(); }
});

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
  } else if (method === 'session/new' || method === 'session/resume' || method === 'session/load') {
    const enabledTools = params?._meta?.antigravity?.enabledTools;
    row.mcpCount = Array.isArray(params?.mcpServers) ? params.mcpServers.length : undefined;
    row.toolCount = Array.isArray(enabledTools) ? enabledTools.length : undefined;
  } else if (method === 'session/prompt') {
    row.prompt = params?.prompt;
  } else if (method === 'session/set_config_option') {
    row.configId = params?.configId;
    ({ value: row.value, sessionId: row.sessionId } = params);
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
    const settings = { binary: executable, idleTimeoutMs: 3000, ...config };
    adapter = createAdapter(class {}, ctx, settings);
    const stream = (text = 'test', overrides) => adapter.stream({
      provider, model: 'fake-fast', sessionId: 'test-session', messages: [user(text)], ...overrides,
    });
    const transcript = async () => (await readFile(tracePath, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
    await run({ adapter, stream, transcript, settings });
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

test('rejects assistant images without success, replay, or payload leakage', fakeCliTest, async () => {
  const secret = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
  await withPeer(`if (method === 'session/prompt') {
    const scenario = params.prompt.at(-1).text;
    const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    if (scenario === 'mixed' || scenario === 'cancelled') chunk('message', 'before');
    update('agent_message_chunk', { content: { type: 'image', mimeType: 'image/png', data: ${JSON.stringify(secret)} } });
    if (scenario === 'mixed') chunk('message', 'after');
    respond({ stopReason: scenario === 'cancelled' ? 'cancelled' : 'end_turn', usage });
  }`, async ({ stream, transcript }) => {
    const cases = [
      ['image-only', 'AGY_UNSUPPORTED_IMAGE_OUTPUT'],
      ['mixed', 'AGY_UNSUPPORTED_IMAGE_OUTPUT'],
      ['cancelled', 'ABORTED'],
    ];
    for (const [scenario, code] of cases) {
      const events = [];
      let rejection;
      const pending = (async () => {
        for await (const event of stream(scenario)) events.push(event);
      })().catch(error => { rejection = error; throw error; });
      await assert.rejects(pending, { code });
      assert.ok(events.some(event => event.type === 'usage'));
      assert.ok(!events.some(event => event.type === 'finish' || event.type === 'error'));
      assert.ok(!JSON.stringify(events).includes(secret));
      assert.ok(!String(rejection).includes(secret));
      if (scenario === 'mixed') assert.deepEqual(events.filter(event => event.type === 'text-delta').map(event => event.text), ['before', 'after']);
      assert.equal(rejection?.message, code === 'ABORTED'
        ? 'Antigravity CLI request was cancelled.'
        : 'Antigravity CLI returned an assistant image that this adapter cannot preserve.');
    }
    assert.equal((await transcript()).filter(row => row.method === 'session/prompt').length, 3);
  }, {}, { trace: true });
});

test('remembers validated usage_update context capacity without emitting billing usage', fakeCliTest, async () => {
  await withPeer(`if (method === 'session/prompt') {
    chunk('message', 'ok');
    update('usage_update', { used: -1, size: 99999 });
    update('usage_update', { used: 1, size: 0 });
    update('usage_update', { used: 5, size: 4 });
    update('usage_update', { used: 1.5, size: 99999 });
    update('usage_update', { used: 1, size: 99999.5 });
    update('usage_update', { used: 12345, size: 23456 });
    respond({ stopReason: 'end_turn', usage: { inputTokens: 2303, outputTokens: 26, cachedReadTokens: 9562,
      cachedWriteTokens: 0, thoughtTokens: 24, totalTokens: 11891 } });
  }`, async ({ adapter, stream, settings }) => {
    assert.equal((await adapter.resolveModel(provider, 'fake-fast')).context.contextWindow, 131072);
    const events = await collect(stream());
    assert.deepEqual(events.filter(event => event.type === 'usage'), [{
      type: 'usage', usage: { inputTokens: 2303, outputTokens: 26, totalTokens: 11891,
        cacheReadTokens: 9562, cacheWriteTokens: 0, reasoningTokens: 24 },
    }]);
    assert.ok(!JSON.stringify(events).includes('12345'));
    assert.equal((await adapter.resolveModel(provider, 'fake-fast')).context.contextWindow, 23456);
    assert.equal((await adapter.resolveModel(provider, 'fake-pro')).context.contextWindow, 131072);
    const models = await adapter.listModels();
    assert.deepEqual(models.map(row => row.context.contextWindow), [23456, 131072]);
    const { models: refreshed } = await adapter.refreshCatalogStatus();
    assert.deepEqual(refreshed.map(row => row.context.contextWindow), [23456, 131072]);
    const original = settings.binary;
    const capacity = async () => (await adapter.resolveModel(provider, 'fake-fast')).context.contextWindow;
    settings.idleTimeoutMs = 3001;
    assert.equal(await capacity(), 23456, 'unrelated config keeps the same backend capacity');
    const prepared = await adapter.prepareCall(provider, 'fake-fast');
    settings.binary = binary;
    assert.equal(await capacity(), 131072);
    const late = await collect(prepared.stream({ provider, model: 'fake-fast', messages: [user('test:stats')] }));
    assert.ok(late.some(event => event.type === 'usage'), 'old prepared is served by A');
    assert.equal(await capacity(), 131072);
    settings.binary = original;
    assert.equal(await capacity(), 131072);
  });
});

test('dense output keeps its first delta, order and block boundaries', fakeCliTest, async () => {
  await withPeer(`if (method === 'session/prompt') {
    if (memo.prompted) {
      chunk('message', 'continued');
      respond({ stopReason: 'end_turn' });
      continue;
    }
    memo.prompted = true;
    chunk('message', 'first');
    for (let i = 0; i < 512; i++) chunk('message', String(i % 10));
    chunk('thought', 'reason');
    chunk('message', 'last');
    respond({ stopReason: 'end_turn' });
  }`, async ({ stream, transcript }) => {
    const pending = stream();
    const first = await pending.next();
    assert.deepEqual(first.value, { type: 'block-start', index: 0, blockType: 'text' });
    // Let the local peer outpace a paused consumer; only its backlog is batched.
    await new Promise(resolve => setTimeout(resolve, 40));
    const events = [first.value];
    for await (const event of pending) {
      events.push(structuredClone(event));
      if (event.type === 'block-end') event.block.text = 'consumer mutation';
    }
    const deltas = events.filter(event => event.type === 'text-delta');
    const answer = 'first' + Array.from({ length: 512 }, (_, i) => i % 10).join('') + 'last';
    assert.ok(deltas.length < 512, 'a dense backlog should reduce emitted deltas');
    assert.equal(deltas[0].text, 'first');
    assert.equal(deltas.map(event => event.text).join(''), answer);
    assert.deepEqual(events.filter(event => event.type === 'block-start').map(event => event.blockType), ['text', 'reasoning', 'text']);
    assert.deepEqual(events.filter(event => event.type === 'reasoning-delta').map(event => event.text), ['reason']);
    assert.deepEqual(events.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    assert.deepEqual(events.filter(event => event.type === 'block-end').map(event => event.block), [
      { type: 'text', text: answer.slice(0, -4) }, { type: 'reasoning', text: 'reason' }, { type: 'text', text: 'last' },
    ]);
    await collect(stream('ignored', { messages: [user('test'), message('assistant', answer), user('follow')] }));
    const prompts = (await transcript()).filter(row => row.method === 'session/prompt');
    assert.equal(prompts[1].pid, prompts[0].pid);
    assert.deepEqual(prompts[1].prompt, [{ type: 'text', text: 'follow' }]);
  }, {}, { trace: true });
});

test('adapter disposal is idempotent even during listener detachment', async () => {
  let adapter, reentered, newCall, detached = 0, reads = 0;
  const ctx = { on(event) { if (event !== 'workspace/session-stop') return;
    return () => {
      detached++;
      reentered = adapter.dispose();
      newCall = adapter.listModels();
    };
  } };
  adapter = createAdapter(class {}, ctx, () => { reads++; return {}; });
  const disposal = adapter.dispose();
  assert.equal(reentered, disposal);
  assert.equal(detached, 1);
  await assert.rejects(newCall, { code: 'CLOSED' });
  await disposal;
  assert.equal(reads, 0);
  assert.equal(adapter.dispose(), disposal);
});

test('fiber disposal blocks same-stack re-entry without breaking legacy hosts', async () => {
  for (const stopped of [{ signal: AbortSignal.abort() }, { isDisposed: true, isLive: true }]) {
    let reads = 0;
    const fiber = { signal: new AbortController().signal };
    const adapter = createAdapter(class {}, { fiber }, () => {
      reads++;
      return { binary: '' };
    });
    Object.assign(fiber, stopped);
    await assert.rejects(adapter.listModels(), { code: 'ABORTED' });
    assert.equal(reads, 0, 'a disposed fiber must not read config or start work');
    await adapter.dispose();
  }

  for (const ctx of [{}, { get fiber() { throw new Error('legacy host getter'); } }]) {
    let legacyReads = 0;
    const legacy = createAdapter(class {}, ctx, () => {
      legacyReads++;
      return { binary: '' };
    });
    await assert.rejects(legacy.listModels(), { code: 'AGY_INVALID_REQUEST' });
    assert.equal(legacyReads, 1, 'legacy hosts must retain normal config lookup');
    await legacy.dispose();
  }
});

test('fiber signal aborts in-flight prompts and blocks new requests before dispose', fakeCliTest, async () => {
  const lifecycle = new AbortController();
  await withPeer(`if (method === 'session/prompt' && !memo.prompted &&
      params.prompt?.some(part => part.text === 'first')) {
    memo.prompted = true;
    chunk('message', 'first response block');
  } else if (method === 'session/prompt') {
    chunk('message', 'replacement reply');
    respond({ stopReason: 'end_turn' });
  }`, async ({ adapter, stream, transcript, settings }) => {
    const first = stream('first', { sessionId: 'fiber-first' });
    assert.deepEqual(await first.next(), { done: false, value: { type: 'block-start', index: 0, blockType: 'text' } });
    assert.equal((await transcript()).filter(row => row.method === 'session/prompt').length, 1,
      'the first prompt must be sent before fiber cancellation');
    lifecycle.abort();
    await assert.rejects(first.next(), { code: 'ABORTED' });
    await assert.rejects(collect(stream('second', { sessionId: 'fiber-second' })), { code: 'ABORTED' });
    await assert.rejects(adapter.listModels(), { code: 'ABORTED' });
    assert.equal((await transcript()).filter(row => row.method === 'session/prompt').length, 1,
      'fiber cancellation must prevent a new prompt before normal disposal');
    await adapter.dispose();
    const replacementLifecycle = new AbortController();
    const replacement = createAdapter(class {}, { fiber: { signal: replacementLifecycle.signal } }, settings);
    try {
      const events = await collect(replacement.stream({ provider, model: 'fake-fast', sessionId: 'replacement', messages: [user('replacement')] }));
      assert.equal(events.at(-1)?.type, 'finish', 'a replacement adapter must not inherit the old abort');
    } finally {
      await replacement.dispose();
    }
  }, { fiber: { signal: lifecycle.signal } }, { trace: true });
});

test('cold start snapshots nested text and attachment data in shallow-frozen messages', fakeCliTest, async () => {
  await withPeer(`if (method === 'session/prompt') {
    chunk('message', 'reply');
    respond({ stopReason: 'end_turn' });
  }`, async ({ stream, transcript }) => {
    const first = { role: 'user', content: [
      { type: 'text', text: 'original' },
      { type: 'image', attachment: { attachmentId: 'image-one', name: 'original' } },
    ] };
    const messages = Object.freeze([Object.freeze(first)]);
    Object.freeze(first.content);
    const original = structuredClone(first);
    const pending = collect(stream('ignored', { messages }));
    // Cold-start session creation is the first await, after the input snapshot.
    first.content[0].text = 'tampered text';
    first.content[1].attachment.name = 'tampered attachment';
    await pending;
    await collect(stream('ignored', { messages: [original, message('assistant', 'reply'), user('follow')] }));
    const prompts = (await transcript()).filter(row => row.method === 'session/prompt');
    assert.equal(prompts.length, 2);
    assert.deepEqual(prompts[0].prompt, [
      { type: 'text', text: 'original' },
      { type: 'text', text: '[image "original": ACP agent does not accept images]' },
    ]);
    assert.deepEqual(prompts[1].prompt, [{ type: 'text', text: 'follow' }]);
    await collect(stream('ignored', { sessionId: 'context-tail', messages: [
      { role: 'user', content: [
        { type: 'text', text: 'see this' },
        { type: 'image', attachment: { attachmentId: 'current-image', name: 'now' } },
      ] },
      { role: 'user', content: [{ type: 'text', text: '<system-reminder>runtime</system-reminder>' }],
        source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'runtime-context', text: 'section-secret' }] } },
    ] }));
    const tail = (await transcript()).filter(row => row.method === 'session/prompt').at(-1).prompt;
    assert.deepEqual(tail, [
      { type: 'text', text: '[Current user]\nsee this' },
      { type: 'text', text: '[image "now": ACP agent does not accept images]' },
      { type: 'text', text: '\n\n[Host context]\n<system-reminder>runtime</system-reminder>' },
    ]);
  }, {}, { trace: true });
});

test('verified incremental batch keeps new real user images current but never replays cold or answered history', fakeCliTest, async t => {
  const spawn = t.mock.method(ChildProcess.prototype, 'spawn');
  const reads = [], human = content => ({ role: 'user', source: { kind: 'user' }, content });
  const text = value => human([{ type: 'text', text: value }]);
  const image = id => ({ type: 'image', attachment: { attachmentId: id, name: id } });
  const file = id => ({ type: 'file', attachment: { attachmentId: id, name: id, bytes: 3 } });
  const photo = id => human([image(id)]);
  const ctx = { get: name => name === 'attachments' ? {
    readImageRequest({ attachmentId }) { reads.push(attachmentId); return { data: Uint8Array.of(1), mediaType: 'image/png' }; },
    async *readFileStream({ attachmentId }) { reads.push(attachmentId); yield Uint8Array.of(1, 2, 3); },
  } : undefined };
  await withPeer(`if (method === 'initialize') { respond({ protocolVersion: 1, agentCapabilities: {
    promptCapabilities: { image: true, embeddedContext: true } } }); continue; }
  if (method === 'session/prompt') { chunk('message', 'reply'); respond({ stopReason: 'end_turn' }); }`,
  async ({ stream, transcript }) => {
    const old = photo('old'), reply = message('assistant', 'reply');
    const runtime = text => ({ role: 'user', source: { kind: 'runtime-context', form: 'snapshot' },
      content: [{ type: 'text', text }] });
    const messages = [old, reply, photo('new'), runtime('<system-reminder>stale</system-reminder>'),
      runtime('<system-reminder>now</system-reminder>'), text('question')];
    await collect(stream('', { messages: [old] }));
    await collect(stream('', { messages }));
    const idle = spawn.mock.calls.at(-1).this;
    const closed = once(idle, 'close');
    idle.stdin.end();
    await closed;
    await collect(stream('', { sessionId: 'cold', messages }));
    await collect(stream('', { sessionId: 'cold', messages: [...messages, reply, text('next')] }));
    await collect(stream('', { model: 'fake-pro', messages: [...messages, reply, photo('next'), text('last')] }));
    const prompts = (await transcript()).filter(row => row.method === 'session/prompt');
    assert.deepEqual(prompts.map(row => row.prompt.filter(block => block.type === 'image').length), [1, 1, 0, 0, 1]);
    assert.deepEqual(reads, ['old', 'new', 'next'], 'only the verified unsent batch carries current images');
    assert.deepEqual(prompts[1].prompt.filter(block => block.type === 'image'),
      [{ type: 'image', mimeType: 'image/png', data: 'AQ==' }]);
    const secondText = prompts[1].prompt.map(part => part.text ?? '').join('');
    assert.doesNotMatch(secondText, /stale/);
    assert.match(secondText, /now/);
    assert.equal(prompts.length, 5, 'the disconnected parked CLI is replaced with one prompt');
    assert.notEqual(prompts.at(-1).pid, prompts[1].pid);
    assert.match(prompts.at(-1).prompt.map(part => part.text ?? '').join(''), /\[Past assistant\]\nreply/);
    const base = [old, reply];
    await collect(stream('', { sessionId: 'changed', messages: [old] }));
    await collect(stream('', { sessionId: 'changed', model: 'fake-pro', messages: [...base, photo('model'), text('model?')] }));
    await collect(stream('', { sessionId: 'changed', model: 'fake-pro', toolHistory: { changed: true },
      messages: [...base, photo('model'), text('model?'), reply, photo('tools'), text('tools?')] }));
    await collect(stream('', { sessionId: 'changed', model: 'fake-pro', toolHistory: { changed: true },
      messages: [...base, photo('model'), text('model?'), reply, photo('tools'), text('tools?'), reply,
        photo('dev'), text('dev?'), { role: 'developer', content: [{ type: 'tool-addition', toolName: 'lookup' }] }] }));
    const rebuilt = (await transcript()).filter(row => row.method === 'session/prompt').slice(5);
    assert.equal(rebuilt.length, 4);
    assert.equal(new Set(rebuilt.map(row => row.pid)).size, 4, 'settings and trailing updates cold-rebuild without reuse');
    assert.deepEqual(rebuilt.map(row => row.prompt.filter(block => block.type === 'image').length), [1, 1, 1, 1]);
    assert.deepEqual(reads, ['old', 'new', 'next', 'old', 'model', 'tools', 'dev'],
      'each rebuilt request reads only its current image');
    const replayed = rebuilt.map(row => row.prompt.map(part => part.text ?? '').join(''));
    for (const [index, current] of ['model', 'tools', 'dev'].entries()) {
      assert.match(replayed[index + 1], /\[Past assistant\]\nreply/);
      assert.match(replayed[index + 1], /\[image "old": historical attachment; bytes not replayed\]/);
      assert.doesNotMatch(replayed[index + 1],
        new RegExp(`\\[image "${current}": historical attachment; bytes not replayed\\]`));
    }
    assert.match(replayed[2], /\[image "model": historical attachment; bytes not replayed\]/);
    assert.match(replayed[3], /\[image "tools": historical attachment; bytes not replayed\]/);
    assert.match(replayed[3], /tool-addition "lookup"; no ACP tool configuration change/);

    const runtimeSession = 'changed-runtime';
    await collect(stream('', { sessionId: runtimeSession, messages: [old] }));
    await collect(stream('', { sessionId: runtimeSession, model: 'fake-pro', toolHistory: { changed: true },
      messages: [...base, photo('dev-runtime'), text('dev-runtime?'),
        { role: 'developer', content: [{ type: 'tool-addition', toolName: 'lookup' }] },
        runtime('<system-reminder>after-tool-retry</system-reminder>')] }));
    const runtimePrompts = (await transcript()).filter(row => row.method === 'session/prompt').slice(-2);
    assert.equal(runtimePrompts[1].prompt.filter(block => block.type === 'image').length, 1);
    assert.deepEqual(reads.slice(-2), ['old', 'dev-runtime'], 'runtime batch reads only its current image');
    const runtimeText = runtimePrompts[1].prompt.map(part => part.text ?? '').join('');
    assert.match(runtimeText, /\[image "old": historical attachment; bytes not replayed\]/);
    assert.doesNotMatch(runtimeText, /\[image "dev-runtime": historical attachment; bytes not replayed\]/);
    assert.match(runtimeText, /after-tool-retry/);

    // A bare RequestUserInput and its persisted user share verified history; a mixed new tail stays current.
    const bareContent = [image('bare-image'), { type: 'text', text: 'bare question' }];
    await collect(stream('', { sessionId: 'input-form', messages: [{ role: 'user', content: bareContent }] }));
    const persisted = { role: 'user', id: 'persisted-input', source: { kind: 'user' }, content: bareContent };
    const mixedTail = { role: 'user', content: [image('mixed-image'), file('mixed-file'), { type: 'text', text: 'earlier bare' }] };
    const latestTail = { role: 'user', content: [image('latest-image'), { type: 'text', text: 'latest bare' }] };
    const verifiedTail = [persisted, reply, mixedTail, photo('marked-image'), latestTail];
    const beforeTail = reads.length;
    await collect(stream('', { sessionId: 'input-form', messages: verifiedTail }));
    const formPrompts = (await transcript()).filter(row => row.method === 'session/prompt').slice(-2);
    assert.equal(formPrompts[1].pid, formPrompts[0].pid, 'persisted bare input reuses the verified session');
    assert.deepEqual(reads.slice(beforeTail), ['latest-image', 'mixed-image', 'mixed-file', 'marked-image']);
    assert.equal(formPrompts[1].prompt.filter(part => part.type === 'image').length, 3);
    assert.deepEqual(formPrompts[1].prompt.filter(part => part.type === 'resource').map(part => part.resource.uri), ['dsh-attachment:mixed-file']);
    assert.doesNotMatch(formPrompts[1].prompt.map(part => part.text ?? '').join(''), /bare question|historical attachment/);

    await collect(stream('', { sessionId: 'input-form', messages: [
      { ...persisted, content: [{ type: 'text', text: 'changed bare' }] }, reply, mixedTail,
      photo('marked-image'), latestTail, reply, { role: 'user', content: [{ type: 'text', text: 'next' }] },
    ] }));
    const tampered = (await transcript()).filter(row => row.method === 'session/prompt').at(-1);
    assert.notEqual(tampered.pid, formPrompts[1].pid, 'changed persisted input must cold-rebuild');
    assert.match(tampered.prompt.map(part => part.text ?? '').join(''), /\[Past user\]\nchanged bare/);

    const blocked = (extra, id) => ({ role: 'user', ...extra, content: [image(id), { type: 'text', text: id }] });
    const verified = [...messages, reply, photo('next'), text('last'), reply];
    await collect(stream('', { messages: [...verified, blocked({ source: null }, 'bad-source'), photo('current-one')] }));
    await collect(stream('', { messages: [...verified, blocked({ source: null }, 'bad-source'), photo('current-one'), reply,
      blocked({ id: 'would-be-user' }, 'bad-id'), photo('current-two')] }));
    const blockedPrompts = (await transcript()).filter(row => row.method === 'session/prompt').slice(-2);
    assert.deepEqual(reads.slice(-2), ['current-one', 'current-two'],
      'invalid source and id-only input must not activate tail attachments');
    for (const [index, id] of ['bad-source', 'bad-id'].entries()) {
      assert.match(blockedPrompts[index].prompt.map(part => part.text ?? '').join(''),
        new RegExp(`\\[image "${id}": historical attachment; bytes not replayed\\]`));
    }
  }, ctx, { trace: true });
});

test('failed default-effort restoration cannot cold-replay verified binary history', fakeCliTest, async () => {
  const ctx = { get: name => name === 'attachments' ? {
    readImageRequest() { return { data: Uint8Array.of(1), mediaType: 'image/png' }; },
  } : undefined };
  await withPeer(`if (method === 'initialize') { respond({ protocolVersion: 1, agentCapabilities: {
    promptCapabilities: { image: true } } }); continue; }
  if (method === 'session/set_config_option' && params.configId === 'thought_level') {
    effort = params.value;
    const options = config();
    if (memo.prompts >= 2 && params.value === 'high') options[1].currentValue = 'max';
    respond({ configOptions: options }); continue;
  }
  if (method === 'session/prompt') { memo.prompts = (memo.prompts ?? 0) + 1;
    chunk('message', 'reply'); respond({ stopReason: 'end_turn' }); }`,
  async ({ stream, transcript }) => {
    const old = { role: 'user', source: { kind: 'user' }, content: [
      { type: 'image', attachment: { attachmentId: 'old', name: 'old' } },
    ] };
    const reply = message('assistant', 'reply');
    const run = (messages, reasoningEffort) => collect(stream('', {
      model: 'fake-pro', reasoningEffort, sessionId: 'effort-restore-image', messages,
    }));
    await run([old], 'high');
    const h2 = [old, reply, user('next')];
    await run(h2, 'max');
    await assert.rejects(run([...h2, reply, user('follow')]), { code: 'AGY_LOAD_REATTACH_REQUIRED' });
    const rows = await transcript();
    assert.equal(rows.filter(row => row.method === 'session/prompt').length, 2,
      'failed restoration must not submit a cold prompt');
    assert.equal(rows.filter(row => row.method === 'session/new').length, 1,
      'failed restoration must not create a replacement session');
  }, ctx, { trace: true });
});

for (const { name, failure, reused, tool = false, withdraw = false } of [
  { name: 'no-tool EIO', failure: 'EIO', reused: true },
  { name: 'no-tool AbortError', failure: 'AbortError', reused: false },
  { name: 'tool EIO', failure: 'EIO', reused: true, tool: true },
  { name: 'tool withdrawn EIO', failure: 'EIO', reused: false, tool: true, withdraw: true },
]) {
  test(`verified input read failure: ${name}`, fakeCliTest, async () => {
    const host = resumeToolHost(), toolGet = host.services.tools.get, tools = tool ? [host.tool] : undefined;
    const reads = []; let fail = true;
    const attachments = { async readImageRequest({ attachmentId }) {
      reads.push(attachmentId);
      if (attachmentId === 'fresh' && fail) {
        fail = false;
        if (withdraw) host.services.tools.get = () => undefined;
        throw Object.assign(new Error('fixture read failure'),
          failure === 'AbortError' ? { name: 'AbortError' } : { code: 'EIO' });
      }
      return { data: Uint8Array.of(attachmentId === 'old' ? 1 : 2), mediaType: 'image/png' };
    } };
    const baseGet = host.ctx.get; host.ctx.get = key => key === 'attachments' ? attachments : baseGet(key);
    const h = content => ({ role: 'user', source: { kind: 'user' }, content });
    const old = h([{ type: 'image', attachment: { attachmentId: 'old', name: 'old' } },
      { type: 'text', text: 'OLD ' + 'x'.repeat(8192) }]);
    const fresh = h([{ type: 'image', attachment: { attachmentId: 'fresh' } }, { type: 'text', text: 'NEW' }]);
    const messages = [old, message('assistant', 'reply'), fresh];
    await withPeer(`if (method === 'initialize') { respond({ protocolVersion: 1, agentCapabilities: {
      promptCapabilities: { image: true }, sessionCapabilities: { resume: {} }, mcpCapabilities: { http: true } } }); continue; }
    if (method === 'session/resume') {
      const server = params.mcpServers[0], headers = { 'content-type': 'application/json' };
      for (const header of server.headers) headers[header.name] = header.value;
      const listed = await fetch(server.url, { method: 'POST', headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
      if (listed.status !== 200 || (await listed.json()).result?.tools?.[0]?.name !== 'eligible')
        throw new Error('resume tool discovery failed');
      respond({ configOptions: config() }); continue;
    }
    if (method === 'session/prompt') { chunk('message', 'reply'); respond({ stopReason: 'end_turn' }); }`,
    async ({ stream, transcript }) => {
      const run = async messages => {
        const signal = new AbortController().signal;
        await host.bind(signal);
        return collect(stream('', { signal, messages, ...(tools ? { tools } : {}) }));
      };
      await run([old]);
      const before = (await transcript()).filter(row => row.method === 'session/prompt').length;
      await assert.rejects(run(messages), { code: failure === 'AbortError' ? 'ABORTED' : 'AGY_FAILED' });
      assert.equal((await transcript()).filter(row => row.method === 'session/prompt').length, before,
        'failed input must not send a prompt');
      host.services.tools.get = toolGet;
      assert.equal((await run(messages)).find(event => event.type === 'text-delta')?.text, 'reply');
      const rows = await transcript(), prompts = rows.filter(row => row.method === 'session/prompt');
      assert.equal(prompts.length, 2); assert.equal(prompts[1].pid === prompts[0].pid, reused);
      assert.equal(rows.filter(row => row.method === 'session/new').length, reused ? 1 : 2);
      assert.deepEqual(reads, ['old', 'fresh', 'fresh']);
      assert.deepEqual(prompts[1].prompt.filter(part => part.type === 'image'),
        [{ type: 'image', mimeType: 'image/png', data: 'Ag==' }]);
      const text = prompts[1].prompt.map(part => part.text ?? '').join('');
      assert.match(text, /NEW/); assert.equal(text.includes('Only use tools from MCP server '), tool);
      if (reused) assert.doesNotMatch(text, /OLD |\[Past user\]|historical attachment/);
      else assert.match(text, /\[Past user\][\s\S]*OLD /);
    }, host.ctx, { trace: true, maxProcesses: 1 });
  });
}

test('image reader mutation cannot change the committed history digest', fakeCliTest, async () => {
  for (const width of [1440, 1200]) {
    const reads = [];
    const attachments = { readImageRequest(ref) {
      reads.push(ref.attachmentId);
      ref.coordinateSpace.width = 1200;
      return { data: Uint8Array.of(1), mediaType: 'image/png', width: 100, height: 100 };
    } };
    const photo = width => ({ role: 'user', content: [
      { type: 'image', attachment: { attachmentId: 'old', coordinateSpace: { width, height: 900 } } },
      { type: 'text', text: 'alpha' },
    ] });
    await withPeer(`if (method === 'initialize') { respond({ protocolVersion: 1, agentCapabilities: {
      promptCapabilities: { image: true } } }); continue; }
    if (method === 'session/prompt') { chunk('message', 'reply'); respond({ stopReason: 'end_turn' }); }`,
    async ({ stream, transcript }) => {
      await collect(stream('', { messages: [photo(1440)] }));
      await collect(stream('', { messages: [photo(width), message('assistant', 'reply'), user('next')] }));
      const prompts = (await transcript()).filter(row => row.method === 'session/prompt');
      assert.ok(prompts[0].prompt.some(part => part.type === 'image'));
      assert.equal(prompts[1].pid === prompts[0].pid, width === 1440);
      assert.deepEqual(reads, ['old']);
    }, { get: name => name === 'attachments' ? attachments : undefined }, { trace: true });
  }
});

test('tool-less continuation verifies the same captured owner for batch images without reusing tools', fakeCliTest, async () => {
  const host = resumeToolHost();
  const human = content => ({ role: 'user', source: { kind: 'user' }, content });
  const photo = attachmentId => human([{ type: 'image', attachment: { attachmentId, name: attachmentId } }]);
  await withPeer(`if (method === 'initialize') { respond({ protocolVersion: 1, agentCapabilities: {
    promptCapabilities: { image: true }, sessionCapabilities: { resume: {} }, mcpCapabilities: { http: true } } }); continue; }
  if (method === 'session/resume') { respond({ configOptions: config() }); continue; }
  if (method === 'session/prompt') { chunk('message', 'reply'); respond({ stopReason: 'end_turn' }); }`,
  async ({ stream, transcript }) => {
    const old = photo('old'), reply = message('assistant', 'reply');
    const firstSignal = new AbortController().signal;
    await host.bind(firstSignal);
    await collect(stream('', { sessionId: 'test-session', signal: firstSignal,
      tools: [structuredClone(host.tool)], messages: [old] }));
    const secondSignal = new AbortController().signal;
    await host.bind(secondSignal, []);
    await collect(stream('', { sessionId: 'test-session', signal: secondSignal,
      messages: [old, reply, photo('same'), human([{ type: 'text', text: 'follow' }]),
        { role: 'developer', content: [{ type: 'tool-removal', toolName: 'eligible' }] }] }));
    const rows = await transcript();
    const prompts = rows.filter(row => row.method === 'session/prompt');
    assert.equal(rows.filter(row => row.method === 'session/new').length, 2, 'tool removal cold-rebuilds');
    assert.equal(rows.filter(row => row.method === 'session/resume').length, 0);
    assert.notEqual(prompts[0].pid, prompts[1].pid, 'never reuses the old tool session without tools');
    assert.deepEqual(rows.filter(row => row.method === 'session/new').map(row => row.mcpCount), [1, 0],
      'the tool-less continuation starts no new bridge');
    assert.deepEqual(host.reads, ['old', 'same'], 'the same captured owner restores the current batch only');
    assert.equal(prompts[1].prompt.filter(block => block.type === 'image').length, 1);
    const secondText = prompts[1].prompt.map(part => part.text ?? '').join('');
    assert.match(secondText, /\[image "old": historical attachment; bytes not replayed\]/);
    assert.doesNotMatch(secondText, /\[image "same": historical attachment; bytes not replayed\]/);
    assert.match(secondText, /\[Past assistant\]\nreply/);
    assert.match(secondText, /tool-removal "eligible"; no ACP tool configuration change/);
  }, host.ctx, { trace: true });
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

test('next-step input during thinking or output preserves later deltas, usage, and same-process continuation', fakeCliTest, async () => {
  for (const phase of ['thinking', 'output']) {
    const agent = { session: { id: 'test-session' }, inbox: { nextStep: [], nextTurn: [] } };
    const ctx = { get: name => name === 'agents' ? { get: () => agent } : undefined,
      on(event) { assert.notEqual(event, 'agent/inbox/inserted'); return () => {}; } };
    await withPeer(`if (method === 'session/prompt') {
      const text = params.prompt.at(-1).text;
      if (text === 'first') {
        chunk('thought', 'thinking');
        chunk('message', 'visible:');
        setTimeout(() => {
          chunk('message', 'late:' + process.pid);
          respond({ stopReason: 'end_turn', usage: { inputTokens: 9, outputTokens: 4 } });
        }, 80);
      } else {
        if (params.prompt.length !== 1 || text !== 'follow') throw new Error('Expected only incremental follow-up');
        chunk('message', 'continued:' + process.pid);
        respond({ stopReason: 'end_turn' });
      }
    }`, async ({ stream, transcript }) => {
      const active = stream('first');
      const events = [];
      while (true) {
        const event = (await active.next()).value;
        events.push(event);
        if ((phase === 'thinking' && event.type === 'reasoning-delta') ||
            (phase === 'output' && event.type === 'text-delta')) break;
      }
      const queued = { id: `queued-${phase}`, source: { kind: 'user' } };
      const withdrawn = { id: `withdrawn-${phase}`, source: { kind: 'user' } };
      const followUp = { id: phase, source: { kind: 'user' }, content: [{ type: 'text', text: 'follow' }] };
      agent.inbox.nextTurn.push(queued);
      agent.inbox.nextStep.push(withdrawn);
      agent.inbox.nextStep.pop();
      agent.inbox.nextStep.push(followUp);
      events.push(...await collect(active));
      assert.deepEqual(events.filter(event => event.type === 'text-delta').map(event => event.text),
        ['visible:', 'late:' + (await transcript()).find(row => row.method === 'session/prompt').pid]);
      assert.deepEqual(events.find(event => event.type === 'usage')?.usage,
        { inputTokens: 9, outputTokens: 4, totalTokens: 13 });
      assert.deepEqual(events.at(-1), { type: 'finish', reason: { kind: 'stop' } });
      assert.deepEqual(agent.inbox.nextStep, [followUp]);
      assert.deepEqual(agent.inbox.nextTurn, [queued]);
      const firstText = events.filter(event => event.type === 'text-delta').map(event => event.text).join('');
      const second = await collect(stream('follow', { messages: [user('first'), message('assistant', firstText), user('follow')] }));
      const rows = await transcript();
      const prompts = rows.filter(row => row.method === 'session/prompt');
      assert.equal(prompts.length, 2);
      assert.equal(prompts[0].pid, prompts[1].pid);
      assert.equal(rows.filter(row => row.method === 'session/new').length, 1);
      assert.equal(rows.filter(row => row.method === 'session/cancel').length, 0);
      assert.deepEqual(second.filter(event => event.type === 'text-delta').map(event => event.text),
        ['continued:' + prompts[0].pid]);
      assert.deepEqual(agent.inbox.nextStep, [followUp], 'adapter must not consume host inbox');
      assert.deepEqual(agent.inbox.nextTurn, [queued]);
    }, ctx, { trace: true });
  }
});

test('deducts cache from input only when the reported total confirms folded accounting', fakeCliTest, async () => {
  await withPeer(`if (method === 'session/prompt') {
    const cases = { folded: 11891, absent: undefined, inconsistent: 12 };
    chunk('message', 'usage');
    respond({ stopReason: 'end_turn', usage: { inputTokens: 11865, outputTokens: 26, cachedReadTokens: 9562,
      thoughtTokens: 24, totalTokens: cases[params.prompt[0].text] } });
  }`, async ({ stream }) => {
    for (const [variant, inputTokens, totalTokens] of [['folded', 2303, 11891], ['absent', 11865, 21453]]) {
      const events = await collect(stream(variant));
      assert.equal(events.find(event => event.type === 'text-delta')?.text, 'usage');
      assert.deepEqual(events.find(event => event.type === 'usage')?.usage,
        { inputTokens, outputTokens: 26, totalTokens, cacheReadTokens: 9562, reasoningTokens: 24 });
    }
    const inconsistent = await collect(stream('inconsistent'));
    assert.equal(inconsistent.find(event => event.type === 'text-delta')?.text, 'usage');
    assert.deepEqual(inconsistent.filter(event => event.type === 'usage' || event.type === 'finish'),
      [{ type: 'finish', reason: { kind: 'stop' } }]);
  });
});

test('normalizes peer cancellation and rejects unadvertised native tools', fakeCliTest, async () => {
  await withPeer(`if (method === 'session/prompt') {
    const text = params.prompt[0].text;
    if (text === 'cancel' || text === 'canceled' || text === 'turn-limit') {
      chunk('message', 'partial');
      const stopReason = text === 'turn-limit' ? 'max_turn_requests' : text === 'cancel' ? 'cancelled' : 'canceled';
      respond({ stopReason, usage: { inputTokens: 9, outputTokens: 4, cachedReadTokens: 2, totalTokens: 15 } });
    } else {
      update('tool_call', { toolCallId: 'builtin', title: 'Fake native tool' });
      respond({ stopReason: 'end_turn' });
    }
  }`, async ({ stream, transcript }) => {
    const interrupted = async (text, code) => {
      const events = [];
      await assert.rejects((async () => {
        for await (const event of stream(text)) events.push(event);
      })(), code === 'ABORTED' ? { code, name: 'AbortError' } : { code });
      assert.deepEqual(events.map(event => event.type),
        ['block-start', 'text-delta', 'block-end', 'usage']);
      assert.deepEqual(events.at(-1).usage,
        { inputTokens: 9, outputTokens: 4, totalTokens: 15, cacheReadTokens: 2 });
    };
    await interrupted('cancel', 'ABORTED');
    await interrupted('canceled', 'ABORTED');
    await interrupted('turn-limit', 'AGY_TURN_LIMIT');
    assert.equal((await transcript()).filter(row => row.method === 'session/prompt').length, 3);
    await assert.rejects(collect(stream('tool')), { code: 'AGY_NATIVE_TOOL_DENIED' });
    const hostedTools = [{ name: 'fake', description: 'Not a live DSH tool', parameters: { type: 'object' } }];
    await assert.rejects(collect(stream('tool', { tools: hostedTools })), { code: 'AGY_TOOL_CONTEXT_UNAVAILABLE' });
    await assert.rejects(collect(stream('tool', { purpose: 'aux', tools: hostedTools })), { code: 'AGY_TOOL_CONTEXT_UNAVAILABLE' });
    await assert.rejects(collect(stream('tool', { purpose: 'summary', tools: hostedTools })), { code: 'AGY_TOOL_CONTEXT_UNAVAILABLE' });
    await assert.rejects(collect(stream('tool', { purpose: 'compaction', tools: {} })), { code: 'AGY_INVALID_REQUEST' });
    await assert.rejects(collect(stream('tool', { purpose: 'compaction', tools: hostedTools })), { code: 'AGY_NATIVE_TOOL_DENIED' });
    assert.equal(hostedTools[0].name, 'fake');
  }, {}, { trace: true });
});

test('rejects blank, thought-only and refused compaction turns after usage without finishing or resending', fakeCliTest, async () => {
  await withPeer(`if (method === 'session/prompt') {
    const text = params.prompt.at(-1).text;
    if (text === 'blank') {
      chunk('message', ' \\n\\t');
      respond({ stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } });
    } else if (text === 'think') {
      chunk('thought', 'only-thought');
      respond({ stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } });
    } else if (text === 'refuse') respond({ stopReason: 'refusal' });
    else if (text === 'refuse-text') {
      chunk('message', 'I cannot help with that.');
      respond({ stopReason: 'refusal', usage: { inputTokens: 1, outputTokens: 1 } });
    }
    else if (text === 'limit') respond({ stopReason: 'max_tokens' });
    else { chunk('message', '  ' + text + '  '); respond({ stopReason: 'end_turn' }); }
  }`, async ({ stream, transcript }) => {
    const empty = { code: 'AGY_EMPTY_RESPONSE', message: 'Antigravity CLI ended the turn without a visible reply.' };
    for (const [text, blockType] of [['blank', 'text'], ['think', 'reasoning']]) {
      const events = [];
      await assert.rejects((async () => {
        for await (const event of stream(text)) events.push(event);
      })(), empty);
      const block = events.find(event => event.type === 'block-end');
      assert.equal(block?.block.type, blockType);
      if (blockType === 'text') {
        assert.equal(block.block.text.trim(), '');
        assert.ok(block.block.text.length > 0);
      }
      assert.deepEqual(events.find(event => event.type === 'usage')?.usage,
        { inputTokens: 1, outputTokens: 1, totalTokens: 2 });
      assert.equal(events.some(event => event.type === 'finish'), false);
    }
    assert.equal((await transcript()).filter(row => row.method === 'session/prompt').length, 2);
    assert.deepEqual((await collect(stream('refuse'))).at(-1), { type: 'finish', reason: { kind: 'stop' } });
    assert.deepEqual((await collect(stream('limit'))).at(-1), { type: 'finish', reason: { kind: 'max-tokens' } });
    const refused = [];
    const promptsBefore = (await transcript()).filter(row => row.method === 'session/prompt').length;
    await assert.rejects((async () => {
      for await (const event of stream('refuse-text', { purpose: 'compaction' })) refused.push(event);
    })(), { code: 'AGY_COMPACTION_REFUSED' });
    assert.equal(refused.at(-1)?.type, 'usage');
    assert.deepEqual((await collect(stream('refuse-text'))).at(-1), { type: 'finish', reason: { kind: 'stop' } });
    assert.deepEqual((await collect(stream('limit', { purpose: 'compaction' }))).at(-1),
      { type: 'finish', reason: { kind: 'max-tokens' } });
    assert.equal((await transcript()).filter(row => row.method === 'session/prompt').length, promptsBefore + 3,
      'compaction refusals and caps are not retried; ordinary refusal remains a stop');
    const kept = await collect(stream('kept'));
    assert.equal(kept.find(event => event.type === 'text-delta').text, '  kept  ');
    assert.deepEqual(kept.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  }, {}, { trace: true });
});

test('lists live DSH tools eagerly and executes a verified ACP/MCP tool exactly once', fakeCliTest, async () => {
  let assemble;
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
        await new Promise(resolve => setTimeout(resolve, 900));
        return { results: [{ callId: input.calls[0].id, result: { isError: false, content: [{ type: 'text', text: 'local result' }] } }] };
      },
    },
  };
  const ctx = {
    on(event, listener) {
      if (event === 'system-prompt/assemble') assemble = listener;
      assert.notEqual(event, 'agent/inbox/inserted');
      return () => {
        if (event === 'system-prompt/assemble') assemble = undefined;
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
    if (!guidance?.startsWith('Only use tools from MCP server ' + memo.server.name + ' this turn.') ||
        !guidance.includes('Do not use built-in tools') ||
        !guidance.includes('Report missing tools; never substitute.') ||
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
  }, ctx, { idleTimeoutMs: 400 });
});

test('model can correct a host tool error and use another authorized tool in the same turn', fakeCliTest, async () => {
  let assemble;
  const agent = { session: { id: 'test-session', limit: 1000, requestHeader() {
    return { config: { provider, model: 'fake-fast', maxTokens: this.limit } };
  } } };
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
  if (method === 'session/prompt') {
    memo.promptId = id;
    const text = params.prompt.at(-1)?.text;
    if (text === 'idle') {
      chunk('message', 'visible');
      send({ id, result: { stopReason: 'max_tokens', usage: { inputTokens: 4, outputTokens: 2 } } });
      continue;
    }
    memo.limit = text === 'limit';
    ask(0);
    continue;
  }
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
    if (memo.limit) {
      chunk('message', 'visible');
      send({ id: memo.promptId, result: { stopReason: 'max_tokens', usage: { inputTokens: 4, outputTokens: 2 } } });
      continue;
    }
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
    const run = (text, maxTokens) => stream(text, { signal, tools, maxTokens });
    const truncated = [];
    await assert.rejects((async () => {
      for await (const event of run('limit', 100)) truncated.push(event);
    })(), { code: 'AGY_EXECUTED_TURN_TRUNCATED' });
    assert.equal(truncated.some(event => event.type === 'block-end'), true);
    assert.deepEqual(truncated.find(event => event.type === 'usage')?.usage, { inputTokens: 4, outputTokens: 2, totalTokens: 6 });
    assert.equal(truncated.some(event => event.type === 'finish'), false);
    agent.session.limit = 100;
    assert.deepEqual((await collect(run('limit', 100))).at(-1), { type: 'finish', reason: { kind: 'max-tokens' } });
    agent.session.limit = 1000;
    assert.deepEqual((await collect(run('idle', 100))).at(-1), { type: 'finish', reason: { kind: 'max-tokens' } });
    assert.deepEqual(calls, ['first', 'second', 'first', 'second', 'first', 'second']);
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
      respond({ protocolVersion: 1, agentCapabilities: { loadSession: true },
        agentInfo: { name: 'fake-peer', version: '1.2.3+' + process.pid,
          title: 'Fake ACP Peer', token: 'fixture-sensitive-field' } });
      continue;
    }
    const catalogConfig = () => {
      const options = config();
      options[0].options[0].options.splice(1, 0,
        { value: ' padded', name: 'Pad' }, { value: 'padded ', name: 'Trail' },
        { value: 'bad' + String.fromCharCode(1), name: 'Ctrl' }, { value: 'model name/x', name: 'Spaced' },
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
      ['fake-fast', [{ id: 'low', name: 'Low' }]],
      ['model name/x', [{ id: 'low', name: 'Low' }]],
      ['fake-broken', undefined], ['fake-plain', undefined],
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
    assert.deepEqual(setters.map(row => row.value), ['model name/x', 'fake-broken', 'fake-plain', 'fake-pro']);
    assert.ok(setters.every(row => row.sessionId === 'fake-session' && row.configId === 'model'));
    assert.ok(first.every(({ method }) => ['initialize', 'session/new', 'session/set_config_option'].includes(method)));

    assert.deepEqual(await adapter.listModels(), models);
    assert.deepEqual(await adapter.resolveModel(provider, 'fake-pro'), models.at(-1));
    assert.deepEqual(await transcript(), first);
    const { models: refreshed, agentInfo, acpDeclared } = await adapter.refreshCatalogStatus();
    assert.deepEqual(acpDeclared, { image: false, httpMcp: false, resume: false, load: true });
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
        { modelId: 'fake-fast', name: 'Fake Fast' }, { modelId: ' gemini-pad', name: 'Pad' },
        { modelId: 'gemini-2.5 flash', name: 'Gemini' }, { modelId: 'claude-sonnet ', name: 'Trail' },
        { modelId: 'claude-sonnet/4', name: 'Claude' }, { modelId: 'other' + String.fromCharCode(1), name: 'Ctrl' },
        { modelId: 'fake-pro', name: 'Fake Pro' },
      ] } });
      continue;
    }
    if (method === 'session/set_model') { model = params.modelId; respond({}); }
    if (method === 'session/prompt') { chunk('message', model); respond({ stopReason: 'end_turn' }); }
  `, async ({ adapter, stream }) => {
    const { models, agentInfo, acpDeclared } = await adapter.refreshCatalogStatus();
    assert.equal(agentInfo, undefined);
    assert.deepEqual(acpDeclared, { image: false, httpMcp: false, resume: false, load: false });
    assert.deepEqual(models.map(row => [row.id, row.reasoning, row.context.contextWindow]), [
      ['fake-fast', undefined, 131072], ['gemini-2.5 flash', undefined, 500000],
      ['claude-sonnet/4', undefined, 200000], ['fake-pro', undefined, 131072],
    ]);
    assert.ok(models.every(row => row.defaultMaxTokens === undefined && row.context.defaultMaxTokens === undefined));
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

const catalogSpawnHandler = failAt => `if (method === 'initialize') {
  const { readFileSync } = await import('node:fs');
  const trace = readFileSync(new URL('./trace.ndjson', import.meta.url), 'utf8').trimEnd();
  const spawns = trace.split(String.fromCharCode(10)).filter(line => JSON.parse(line).method === 'spawn').length;
  if (${JSON.stringify(failAt)}.includes(spawns)) process.exit(1);
}`;
const catalogSpawns = async transcript => (await transcript()).filter(row => row.method === 'spawn').length;

test('catalog probe failures coalesce automatic calls while manual refresh and cached catalog recover', fakeCliTest, async t => {
  let now = 0;
  let wall = 1_000_000;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(Date, 'now', () => wall);
  await withPeer(catalogSpawnHandler([1, 3]), async ({ adapter, transcript }) => {
    const failed = { code: 'TRANSPORT', message: 'Antigravity CLI connection was lost.' };
    const spawns = () => catalogSpawns(transcript);
    await assert.rejects(adapter.listModels(), failed);
    wall -= 500_000;
    await assert.rejects(adapter.resolveModel(provider, 'fake-pro'), failed);
    await assert.rejects(adapter.prepareCall(provider, 'fake-fast'), failed);
    await assert.rejects(adapter.listModels(), failed);
    assert.equal(await spawns(), 1);
    now += 3000;
    const models = await adapter.listModels();
    assert.deepEqual(models.map(row => row.id), ['fake-fast', 'fake-pro']);
    assert.equal(await spawns(), 2);
    await assert.rejects(adapter.refreshCatalog(), failed);
    assert.equal(await spawns(), 3);
    assert.deepEqual(await adapter.listModels(), models);
    assert.equal(await spawns(), 3);
    assert.deepEqual(await adapter.refreshCatalog(), models);
    assert.equal(await spawns(), 4);
  }, {}, { trace: 'spawn' });
});

test('repeated automatic list probes back off without delaying model selection', fakeCliTest, async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  await withPeer(catalogSpawnHandler([1, 2, 3, 4, 5, 6]), async ({ adapter, transcript }) => {
    const failed = { code: 'TRANSPORT', message: 'Antigravity CLI connection was lost.' };
    const spawns = () => catalogSpawns(transcript);

    for (const [index, expectedSpawns] of [1, 2, 2, 3, 3, 3, 3, 4].entries()) {
      now = index * 3_000;
      await assert.rejects(adapter.listModels(), failed);
      assert.equal(await spawns(), expectedSpawns, `at ${now}ms`);
    }
    // Active model selection keeps its own three-second window despite the
    // list probe's twelve-second backoff.
    now = 24_000;
    await assert.rejects(adapter.resolveModel(provider, 'fake-pro'), failed);
    assert.equal(await spawns(), 5);
    now = 27_000;
    await assert.rejects(adapter.prepareCall(provider, 'fake-fast'), failed);
    assert.equal(await spawns(), 6);
  }, {}, { trace: 'spawn' });
});

test('zero catalog TTL clears and disables failed-probe coalescing', fakeCliTest, async () => {
  await withPeer(catalogSpawnHandler([1]), async ({ adapter, transcript }) => {
    const failed = { code: 'TRANSPORT', message: 'Antigravity CLI connection was lost.' };
    await assert.rejects(adapter.listModels(), failed);
    assert.equal(await catalogSpawns(transcript), 1);
    const models = await adapter.listModels();
    assert.deepEqual(models.map(row => row.id), ['fake-fast', 'fake-pro']);
    assert.equal(await catalogSpawns(transcript), 2);
  }, {}, { trace: 'spawn', catalogTtlMs: 0 });
});

test('empty catalog fails without retry, then recovers without replacing a cached catalog', fakeCliTest, async () => {
  await withPeer(`if (method === 'session/new') {
    const { readFileSync } = await import('node:fs');
    const trace = readFileSync(new URL('./trace.ndjson', import.meta.url), 'utf8').trimEnd();
    const opens = trace.split(String.fromCharCode(10)).filter(line => JSON.parse(line).method === 'session/new').length;
    if (opens === 1 || opens === 3) {
      respond({ sessionId, configOptions: [] });
      continue;
    }
  }`, async ({ adapter, transcript }) => {
    const empty = { code: 'AGY_EMPTY_CATALOG', message: 'Antigravity CLI did not advertise any models.' };
    const probes = async () => (await transcript()).filter(row => row.method === 'session/new').length;
    await assert.rejects(adapter.listModels(), empty);
    assert.equal(await probes(), 1);
    const models = await adapter.listModels();
    assert.deepEqual(models.map(row => row.id), ['fake-fast', 'fake-pro']);
    assert.equal(await probes(), 2);
    await assert.rejects(adapter.refreshCatalog(), empty);
    assert.deepEqual(await adapter.listModels(), models);
    assert.equal(await probes(), 3);
  }, {}, { trace: true });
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

test('manual catalog refresh preserves a parked conversation when the pool is full', fakeCliTest, async () => {
  for (const maxProcesses of [1, 2]) {
    await withPeer(`if (method === 'session/prompt') {
      chunk('message', String(process.pid)); respond({ stopReason: 'end_turn' });
    }`, async ({ adapter, stream, transcript }) => {
      const models = await adapter.listModels();
      const say = async messages => (await collect(stream('', { messages })))
        .find(event => event.type === 'text-delta').text;
      const first = await say([user('first')]);
      const before = await catalogSpawns(transcript);
      if (maxProcesses === 1) {
        await assert.rejects(adapter.refreshCatalogStatus(), { code: 'AGY_POOL_BUSY' });
        assert.equal(await catalogSpawns(transcript), before);
        assert.deepEqual(await adapter.listModels(), models);
        assert.equal(await catalogSpawns(transcript), before);
      } else {
        assert.deepEqual((await adapter.refreshCatalogStatus()).models, models);
        assert.equal(await catalogSpawns(transcript), before + 1);
      }
      assert.equal(await say([user('first'), message('assistant', first), user('next')]), first);
      assert.deepEqual((await transcript()).filter(row => row.method === 'session/prompt').at(-1).prompt,
        [{ type: 'text', text: 'next' }]);
    }, {}, { trace: 'spawn', maxProcesses, idleTimeoutMs: 30_000 });
  }
});

test('a refused manual refresh does not poison concurrent automatic validation', fakeCliTest, async () => {
  await withPeer(`if (method === 'session/prompt') {
    chunk('message', 'ready'); respond({ stopReason: 'end_turn' });
  }`, async ({ adapter, stream, settings }) => {
    await adapter.listModels();
    await collect(stream('first'));
    settings.catalogTtlMs = 0;
    const refresh = assert.rejects(adapter.refreshCatalogStatus(), { code: 'AGY_POOL_BUSY' });
    const prepared = adapter.prepareCall(provider, 'fake-fast');
    await refresh;
    assert.equal((await prepared).model.id, 'fake-fast');
  }, {}, { trace: 'spawn', maxProcesses: 1, idleTimeoutMs: 30_000 });
});

test('parked CLI eviction preserves binary history across text turns', fakeCliTest, async () => {
  const host = resumeToolHost();
  await withPeer(`if (method === 'initialize') {
    respond({ protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } }); continue;
  }
  if (method === 'session/prompt') { chunk('message', String(process.pid)); respond({ stopReason: 'end_turn' }); }`,
  async ({ stream, transcript, settings }) => {
    const say = async (sessionId, messages) => (await collect(stream('', { sessionId, messages })))
      .find(event => event.type === 'text-delta').text;
    const image = { role: 'user', source: { kind: 'user' }, content: [
      { type: 'image', attachment: { attachmentId: 'old' } }] };
    const a = await say('A', [image]);
    const aHistory = [image, message('assistant', a), user('next')];
    assert.equal(await say('A', aHistory), a);
    await say('B', [user('B')]);
    // A is older than B but contains binary history, even after a text turn.
    await say('C', [user('C')]);
    settings.maxProcesses = 1;
    assert.equal(await say('A', [...aHistory, message('assistant', a), user('again')]), a);
    const rows = await transcript();
    const prompts = rows.filter(row => row.method === 'session/prompt');
    assert.equal(prompts.at(-1).pid, Number(a));
    assert.equal(prompts[1].prompt.some(part => part.type === 'image'), false);
    assert.deepEqual(prompts.at(-1).prompt, [{ type: 'text', text: 'again' }]);
    assert.deepEqual(host.reads, ['old']);
  }, host.ctx, { trace: true, maxProcesses: 2 });
});

for (const image of [false, true]) test(image
  ? 'parked CLI eviction retains executed tool history and tool images'
  : 'parked CLI eviction retains executed tool history without binary input', fakeCliTest, async t => {
  const spawn = t.mock.method(ChildProcess.prototype, 'spawn');
  const host = resumeToolHost();
  let executions = 0;
  host.services.agents.withInitiator = (owner, run) => run();
  host.services.tools.execute = async ({ calls }) => {
    executions++;
    return { results: [{ callId: calls[0].id, result: { isError: false,
      content: [image ? { type: 'image', data: 'AQ==', mimeType: 'image/png' }
        : { type: 'text', text: 'result' }] } }] };
  };
  await withPeer(`if (method === 'initialize') {
    respond({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} },
      mcpCapabilities: { http: true } } }); continue;
  }
  if (method === 'session/new' && params.mcpServers.length) {
    [memo.server] = params.mcpServers;
    memo.post = async (method, params) => {
      const server = memo.server;
      const reply = await fetch(server.url, { method: 'POST', headers: { 'content-type': 'application/json',
        ...Object.fromEntries(server.headers.map(h => [h.name, h.value])) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      return (await reply.json()).result;
    };
    await memo.post('tools/list', {});
  }
  if (method === 'session/prompt') {
    if (memo.post) {
      memo.promptId = id;
      const args = { n: 1, toolSummary: 'Fixture tool' };
      memo.call = { toolCallId: 'fixture-call', name: 'mcp_' + memo.server.name + '_eligible',
        args, rawInput: args, status: 'pending' };
      update('tool_call', memo.call);
      send({ id: 'permission', method: 'session/request_permission', params: { sessionId, toolCall: memo.call,
        options: [{ optionId: 'once', kind: 'allow_once' }] } });
      continue;
    }
    chunk('message', String(process.pid)); respond({ stopReason: 'end_turn' });
  }
  if (id === 'permission') {
    await memo.post('tools/call', { name: 'eligible', arguments: { n: 1 } });
    update('tool_call_update', { toolCallId: memo.call.toolCallId, status: 'completed' });
    chunk('message', String(process.pid)); send({ id: memo.promptId, result: { stopReason: 'end_turn' } });
  }`, async ({ stream, transcript }) => {
    const signal = new AbortController().signal;
    await host.bind(signal);
    const first = await collect(stream('A', { signal, tools: [host.tool] }));
    const toolPid = Number(first.find(event => event.type === 'text-delta').text);
    const toolChild = spawn.mock.calls.find(call => call.this.pid === toolPid).this;
    assert.equal(executions, 1);
    await collect(stream('B', { sessionId: 'B' }));
    const victim = spawn.mock.calls.at(-1).this;
    const closed = once(victim, 'close');
    await collect(stream('C', { sessionId: 'C' }));
    await closed;
    assert.equal(toolChild.exitCode, null);
    assert.equal(toolChild.killed, false);
    if (image) {
      const disconnected = once(toolChild, 'close');
      toolChild.stdin.end();
      await disconnected;
      const followSignal = new AbortController().signal;
      await host.bind(followSignal);
      await assert.rejects(collect(stream('follow', { sessionId: 'test-session', signal: followSignal, tools: [host.tool],
        messages: [user('A'), message('assistant', String(toolPid)), user('follow')] })),
        { code: 'AGY_LOAD_REATTACH_REQUIRED' });
      assert.equal(executions, 1, 'tool image history must not execute again after disconnect');
      const after = await transcript();
      assert.equal(after.filter(row => row.method === 'session/prompt').length, 3,
        'reattachment failure must not send a second prompt');
    }
  }, host.ctx, { trace: true, maxProcesses: 2 });
});

test('parked CLI eviction prefers closed sessions for full pools and pool shrink', fakeCliTest, async t => {
  const spawn = t.mock.method(ChildProcess.prototype, 'spawn');
  await withPeer(`if (method === 'session/prompt') {
    chunk('message', String(process.pid));
    respond({ stopReason: 'end_turn' });
  }`, async ({ stream, settings }) => {
    const reply = async (text, overrides) => (await collect(stream(text, overrides)))
      .find(event => event.type === 'text-delta').text;
    const history = (text, reply) => [user(text), message('assistant', reply)];
    const closeIdle = async peerReply => {
      const child = spawn.mock.calls.at(-1).this;
      assert.equal(child.pid, Number(peerReply));
      const closed = once(child, 'close');
      child.stdin.end();
      await closed;
    };
    const a1 = await reply('hello-A', { sessionId: 'session-A' });
    const b1 = await reply('hello-B', { sessionId: 'session-B' });
    await closeIdle(b1);
    const c1 = await reply('hello-C', { sessionId: 'session-C' });
    const a2 = await reply('again-A', { sessionId: 'session-A', messages: [...history('hello-A', a1), user('again-A')] });
    settings.maxProcesses = 3;
    const d1 = await reply('hello-D', { sessionId: 'session-D' });
    await closeIdle(d1);
    settings.maxProcesses = 2;
    const c2 = await reply('again-C', { sessionId: 'session-C', messages: [...history('hello-C', c1), user('again-C')] });
    assert.deepEqual({ a2, c2 }, { a2: a1, c2: c1 });
  }, {}, { maxProcesses: 2 });
});

test('parked CLI eviction ranks plain and escaped text histories', fakeCliTest, async () => {
  const escaped = String.fromCharCode(34, 92).repeat(20_000);
  for (const [rounds, text, escapedReply, bSize] of [
    [3, 'x'.repeat(46_999), false, 1],
    [2, escaped, false, 90_000],
    [2, 'u', true, 90_000],
    [3, 'x'.repeat(47_000), false, 125_000],
  ]) {
    const sessionId = 'A';
    await withPeer(`if (method === 'session/prompt') {
      chunk('message', params.prompt[0].text.startsWith('A-') && ${escapedReply}
        ? String.fromCharCode(34, 92).repeat(20_000) : 'ok');
      respond({ stopReason: 'end_turn' });
    }`, async ({ stream, transcript }) => {
      const say = async (id, messages) => (await collect(stream('', { sessionId: id, messages })))
        .find(event => event.type === 'text-delta').text;
      const history = [];
      for (let index = 0; index < rounds; index++) {
        const current = user(`${sessionId}-${index} ${text}`);
        const answer = await say(sessionId, [...history, current]);
        assert.equal(answer, escapedReply ? escaped : 'ok');
        history.push(current, message('assistant', answer));
      }
      const b = user(bSize === 1 ? 'short' : 'b'.repeat(bSize));
      const replyB = await say('B', [b]);
      await say('C', [user('short')]);
      assert.equal(await say(sessionId, [...history, user('follow')]), 'ok');
      await say('B', [b, message('assistant', replyB), user('B-follow')]);
      const prompts = (await transcript()).filter(row => row.method === 'session/prompt');
      assert.equal(prompts.length, rounds + 4);
      assert.equal(prompts.at(-2).pid, prompts[0].pid, `${sessionId} history remains parked`);
      assert.deepEqual(prompts.at(-2).prompt, [{ type: 'text', text: 'follow' }],
        'the follow-up sends only the incremental prompt');
      assert.notEqual(prompts.at(-1).pid, prompts[rounds].pid, 'B cold-replays after eviction');
      assert.ok(prompts.at(-1).prompt[0].text.startsWith('[Past user]'));
    }, {}, { trace: true, maxProcesses: 2 });
  }
});

test('parked CLI eviction counts only the latest runtime snapshot', fakeCliTest, async () => {
  const runtime = text => ({ role: 'user', source: { kind: 'runtime-context', form: 'snapshot' },
    content: [{ type: 'text', text }] });
  await withPeer(`if (method === 'session/prompt') {
    chunk('message', 'ok'); respond({ stopReason: 'end_turn' });
  }`, async ({ stream, transcript }) => {
    const say = async (sessionId, messages) => { await collect(stream('', { sessionId, messages })); };
    const a = [user('a'), runtime('a'.repeat(1000))];
    await say('A', a);
    a.push(message('assistant', 'ok'), user('a2'));
    await say('A', a);
    const b = [user('b'.repeat(500)), runtime('old-b'.repeat(400))];
    await say('B', b);
    b.push(message('assistant', 'ok'), user('b2'), runtime('new-b'));
    await say('B', b);
    await say('C', [user('c')]);
    await say('A', [...a, message('assistant', 'ok'), user('a3')]);
    await say('B', [...b, message('assistant', 'ok'), user('b3')]);
    const prompts = (await transcript()).filter(row => row.method === 'session/prompt');
    assert.equal(prompts[5].pid, prompts[0].pid, 'A remains parked');
    assert.notEqual(prompts[6].pid, prompts[2].pid, 'B cold-rebuilds');
    const replay = prompts[6].prompt.map(block => block.text ?? '').join('');
    assert.match(replay, /new-b/);
    assert.doesNotMatch(replay, /old-b/);
    assert.match(replay, /b2/);
    assert.match(replay, /b{500}/);
  }, {}, { trace: true, maxProcesses: 2 });
});

test('parked CLI eviction keeps insertion order for equal replay sizes', fakeCliTest, async () => {
  await withPeer(`if (method === 'session/prompt') {
    chunk('message', 'ok');
    respond({ stopReason: 'end_turn' });
  }`, async ({ stream, transcript }) => {
    const say = async (sessionId, messages) => (await collect(stream('', { sessionId, messages })))
      .find(event => event.type === 'text-delta').text;
    const a = user('中文');
    const b = user('"""');
    await say('A', [a]);
    await say('B', [b]);
    const before = (await transcript()).filter(row => row.method === 'session/prompt');
    await say('C', [user('C')]);
    await say('B', [b, message('assistant', 'ok'), user('B-follow')]);
    const afterB = (await transcript()).filter(row => row.method === 'session/prompt');
    assert.equal(afterB.at(-1).pid, before[1].pid, 'the later equal-sized session remains parked');
    assert.deepEqual(afterB.at(-1).prompt, [{ type: 'text', text: 'B-follow' }]);
  }, {}, { trace: true, maxProcesses: 2 });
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

test('explicit user abort cancels the active prompt and permits a fresh request', fakeCliTest, async () => {
  await withPeer(`if (method === 'session/prompt') {
    chunk('message', 'ready');
    if (params.prompt[0].text !== 'stall') respond({ stopReason: 'end_turn' });
  }`, async ({ stream, transcript }) => {
    const controller = new AbortController();
    const active = stream('stall', { signal: controller.signal });
    await active.next(); await active.next();
    const pending = assert.rejects(active.next(), { code: 'ABORTED' });
    controller.abort();
    await pending;
    assert.equal((await collect(stream('after'))).at(-1).type, 'finish');
    const rows = await transcript();
    assert.equal(rows.filter(row => row.method === 'session/prompt').length, 2);
    assert.ok(rows.some(row => row.method === 'session/cancel'));
  }, {}, { trace: true });
});

test('session-stop cancels owned work and leaves other sessions intact', fakeCliTest, async () => {
  let onStop;
  let detached = false;
  const ctx = { on(event, listener) {
    if (event !== 'workspace/session-stop') return () => {};
    onStop = listener;
    return () => { detached = true; onStop = undefined; };
  } };
  await withPeer(`if (method === 'session/prompt') {
    memo.prompts = (memo.prompts ?? 0) + 1;
    const stall = params.prompt[0].text.startsWith('stall');
    chunk('message', JSON.stringify({ pid: process.pid, prompts: memo.prompts }));
    if (!stall) respond({ stopReason: 'end_turn' });
  }`, async ({ stream }) => {
    const say = async (sessionId, text, history = []) => {
      const raw = (await collect(stream(text, { sessionId, messages: [...history, user(text)] })))
        .find(event => event.type === 'text-delta').text;
      return { ...JSON.parse(raw), history: [...history, user(text), message('assistant', raw)] };
    };
    const begin = async (sessionId, purpose) => {
      const iterator = stream('stall', { sessionId, ...(purpose && { purpose }) })[Symbol.asyncIterator]();
      await iterator.next();
      return { iterator, pid: JSON.parse((await iterator.next()).value.text).pid };
    };
    const activeA = await begin('A');
    const pendingA = assert.rejects(activeA.iterator.next(), { code: 'ABORTED' });
    const auxA = await begin('A', 'aux');
    const parkedB = await say('B', 'hello B');
    const parkedC = await say('C', 'hello C');
    await onStop({ sessionIds: ['A', 'B', 'A', '', null, 'missing'] });
    await pendingA;
    await assert.rejects(auxA.iterator.next(), { code: 'ABORTED' });
    for (const pid of [activeA.pid, auxA.pid, parkedB.pid]) {
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    }
    const resumed = await say('C', 'again C', parkedC.history);
    assert.deepEqual({ pid: resumed.pid, prompts: resumed.prompts }, { pid: parkedC.pid, prompts: 2 });
    for (const request of [{}, { sessionIds: [] }, { sessionIds: 'C' }, { sessionId: '' }]) await onStop(request);
    assert.equal((await say('C', 'still C', resumed.history)).pid, parkedC.pid);
    await onStop({ sessionId: 'C' });
    assert.throws(() => process.kill(parkedC.pid, 0), { code: 'ESRCH' });
  }, ctx);
  assert.equal(detached, true);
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
  }`, async ({ adapter, transcript }) => {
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

    const realUser = content => ({ role: 'user', source: { kind: 'user' }, content });
    const hd1 = [realUser([
      { type: 'image', attachment: { attachmentId: 'old', name: 'old' } },
      { type: 'text', text: 'restore-drop' },
    ])];
    const d1 = await send(hd1, {}, 'restore-drop');
    const hd2 = [...hd1, message('assistant', JSON.stringify(d1)), user('restore-drop')];
    const d2 = await send(hd2, { reasoningEffort: 'max' }, 'restore-drop');
    assert.equal(d2.pid, d1.pid);
    const hd3 = [...hd2, message('assistant', JSON.stringify(d2)),
      realUser([{ type: 'image', attachment: { attachmentId: 'new', name: 'new' } }]),
      realUser([{ type: 'text', text: 'next' }])];
    const d3 = await send(hd3, {}, 'restore-drop');
    assert.throws(() => process.kill(d1.pid, 0), { code: 'ESRCH' });
    assert.notEqual(d3.pid, d1.pid);
    assert.deepEqual({ prompts: d3.prompts, model: d3.model, effort: d3.effort }, { prompts: 1, model: 'fake-pro', effort: 'high' });
    const prompts = (await transcript()).filter(row => row.method === 'session/prompt');
    const textOf = row => row.prompt.map(part => part.text ?? '').join('');
    assert.doesNotMatch(textOf(prompts.at(-2)), /"old"/);
    assert.match(textOf(prompts.at(-1)), /\[image "new": ACP agent does not accept images\]/);
    assert.match(textOf(prompts.at(-1)), /\[image "old": historical attachment; bytes not replayed\]/);

    const hLong = [user('LOCAL_LONG ' + 'h'.repeat(20_000))];
    const l1 = await send(hLong, {}, 'effort-local');
    const rejected = [...hLong, message('assistant', JSON.stringify(l1)), user('rejected-only')];
    const beforeLocal = await transcript();
    await assert.rejects(send(rejected, { reasoningEffort: 'ultra' }, 'effort-local'), { code: 'AGY_EFFORT_UNAVAILABLE' });
    assert.deepEqual(await transcript(), beforeLocal);
    assert.doesNotThrow(() => process.kill(l1.pid, 0));
    const l2 = await send(next(hLong, l1), { reasoningEffort: 'max' }, 'effort-local');
    assert.equal(l2.pid, l1.pid);
    const latest = (await transcript()).filter(row => row.method === 'session/prompt').at(-1);
    assert.deepEqual(latest.prompt, [{ type: 'text', text: 'next' }]);

    const hTx = [user('restore-transport')];
    const t1 = await send(hTx, { reasoningEffort: 'max' }, 'restore-transport');
    await assert.rejects(send(next(hTx, t1), {}, 'restore-transport'), { code: 'TRANSPORT' });
  }, {}, { trace: true });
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
  if (method === 'session/prompt') { chunk('message', 'selected'); respond({ stopReason: 'end_turn' }); }`, async ({ adapter, stream }) => {
    const { models: initial, agentInfo } = await adapter.refreshCatalogStatus();
    assert.equal(agentInfo, undefined);
    assert.deepEqual(initial[0].reasoning.efforts.map(e => e.id), ['low']);
    const selected = await collect(stream('t', { model: 'm2' }));
    assert.equal(selected.find(event => event.type === 'text-delta')?.text, 'selected');
    assert.deepEqual(selected.filter(event => event.type === 'finish'), [{ type: 'finish', reason: { kind: 'stop' } }]);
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
      const hasTools = params.prompt[0]?.text?.startsWith('Only use tools from MCP server ');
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
      assert.equal(new Set(spawned.map(row => row.pid)).size, maxProcesses);
      assert.ok(spawned.some(row => row.pid === firstPid), 'the active CLI must be among the spawned processes');
      assert.deepEqual(before.filter(row => row.method === 'initialize').map(row => row.pid), [firstPid],
        'a warm process must not initialize before a request claims it');
      assert.deepEqual(before.filter(row => row.method === 'session/new').map(row => row.pid), [firstPid],
        'a warm process must not open a session before a request claims it');
      const second = await collect(stream('plain', { tools: [] }));
      const secondPid = Number(second.find(event => event.type === 'text-delta').text);
      assert.notEqual(secondPid, firstPid, 'the tool bridge and ACP session must not carry to the next request');
      const rows = await transcript();
      const sessions = rows.filter(row => row.method === 'session/new');
      assert.deepEqual(rows.filter(row => row.method === 'initialize').map(row => row.pid).sort(),
        [firstPid, secondPid].sort(), 'each CLI initializes exactly once');
      assert.deepEqual(sessions.map(row => [row.pid, row.mcpCount]), [[firstPid, 1], [secondPid, 0]]);
      const launched = rows.filter(row => row.method === 'spawn');
      assert.equal(launched.length, 2, 'the second request uses the spare or starts its own CLI');
      assert.deepEqual(new Set(launched.map(row => row.pid)), new Set([firstPid, secondPid]));
      if (maxProcesses === 2) {
        const idlePid = spawned.find(row => row.pid !== firstPid)?.pid;
        assert.equal(secondPid, idlePid, 'the second request must claim the already started idle process');
      }
    }, ctx, { trace: 'spawn', maxProcesses });
  }
});

test('closed verified binary sessions require reattachment, but plain text cold-rebuilds', fakeCliTest, async t => {
  const spawn = t.mock.method(ChildProcess.prototype, 'spawn');
  for (const { tools, binary, expectError, effortOnly = false } of [
    { tools: true, binary: true, expectError: true },
    { tools: false, binary: true, expectError: true },
    { tools: false, binary: true, expectError: true, effortOnly: true },
    { tools: false, binary: false, expectError: false },
  ]) {
    const host = resumeToolHost();
    await withPeer(`if (method === 'initialize') {
      respond({ protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true },
        sessionCapabilities: { resume: {} }, mcpCapabilities: { http: true } } });
      continue;
    }
    if (method === 'session/prompt') {
      chunk('message', 'reply'); respond({ stopReason: 'end_turn' });
    }`, async ({ stream, transcript }) => {
      const signal = new AbortController().signal;
      if (tools) await host.bind(signal);
      const input = { role: 'user', source: { kind: 'user' }, content: [
        ...(binary ? [{ type: 'image', attachment: { attachmentId: 'old' } }] : []),
        { type: 'text', text: 'alpha' }] };
      const opts = { signal, sessionId: 'test-session', tools: tools ? [host.tool] : [], messages: [input],
        ...(effortOnly ? { model: 'fake-pro', reasoningEffort: 'high' } : {}) };
      await collect(stream('alpha', opts));
      const child = spawn.mock.calls.at(-1).this;
      const closed = once(child, 'close');
      child.stdin.end();
      await closed;
      const nextSignal = new AbortController().signal;
      if (tools) await host.bind(nextSignal);
      const current = binary
        ? { type: 'image', attachment: { attachmentId: 'current' } }
        : { type: 'text', text: 'beta' };
      const next = collect(stream('beta', { ...opts, signal: nextSignal,
        ...(effortOnly ? { reasoningEffort: 'max' } : {}),
        messages: [input, message('assistant', 'reply'), { role: 'user', source: { kind: 'user' }, content: [current] }] }));
      if (expectError) await assert.rejects(next, { code: 'AGY_LOAD_REATTACH_REQUIRED' });
      else await next;
      if (binary) assert.deepEqual(host.reads, ['old']);
      const rows = await transcript();
      assert.equal(rows.filter(row => row.method === 'session/prompt').length, expectError ? 1 : 2);
      assert.equal(rows.filter(row => row.method === 'session/new').length, expectError ? 1 : 2);
    }, host.ctx, { trace: true, maxProcesses: 1 });
  }
});

function resumeToolHost(extra) {
  let assemble;
  const reads = [];
  const fileReads = [];
  const agent = { session: { id: 'test-session' } };
  const tool = { name: 'eligible', description: 'fixture', parameters: { type: 'object' } };
  const declared = extra ? [tool, extra] : [tool];
  const services = { agents: { get: id => id === agent.session.id ? agent : undefined },
    tools: { get: (name, owner) => owner === agent ? declared.find(item => item.name === name) : undefined } };
  return {
    tool,
    extra,
    services,
    reads,
    fileReads,
    ctx: { on(event, callback) { if (event === 'system-prompt/assemble') assemble = callback; return () => {}; },
      get: name => name === 'attachments' ? { readImageRequest({ attachmentId }) {
        reads.push(attachmentId);
        return { data: Uint8Array.of(attachmentId === 'current' ? 2 : 1), mediaType: 'image/png' };
      }, async *readFileStream({ attachmentId }) { fileReads.push(attachmentId); } } : services[name] },
    async bind(signal, declarations = declared) {
      assert.ok(assemble);
      const toolStep = { agent, declarations, declares: definition => declarations.includes(definition) };
      await assemble({}, { agent, session: agent.session, signal, modelSelection: { provider }, toolStep }, async () => ({}));
      return toolStep;
    },
  };
}

const fallbackCases = {
  'fallback-method': { methods: ['session/resume', 'session/load', 'session/load'], code: -32601 },
  'fallback-method-reuse-missing': { methods: ['session/resume', 'session/load', 'session/load'], code: -32601,
    loadMissingAt: 3 },
  'fallback-read': { methods: ['session/resume', 'session/load', 'session/resume', 'session/load'], code: -32603,
    message: 'Failed to read session fake-session; retry, or load it with session/load' },
  'fallback-mismatch': { methods: ['session/resume'], code: -32603,
    message: 'Failed to read session other-session; retry, or load it with session/load' },
  'fallback-load-fail': { methods: ['session/resume', 'session/load'], code: -32601, loadFails: true },
  'fallback-load-fail-attachments': { methods: ['session/resume', 'session/load'], code: -32601, loadFails: true },
  'resume-fail-attachments': { methods: ['session/resume'], noLoad: true, attachReply: '{}' },
  'fallback-unconfirmed': { methods: ['session/resume', 'session/load'], code: -32601, attachReply: '{}' },
  'fallback-unlisted': { methods: ['session/resume', 'session/load'], code: -32601, listOnResumeOnly: true },
  'fallback-unlisted-attachments': { methods: ['session/resume', 'session/load'], code: -32601, listOnResumeOnly: true },
  'fallback-revoked': { methods: ['session/resume'], code: -32601 },
  'fallback-old-answer': { methods: ['session/resume', 'session/load'], code: -32601 },
  'fallback-no-load': { methods: ['session/resume'], code: -32601, noLoad: true },
};

const replayCases = {
  'load-empty': 'empty',
  'load-wrong-user': 'wrong-user',
  'load-old-answer': 'old-answer',
  'load-image-mismatch': 'image-mismatch',
  'fallback-old-answer': 'old-answer',
};

for (const mode of ['confirmed', 'delayed', 'withdrawn-1', 'withdrawn-2', 'withdrawn-3', 'withdrawn-2-error',
  'peer-close', 'unconfirmed', 'unlisted', 'no-effort', 'no-effort-bad', 'no-effort-drift',
  'effort-switch', 'effort-restore', 'effort-reject', 'effort-revoke', 'effort-rebind', 'effort-cancel',
  'schema-change', 'history-change', 'load-only', 'load-unconfirmed', 'load-config-precheck',
  'load-empty', 'load-wrong-user', 'load-old-answer', 'load-image-mismatch',
  ...Object.keys(fallbackCases)]) {
  test({ confirmed: 'MCP resume rotates bridge with equivalent tools and sends only incremental history after tool updates',
    delayed: 'MCP resume waits for a delayed tools/list and sends only incremental history',
    'withdrawn-1': 'MCP resume fails closed when a tool disappears during its first bridge check',
    'withdrawn-2': 'MCP resume fails closed when a tool disappears while listing tools',
    'withdrawn-3': 'MCP resume fails closed when a tool disappears before final attach',
    'withdrawn-2-error': 'MCP resume keeps a withdrawn tool set closed when resume rejects',
    'peer-close': 'MCP resume cold-rebuilds once when the CLI exits during the tool-list wait',
    'schema-change': 'MCP reopens when the caller edits a nested tool schema in place',
    'history-change': 'MCP reopens when a nested tool history addition changes in place',
    unconfirmed: 'unconfirmed MCP resume cold-rebuilds once before prompt with complete history',
    unlisted: 'MCP resume without pre-bind tools/list cold-rebuilds before prompt',
    'no-effort': 'MCP resume without requested effort or thought_level sends only incremental history',
    'no-effort-bad': 'MCP resume rejects missing-id thought category and cold-rebuilds',
    'no-effort-drift': 'MCP resume rejects added thought_level when absent originally and cold-rebuilds',
    'effort-switch': 'MCP resume switches effort on the same model and CLI with incremental history',
    'effort-restore': 'MCP resume restores initial effort on the same model and CLI with incremental history',
    'effort-reject': 'MCP local effort rejection keeps the verified tool session for a corrected reattach',
    'effort-revoke': 'MCP local effort rejection closes the tool session when its captured tool context is replaced',
    'effort-rebind': 'MCP local effort rejection closes the tool session when the same-signal capture is replaced',
    'effort-cancel': 'MCP local effort rejection after cancellation closes the tool session',
    'load-only': 'MCP load-only verifies the committed replay and sends only incremental history',
    'load-unconfirmed': 'unconfirmed MCP load with attachments fails closed and asks for re-attachment',
    'load-config-precheck': 'MCP load configuration precheck with attachments fails closed before session/load',
    'load-empty': 'MCP load replay without user or answer evidence cold-rebuilds once with complete history',
    'load-wrong-user': 'MCP load replay with a wrong user prompt cold-rebuilds once with complete history',
    'load-old-answer': 'MCP load replay with an old answer cold-rebuilds once with complete history',
    'load-image-mismatch': 'MCP load replay with a mismatched image fails closed and asks for re-attachment',
    'fallback-method': 'MCP resume falls back once to session/load and reuses load for this session when the method is missing',
    'fallback-method-reuse-missing': 'MCP remembered direct load returning method missing cold-rebuilds once with complete history',
    'fallback-read': 'MCP resume falls back once to session/load per turn for the CLI exact session read instruction',
    'fallback-mismatch': 'MCP resume does not fall back to session/load for a near-miss -32603 read error',
    'fallback-load-fail': 'MCP fallback load failure cold-rebuilds once with complete history',
    'fallback-load-fail-attachments': 'MCP fallback load failure with attachments fails closed and asks for re-attachment',
    'resume-fail-attachments': 'MCP resume-only failure with attachments asks for re-attachment without cold rebuild',
    'fallback-unconfirmed': 'unconfirmed MCP fallback load cold-rebuilds once with complete history',
    'fallback-unlisted': 'MCP fallback load requires a fresh tools/list from its new bridge',
    'fallback-unlisted-attachments': 'MCP fallback load with attachments requires a fresh tools/list without cold rebuild',
    'fallback-revoked': 'MCP fallback load fails closed when a tool disappears before its fresh bridge binds',
    'fallback-old-answer': 'MCP fallback load with an old replayed answer cold-rebuilds once with complete history',
    'fallback-no-load': 'MCP resume rejection without loadSession support does not try session/load' }[mode], fakeCliTest, async () => {
    const withdrawnAt = Number(mode.match(/^withdrawn-(\d)/)?.[1] ?? 0);
    const resumeReject = mode === 'withdrawn-2-error';
    const host = resumeToolHost(withdrawnAt
      ? { name: 'remaining', description: 'fixture', parameters: { type: 'object' } } : undefined);
    const effortMode = mode.startsWith('effort-') || mode === 'load-config-precheck';
    const loadMode = mode.startsWith('load-');
    const fallbackCase = fallbackCases[mode];
    const replayMode = replayCases[mode] ?? 'first';
    const thirdRound = ['fallback-method', 'fallback-read', 'fallback-method-reuse-missing'].includes(mode);
    const thirdCold = mode === 'fallback-method-reuse-missing';
    const precheck = mode === 'load-config-precheck';
    const precheckOptions = precheck ? { model: 'fake-pro', reasoningEffort: 'max' } : {};
    const reattachRequired = ['load-image-mismatch', 'load-unconfirmed', 'load-config-precheck',
      'resume-fail-attachments',
      'fallback-load-fail-attachments', 'fallback-unlisted-attachments'].includes(mode);
    const preRejected = precheck || ['no-effort-bad', 'schema-change', 'history-change'].includes(mode);
    const lateList = mode === 'delayed' || (withdrawnAt > 0 && !resumeReject);
    const awaitList = lateList || resumeReject || mode === 'peer-close';
    const listedNames = withdrawnAt === 2 ? 'remaining' : withdrawnAt === 3 ? 'eligible,remaining' : 'eligible';
    const expectedEffort = ['effort-switch', 'effort-reject', 'load-config-precheck'].includes(mode) ? 'max' : 'high';
    const initialConfig = mode === 'no-effort-bad'
      ? "[config()[0], { category: 'thought', type: 'select', currentValue: 'low', options: [{ value: 'low', name: 'Low' }] }]"
      : mode.startsWith('no-effort') ? '[config()[0]]' : 'config()';
    const attachMethods = preRejected || withdrawnAt === 1
      ? [] : (fallbackCase?.methods ?? [loadMode ? 'session/load' : 'session/resume']);
    const attachReply = fallbackCase?.attachReply
      ?? (mode === 'unconfirmed' || mode === 'load-unconfirmed' ? '{}'
        : `{ configOptions: ${mode === 'no-effort' ? '[config()[0]]' : 'config()'} }`);
    await withPeer(`if (method === 'initialize') {
      respond({ protocolVersion: 1, agentCapabilities: {
        promptCapabilities: { image: true, embeddedContext: true },
        sessionCapabilities: ${loadMode ? '{}' : '{ resume: {} }'},
        ${loadMode || (fallbackCase && !fallbackCase.noLoad) || ['confirmed', 'unconfirmed'].includes(mode) ? 'loadSession: true,' : ''} mcpCapabilities: { http: true },
      } });
      continue;
    }
    if (method === 'session/set_config_option' && ${precheck} &&
        params.configId === 'thought_level') {
      effort = params.value;
      respond({ configOptions: [config()[1]] });
      continue;
    }
    if (method === 'session/new') {
      if (params.mcpServers.length !== 1) throw new Error('Expected one MCP server');
      memo.old ??= params.mcpServers[0];
      memo.cwd ??= params.cwd;
      respond({ sessionId, configOptions: ${initialConfig} });
      continue;
    }
    if (method === 'session/resume' || method === 'session/load') {
      const attachIndex = (memo.attachIndex = (memo.attachIndex ?? 0) + 1);
      if (method !== ${JSON.stringify(attachMethods)}[attachIndex - 1]) throw new Error('Unexpected attachment method');
      if (params.sessionId !== sessionId || params.cwd !== memo.cwd || params.mcpServers.length !== 1)
        throw new Error('Wrong attachment identity');
      const next = params.mcpServers[0], old = memo.old, previous = memo.last ?? old;
      if (next.url === previous.url || new URL(next.url).pathname === new URL(previous.url).pathname ||
          next.headers[0].value === previous.headers[0].value) throw new Error('Bridge did not rotate');
      memo.last = next;
      const post = (server, headers = server.headers) => fetch(server.url, {
        method: 'POST', signal: AbortSignal.timeout(1000),
        headers: { 'content-type': 'application/json', ...Object.fromEntries(headers.map(h => [h.name, h.value])) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      if ((await post(next, previous.headers)).status !== 403) throw new Error('Old token accepted');
      if (${mode !== 'unlisted' && !awaitList && !fallbackCase?.listOnResumeOnly} ||
          (${Boolean(fallbackCase?.listOnResumeOnly)} && method === 'session/resume')) {
        const listed = await post(next);
        if (listed.status !== 200 || (await listed.json()).result?.tools?.map(t => t.name).join(',') !== 'eligible')
          throw new Error('Pre-bind discovery failed');
      }
      let oldRejected = false;
      try { const response = await post(previous); oldRejected = response.status === 403 || response.status === 404; }
      catch { oldRejected = true; }
      if (!oldRejected) throw new Error('Old bridge remained accessible');
      ${fallbackCase?.loadMissingAt ? `if (method === 'session/load' && attachIndex === ${fallbackCase.loadMissingAt}) {
        send({ id, error: { code: -32601, message: 'Method not found' } });
        continue;
      }` : ''}
      if (method === 'session/load') {
        const replayMode = ${JSON.stringify(replayMode)};
        const replayText = (kind, text) => {
          for (let i = 0; i < text.length; i += 3)
            update(kind, { content: { type: 'text', text: text.slice(i, i + 3) } });
        };
        const replayUser = (prompt, mismatch) => {
          for (const part of prompt ?? []) {
            if (part?.type === 'text') replayText('user_message_chunk', part.text);
            else if (part?.type === 'image')
              update('user_message_chunk', { content: { type: 'image', mimeType: part.mimeType,
                data: mismatch && part.data === 'AQ==' ? 'Ag==' : part.data } });
            else if (part?.type === 'resource')
              update('user_message_chunk', { content: { type: 'resource', resource: part.resource } });
          }
        };
        if (replayMode !== 'empty') {
          const turns = memo.turns ?? [];
          for (let i = 0; i < turns.length; i++) {
            if (replayMode === 'wrong-user') replayText('user_message_chunk', 'alpha');
            else replayUser(turns[i].prompt, replayMode === 'image-mismatch');
            replayText('agent_message_chunk',
              replayMode === 'old-answer' && i === turns.length - 1 ? 'stale-replayed-answer' : turns[i].answer);
          }
        }
        update('tool_call', { toolCallId: 'stale-tool-call', name: 'eligible', args: {}, rawInput: {}, status: 'pending' });
        update('tool_call_update', { toolCallId: 'stale-tool-call', status: 'completed' });
      }
      ${resumeReject ? `const listed = await post(next);
        if (listed.status !== 200 || (await listed.json()).result?.tools?.map(t => t.name).join(',') !== 'remaining')
          throw new Error('Rejected resume discovery failed');
        send({ id, error: { code: -32000, message: 'Resume rejected' } });
        continue;` : ''}
      ${fallbackCase?.code !== undefined ? `if (method === 'session/resume') {
        send({ id, error: { code: ${fallbackCase.code},
          message: ${JSON.stringify(fallbackCase.message ?? 'Method not found')} } });
        continue;
      }` : ''}
      ${fallbackCase?.loadFails ? `if (method === 'session/load') {
        send({ id, error: { code: -32000, message: 'Load failed' } });
        continue;
      }` : ''}
      respond(${attachReply});
      ${lateList ? `setTimeout(async () => {
        const listed = await post(next);
        if (listed.status !== 200 || (await listed.json()).result?.tools?.map(t => t.name).join(',') !== '${listedNames}')
          throw new Error('Delayed discovery failed');
      }, ${mode === 'delayed' ? 600 : 30});` : ''}
      ${mode === 'peer-close' ? 'setTimeout(() => process.exit(0), 30);' : ''}
      continue;
    }
    if (method === 'session/prompt') {
      const answer = params.prompt.some(part => part.text?.includes('gamma')) ? 'visible-three'
        : params.prompt.some(part => part.text?.includes('beta')) ? 'visible-two' : 'visible-one';
      (memo.turns ??= []).push({ prompt: params.prompt, answer });
      if (${effortMode} && params.prompt.some(part => part.text?.includes('beta')) && (model !== 'fake-pro' || effort !== '${expectedEffort}'))
        throw new Error('Wrong final model or effort: ' + model + ':' + effort);
      chunk('message', answer);
      respond({ stopReason: 'end_turn' });
      continue;
    }`, async ({ stream, transcript }) => {
      const firstSignal = new AbortController().signal;
      const firstStep = await host.bind(firstSignal);
      const tools = [structuredClone(host.tool), ...(withdrawnAt ? [structuredClone(host.extra)] : [])];
      const toolHistory = { tools: [{ ...structuredClone(host.tool), name: 'retired' }],
        updates: [{ messageId: 'change', additions: structuredClone(tools) }] };
      const input = reattachRequired || ['load-only', 'fallback-method'].includes(mode)
        ? [{ role: 'user', source: { kind: 'user' }, content: [
          ...(mode === 'fallback-load-fail-attachments'
            ? [{ type: 'file', attachment: { attachmentId: 'empty', bytes: 0 } }]
            : [{ type: 'image', attachment: { attachmentId: 'old' } }]),
          ...(mode === 'load-only' ? [{ type: 'file', attachment: { attachmentId: 'empty', bytes: 0 } }] : []),
          { type: 'text', text: 'alpha' }] }]
        : [user('alpha')];
      if (mode === 'confirmed') input.push({ id: 'change', role: 'developer', content: [
        { type: 'tool-removal', toolName: 'retired' }, { type: 'tool-addition', toolName: 'eligible' },
      ] });
      const first = await collect(stream('alpha', {
        signal: firstSignal, tools, toolHistory, messages: input,
        ...(effortMode ? { model: 'fake-pro', ...(mode === 'effort-restore' ? { reasoningEffort: 'max' } : {}) } : {}),
        ...precheckOptions,
      }));
      assert.equal(first.find(event => event.type === 'text-delta')?.text, 'visible-one');
      assert.deepEqual(first.at(-1), { type: 'finish', reason: { kind: 'stop' } });
      const secondController = new AbortController();
      const secondSignal = secondController.signal;
      const secondStep = await host.bind(secondSignal);
      const revokeAt = withdrawnAt || (mode === 'fallback-revoked' ? 3 : 0);
      if (revokeAt) {
        const get = host.services.tools.get;
        let reads = 0;
        host.services.tools.get = (name, owner) =>
          name === host.tool.name && ++reads >= revokeAt ? undefined : get(name, owner);
      }
      assert.notEqual(secondSignal, firstSignal);
      assert.notEqual(secondStep, firstStep);
      assert.equal(secondStep.declarations[0], firstStep.declarations[0]);
      const history = [...input, message('assistant', 'visible-one'), ...(mode === 'unconfirmed' ? [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'image', attachment: { attachmentId: 'new' } }] },
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'beta' }] },
      ] : [user('beta')])];
      const next = mode.endsWith('-change') ? { tools, toolHistory } : structuredClone({ tools, toolHistory });
      if (mode === 'schema-change') next.tools[0].parameters.properties = { query: { type: 'string' } };
      if (mode === 'history-change') next.toolHistory.updates[0].additions[0].parameters.title = 'changed';
      if (mode === 'no-effort') Object.setPrototypeOf(next.tools[0].parameters, null);
      if (revokeAt || reattachRequired) {
        await assert.rejects(collect(stream('beta', { signal: secondSignal, ...next, messages: history,
          ...precheckOptions })),
          { code: reattachRequired ? 'AGY_LOAD_REATTACH_REQUIRED' : 'AGY_TOOL_CONTEXT_UNAVAILABLE' });
        const rows = await transcript();
        assert.deepEqual(rows.filter(row => row.method === 'session/resume' || row.method === 'session/load')
          .map(row => row.method), attachMethods, 'failed reattachment must not add attempts');
        assert.equal(rows.filter(row => row.method === 'session/new').length, 1, 'failed reattachment must not cold-rebuild');
        assert.equal(rows.filter(row => row.method === 'session/prompt').length, 1, 'no second prompt may be sent');
        return;
      }
      let attemptSignal = secondSignal;
      let attemptEffort = mode === 'effort-switch' ? 'max' : undefined;
      if (['effort-reject', 'effort-revoke', 'effort-rebind', 'effort-cancel'].includes(mode)) {
        const before = await transcript();
        const firstPid = before.find(row => row.method === 'session/prompt').pid;
        const rejected = '__rejected_effort_input__';
        const failed = collect(stream(rejected, {
          signal: secondSignal, ...next, messages: [...history.slice(0, -1), user(rejected)],
          model: 'fake-pro', reasoningEffort: 'ultra',
        }));
        // The local rejection resumes on the first await; cancel or replace the capture before then.
        if (mode === 'effort-cancel') secondController.abort();
        else if (mode === 'effort-revoke') await host.bind(new AbortController().signal);
        else if (mode === 'effort-rebind') await host.bind(secondSignal);
        await assert.rejects(failed, { code: mode === 'effort-cancel' ? 'ABORTED' : 'AGY_EFFORT_UNAVAILABLE' });
        if (mode === 'effort-reject') {
          assert.doesNotThrow(() => process.kill(firstPid, 0), 'the verified tool session remains parked');
        } else {
          assert.throws(() => process.kill(firstPid, 0), { code: 'ESRCH' },
            'revoked authority or cancellation must not retain the tool session');
        }
        assert.deepEqual(await transcript(), before, 'a rejected local effort sends no config, attach or prompt request');
        if (mode !== 'effort-reject') return;
        attemptSignal = new AbortController().signal;
        await host.bind(attemptSignal);
        attemptEffort = 'max';
      }
      const pending = collect(stream('beta', {
        signal: attemptSignal, ...next, messages: history,
        ...(effortMode ? { model: 'fake-pro', ...(attemptEffort ? { reasoningEffort: attemptEffort } : {}) } : {}),
      }));
      next.tools[0].parameters.type = 'invalid'; // Must not alter the in-flight bridge's schema.
      const second = await pending;
      assert.deepEqual(second.filter(event => event.type === 'text-delta' || event.type === 'reasoning-delta')
        .map(event => [event.type, event.text]), [['text-delta', 'visible-two']]);
      assert.deepEqual(second.at(-1), { type: 'finish', reason: { kind: 'stop' } });
      const thirdInput = mode === 'fallback-method'
        ? { role: 'user', source: { kind: 'user' }, content: [
          { type: 'image', attachment: { attachmentId: 'current', name: 'current' } }, { type: 'text', text: 'gamma' }] }
        : user('gamma');
      if (thirdRound) {
        const thirdSignal = new AbortController().signal;
        await host.bind(thirdSignal);
        const third = await collect(stream('gamma', {
          signal: thirdSignal, ...structuredClone({ tools, toolHistory }),
          messages: [...history, message('assistant', 'visible-two'), thirdInput],
        }));
        assert.deepEqual(third.filter(event => event.type === 'text-delta' || event.type === 'reasoning-delta')
          .map(event => [event.type, event.text]), [['text-delta', 'visible-three']]);
        assert.deepEqual(third.at(-1), { type: 'finish', reason: { kind: 'stop' } });
      }
      const rows = await transcript();
      const opens = rows.filter(row => row.method === 'session/new');
      const resumes = rows.filter(row => row.method === 'session/resume');
      const loads = rows.filter(row => row.method === 'session/load');
      const prompts = rows.filter(row => row.method === 'session/prompt');
      assert.deepEqual(rows.filter(row => row.method === 'session/resume' || row.method === 'session/load')
        .map(row => row.method), attachMethods, 'attachments follow the advertised and rejected path');
      assert.equal(prompts.length, thirdRound ? 3 : 2, 'no speculative or duplicate prompt');
      const cold = !['confirmed', 'delayed', 'no-effort', 'effort-switch', 'effort-restore', 'effort-reject', 'load-only',
        'fallback-method', 'fallback-read', 'fallback-method-reuse-missing'].includes(mode);
      assert.equal(opens.length, cold || thirdCold ? 2 : 1, 'cold rebuild exactly once on failed reattachment');
      assert.equal(new Set(prompts.map(row => row.pid)).size, cold || thirdCold ? 2 : 1);
      if (!preRejected) assert.equal((loadMode ? loads : resumes)[0].pid, prompts[0].pid);
      if (fallbackCase && loads.length) {
        assert.equal(loads[0].pid, prompts[0].pid, 'fallback load stays on the same CLI');
        assert.ok(rows.findIndex(row => row.method === 'session/resume') <
          rows.findIndex(row => row.method === 'session/load'), 'load is attempted only after resume rejects');
      }
      if (effortMode) {
        const firstPromptIdx = rows.findIndex(row => row.method === 'session/prompt');
        const setIdx = rows.findIndex((row, idx) => idx > firstPromptIdx &&
          row.method === 'session/set_config_option' && row.configId === 'thought_level' && row.pid === prompts[0].pid);
        assert.ok(setIdx > firstPromptIdx && setIdx < rows.findIndex(row => row.method === 'session/resume'));
      }
      if (mode === 'effort-reject') {
        assert.deepEqual(rows.filter(row => row.method === 'session/set_config_option' && row.configId === 'thought_level')
          .map(row => [row.value, row.pid]), [['max', prompts[0].pid]],
          'only the corrected effort is sent to the original process');
      }
      const guidance = 'Only use tools from MCP server ';
      const firstText = prompts[0].prompt.map(part => part.text ?? '').join('');
      const secondText = prompts[1].prompt.map(part => part.text ?? '').join('');
      assert.equal(firstText.split(guidance).length, 2);
      assert.equal(secondText.split(guidance).length, 2);
      assert.match(secondText, /beta/);
      if (mode === 'effort-reject') {
        assert.deepEqual(prompts[1].prompt.filter(part => !part.text?.startsWith(guidance)),
          [{ type: 'text', text: 'beta' }], 'only the corrected input is sent, not the rejected one');
      }
      if (thirdRound) {
        const thirdText = prompts[2].prompt.map(part => part.text ?? '').join('');
        assert.match(thirdText, /gamma/);
        if (thirdCold) {
          assert.match(thirdText, /\[Past user\][\s\S]*alpha/);
          assert.match(thirdText, /\[Past assistant\][\s\S]*visible-one/);
          assert.match(thirdText, /beta/);
          assert.match(thirdText, /visible-two/);
        } else {
          assert.doesNotMatch(thirdText, /\[Past user\]|\[Past assistant\]|alpha|visible-one|visible-two/);
        }
        assert.doesNotMatch(thirdText, /stale-replayed-answer|stale-tool-call/);
        if (mode === 'fallback-method') {
          assert.deepEqual(host.reads, ['old', 'current'], 'each current image is read once');
          assert.deepEqual(prompts[0].prompt.filter(part => part.type === 'image'),
            [{ type: 'image', mimeType: 'image/png', data: 'AQ==' }]);
          assert.equal(prompts[1].prompt.filter(part => part.type === 'image').length, 0,
            'replayed old image is not re-sent on the second prompt');
          assert.deepEqual(prompts[2].prompt.filter(part => part.type === 'image'),
            [{ type: 'image', mimeType: 'image/png', data: 'Ag==' }]);
        }
      }
      if (mode === 'confirmed') {
        assert.match(firstText, /retired/);
        assert.doesNotMatch(secondText, /retired/);
      }
      if (cold) {
        assert.match(secondText, /\[Past user\][\s\S]*alpha/);
        assert.match(secondText, /\[Past assistant\][\s\S]*visible-one/);
      } else {
        assert.doesNotMatch(secondText, /alpha|visible-one|\[Past assistant\]/);
      }
      if (loadMode || (fallbackCase && loads.length)) {
        assert.doesNotMatch(secondText, /stale-replayed-answer|stale-tool-call/);
      }
      if (mode === 'unconfirmed') {
        assert.deepEqual(host.reads, ['new']);
        assert.deepEqual(prompts[1].prompt.filter(part => part.type === 'image'),
          [{ type: 'image', mimeType: 'image/png', data: 'AQ==' }]);
        assert.doesNotMatch(secondText, /historical attachment; bytes not replayed/);
      }
      if (mode === 'load-only') {
        assert.ok(prompts[0].prompt.some(part => part.type === 'image'), 'the first turn sent an image');
        assert.equal(prompts[0].prompt.find(part => part.type === 'resource')?.resource?.blob, '',
          'the first turn sent the empty file blob');
        assert.deepEqual(host.reads, ['old'], 'the answered image must not be read again');
        assert.deepEqual(host.fileReads, ['empty'], 'the answered empty file must not be read again');
        assert.equal(prompts[1].prompt.some(part => part.type === 'image' || part.type === 'resource'), false);
        assert.doesNotMatch(secondText, /historical attachment; bytes not replayed/);
      }
    }, host.ctx, { trace: true, maxProcesses: 1 });
  });
}

test('rejects a whole upstream error notice on end_turn but keeps normal replies mentioning 429', fakeCliTest, async () => {
  const quotaAttempt = '⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).';
  const authAttempt = '⚠️ API error (attempt 2): UNAUTHENTICATED (code 401): Token expired.';
  const replies = {
    locationPlain: 'This feature is not available in your location.',
    locationProse: '⚠ This feature is not available in your location.\nI completed the task.',
    locationQuote: '"⚠ This feature is not available in your location."',
    locationCase: '⚠ This feature is not available in your Location.',
    locationNoPeriod: '⚠ This feature is not available in your location',
    attemptprose: '⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Resource has been exhausted.\nThen I finished the task.',
    attemptplain: 'API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Resource has been exhausted.',
    attemptsame: '⚠️ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Resource has been exhausted. I switched to local data and verified all 12 rows.',
    attemptmismatch: '⚠️ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Token expired.',
    attemptSequenceProse: `${quotaAttempt}\r\n\r\n${authAttempt}\nThen I retried and finished.`,
    attemptSequenceUnknown: `${quotaAttempt}\r\n\r\n⚠ API error (attempt 2): RESOURCE_EXHAUSTED (code 500): backend overloaded`,
    quotaRepeatProse: 'API error: QUOTA_EXCEEDED QUOTA_EXCEEDED. Then I completed the task normally.',
    usagePlain: '5-hour usage limit reached.',
    usageProse: '⚠ 5-hour usage limit reached. I switched providers and finished the task.',
    usageMultiline: '⚠ Out of AI credits\n\nThen I used local data.',
    usageUnknownSuffix: '⚠ Usage limit reached. Resets in soon.',
    usageShort: '⚠ Usage limit reached',
    usageFiveHourShort: '⚠ 5-hour usage limit reached.',
    creditsShort: '⚠ Out of AI credits',
    streamProse: '⚠ The stream was interrupted. Please continue the task you were working on.\nThen I resumed and finished.',
    streamPlain: 'The stream was interrupted. Please continue the task you were working on.',
  };
  const notices = {
    locationSplit: ['\n⚠️ This feature is not available ', 'in your location.\n'],
    attempt: ['⚠️ API error (attempt 3): ', 'RESOURCE_EXHAUSTED (code 429): Resource has been exhausted...'],
    attemptSequence: [`${quotaAttempt}\r\n\r\n`, authAttempt],
    attemptSequenceInterrupted: [`${quotaAttempt}\r\n\r\n`, `${authAttempt}\n\n⚠️ The stream was `,
      'interrupted. Please continue the task you were working on.'],
    quotaExact: [quotaAttempt],
    authExact: [authAttempt],
    usageLimit: ['⚠️ 5-hour usage limit reached. Resets in 2h10m.'],
    usageSplit: ['⚠ 5-hour third-party ', 'usage limit reached. Resets in 2h10m.'],
    streamSplit: ['⚠️ The stream was ', 'interrupted. Please continue the task you were working on.'],
    duplicateCodes: ['API error: resource__exhausted RATE_LIMIT_EXCEEDED QUOTA_EXCEEDED 429 Too Many Requests'],
  };
  await withPeer(`
    const replies = ${JSON.stringify(replies)};
    const notices = ${JSON.stringify(notices)};
    if (method === 'session/prompt') {
      const text = params.prompt.at(-1).text;
      if (Object.hasOwn(replies, text)) {
        chunk('message', replies[text]);
        respond({ stopReason: 'end_turn' });
      } else if (Object.hasOwn(notices, text)) {
        for (const part of notices[text]) chunk('message', part);
        respond({ stopReason: 'end_turn' });
      } else if (text === 'warning') {
        chunk('message', '⚠️ API error: RESOURCE_EXHAUSTED (429)');
        respond({ stopReason: 'end_turn' });
      } else if (text === 'quota') {
        chunk('message', 'RESOURCE_EXHAUSTED: quota exceeded');
        respond({ stopReason: 'end_turn' });
      } else if (text === 'many') {
        chunk('message', '429 Too Many Requests');
        respond({ stopReason: 'end_turn' });
      } else if (text === 'normal') {
        chunk('message', 'The server returned 429 Too Many Requests; back off and retry.');
        respond({ stopReason: 'end_turn' });
      } else if (text === 'api404') {
        chunk('message', 'API error: the host returned 404, so I corrected the path and finished the edit.');
        respond({ stopReason: 'end_turn' });
      } else if (text === '429prose') {
        chunk('message', '429: the host rejected one call, so I used the documented fallback and finished.');
        respond({ stopReason: 'end_turn' });
      } else if (text === 'quotaprose') {
        chunk('message', 'Quota exceeded\\n\\nThen I explained the result.');
        respond({ stopReason: 'end_turn' });
      } else if (text === 'code429') {
        chunk('message', '⚠ RESOURCE_EXHAUSTED (code 429): quota exceeded');
        respond({ stopReason: 'end_turn' });
      } else if (text === 'executor') {
        chunk('message', '⚠️ AGENT EXECUTOR ERROR: process exited unexpectedly');
        respond({ stopReason: 'end_turn' });
      } else if (text === 'construct') {
        chunk('message', 'Failed to construct executor: missing workspace');
        respond({ stopReason: 'end_turn' });
      } else if (text === 'verify') {
        chunk('message', '⚠️ Verification Required.');
        respond({ stopReason: 'end_turn' });
      } else if (text === 'individual') {
        chunk('message', '⚠ Individual quota reached. Please upgrade your subscription to continue.');
        respond({ stopReason: 'end_turn' });
      } else if (text === 'multilinequota') {
        chunk('message', 'The quota check ran twice.\\nThen I used another tool.');
        respond({ stopReason: 'end_turn' });
      } else if (text === 'executorprose') {
        chunk('message', 'The executor failed to construct executor: then I used another tool.');
        respond({ stopReason: 'end_turn' });
      } else if (text === 'quotaplain') {
        chunk('message', 'The daily quota reached its limit for one tool, so I switched tools and finished.');
        respond({ stopReason: 'end_turn' });
      } else if (text === 'refusal') {
        chunk('message', '⚠️ API error: RESOURCE_EXHAUSTED');
        respond({ stopReason: 'refusal' });
      }
    }
  `, async ({ stream }) => {
    const expected = { code: 'AGY_UPSTREAM_ERROR',
      message: 'Antigravity CLI returned an upstream error notice instead of a reply.' };
    for (const text of ['warning', 'quota', 'many', 'code429', 'executor', 'construct', 'verify', 'individual',
      ...Object.keys(notices)]) {
      await assert.rejects(collect(stream(text)), expected);
    }
    const normal = await collect(stream('normal'));
    assert.equal(normal.find(event => event.type === 'text-delta').text,
      'The server returned 429 Too Many Requests; back off and retry.');
    assert.deepEqual(normal.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    for (const [key, reply] of [
      ['api404', 'API error: the host returned 404, so I corrected the path and finished the edit.'],
      ['429prose', '429: the host rejected one call, so I used the documented fallback and finished.'],
      ['quotaprose', 'Quota exceeded\n\nThen I explained the result.'],
      ['multilinequota', 'The quota check ran twice.\nThen I used another tool.'],
      ['executorprose', 'The executor failed to construct executor: then I used another tool.'],
      ['quotaplain', 'The daily quota reached its limit for one tool, so I switched tools and finished.'],
      ...Object.entries(replies),
    ]) {
      const result = await collect(stream(key));
      assert.equal(result.find(event => event.type === 'text-delta').text, reply);
      assert.deepEqual(result.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    }
    const refusal = await collect(stream('refusal'));
    assert.deepEqual(refusal.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  }, {}, { trace: true });
});
