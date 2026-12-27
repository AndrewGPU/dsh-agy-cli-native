import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { mkdtemp, readFile, realpath, rm, rmdir, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { spawnAgy } from '../rpc.js';
import { openSession } from '../models.js';

const fixture = fileURLToPath(new URL('../fixtures/agy.mjs', import.meta.url));
const secret = 'fake-secret-never-forward-this';
const posix = { skip: process.platform === 'win32' ? 'fixture uses a POSIX shebang' : false, timeout: 5000 };

async function start(t, { useDefaultBinary = false, permission } = {}) {
  const cwd = await realpath(dirname(fixture));
  let binDir;
  let command;
  if (useDefaultBinary) {
    binDir = await mkdtemp('/tmp/dsh-fake-agy-');
    command = join(binDir, 'agy');
    try { await symlink(fixture, command); }
    catch (error) { await rmdir(binDir); throw error; }
  }
  const originalEnv = process.env;
  let rpc;
  try {
    // spawnAgy calls spawn synchronously. Don't give it any real user environment.
    process.env = {
      PATH: [binDir, dirname(process.execPath)].filter(Boolean).join(delimiter),
      DSH_AGY_TEST_API_KEY: secret,
    };
    rpc = spawnAgy({}, { cwd, permission, ...(useDefaultBinary ? {} : { binary: fixture }) });
  } finally {
    process.env = originalEnv;
    t.after(async () => {
      try { await rpc?.close(); }
      finally {
        if (command) {
          await unlink(command);
          await rmdir(binDir);
        }
      }
    });
  }
  return { rpc, cwd };
}

const update = (sessionId, text) => ({
  sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
});

test('defaults launch agy with privacy flag and no inherited API key', posix, async (t) => {
  const { rpc, cwd } = await start(t, { useDefaultBinary: true });
  assert.deepEqual(await rpc.request('test/inspect'), {
    cwd, args: ['acp', '--stdio', '--disable-telemetry', '--sandbox',
      '--override_user_agent_name', 'antigravity/hub'], secretPresent: false,
  });
  assert.equal(rpc.closed, false);
  await rpc.close();
  assert.equal(rpc.closed, true);
  await rpc.close();
});

test('ACP handshake omits optional clientInfo', posix, async (t) => {
  const { rpc, cwd } = await start(t);
  const sent = [];
  const adapter = { request(method, params, options) {
    sent.push({ method, params });
    return rpc.request(method, params, options);
  } };
  await openSession(adapter, { cwd });
  assert.deepEqual(sent[0], { method: 'initialize', params: {
    protocolVersion: 1, clientCapabilities: {},
  } });
});

test('close keeps draining stdout while agy flushes after stdin EOF', { timeout: 5000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-agy-close-'));
  const marker = join(dir, 'flushed');
  const rpc = spawnAgy({}, { binary: process.execPath, args: ['-e', `
    const { once } = require('node:events');
    process.stdin.on('data', () => {
      process.stdout.write('{"jsonrpc":"2.0","id":1,"result":true}\\n');
    });
    once(process.stdin, 'end').then(() => {
      // Larger than a pipe buffer and not an ACP frame.
      process.stdout.write(Buffer.alloc(1024 * 1024, 0xff), error => {
        if (!error) require('node:fs').writeFileSync(process.argv[1], 'flushed');
      });
    });
  `, marker] });
  t.after(async () => {
    await rpc.close();
    await rm(dir, { recursive: true, force: true });
  });
  assert.equal(await rpc.request('test/ready'), true);
  await rpc.close();
  assert.equal(await readFile(marker, 'utf8'), 'flushed');
});

test('fragmented UTF-8 frames and batched lines route original params by session', posix, async (t) => {
  const { rpc } = await start(t);
  const primary = [];
  const secondary = [];
  const waiting = rpc.request('test/stall', { sessionId: 'unrelated-session' }, { onUpdate: (params) => secondary.push(params) });
  assert.deepEqual(await rpc.request('test/fragment', { sessionId: 'primary' }, { onUpdate: (params) => primary.push(params) }), { fragment: true });
  assert.deepEqual(primary, [update('primary', '你好'), update('primary', '第二条')]);
  assert.deepEqual(secondary, [update('unrelated-session', 'must not be forwarded')]);
  await rpc.request('test/release', { sessionId: 'unrelated-session' });
  assert.deepEqual(await waiting, { late: true });
});

test('denies peer permission requests and sanitizes errors and stderr', posix, async (t) => {
  const { rpc } = await start(t);
  assert.deepEqual(await rpc.request('test/permission', { sessionId: 'permission-test' }), {
    permission: { outcome: { outcome: 'cancelled' } }, error: null,
  });
  await assert.rejects(rpc.request('test/error', {
    message: `${secret} in CLI message`, detail: `${secret} in CLI data`, stderr: `${secret} in CLI stderr`,
  }), (error) => {
    assert.equal(error.code, 'RPC_REJECTED');
    assert.equal(error.rpcCode, -32000);
    assert.doesNotMatch(JSON.stringify(Object.getOwnPropertyDescriptors(error)), /fake-secret-never-forward-this|CLI (message|data|stderr)/);
    return true;
  });
  assert.equal(rpc.closed, false);
});

test('permission callback is scoped to active prompts and only existing allow_once options', posix, async (t) => {
  const seen = [];
  const selection = (optionId) => ({ outcome: { outcome: 'selected', optionId } });
  const cancelled = { permission: { outcome: { outcome: 'cancelled' } }, error: null };
  let select = 'allow';
  const { rpc } = await start(t, { permission: (params) => {
    seen.push(params.sessionId);
    if (select === 'mutate') {
      params.options.find((option) => option.optionId === 'always').kind = 'allow_once';
      return selection('always');
    }
    return selection(select);
  } });
  const sessionId = 'permission-test';
  const pending = (permissionSessionId = sessionId) => rpc.request('session/prompt', { sessionId, permissionSessionId });
  assert.deepEqual(await pending(), { permission: selection('allow'), error: null });
  for (select of ['always', 'missing', 'mutate']) assert.deepEqual(await pending(), cancelled);
  select = 'allow';
  assert.deepEqual(await pending('another-session'), cancelled);
  assert.deepEqual(await rpc.request('test/permission', { sessionId }), cancelled);
  assert.deepEqual(seen, Array(4).fill(sessionId));
});

test('notify is one-way and abort releases the request and ignores a late reply', posix, async (t) => {
  const { rpc } = await start(t);
  const controller = new AbortController();
  const sessionId = 'abort-non-prompt';
  rpc.notify('test/note', { note: 'one-way' });
  const rejected = assert.rejects(rpc.request('test/stall', { sessionId }, { signal: controller.signal }), {
    name: 'AbortError', code: 'ABORT_ERR',
  });
  assert.deepEqual(await rpc.request('test/barrier'), {
    held: [sessionId], received: [{ method: 'test/note', params: { note: 'one-way' } }],
  });
  controller.abort(secret);
  await rejected;
  assert.deepEqual(getEventListeners(controller.signal, 'abort'), []);
  assert.deepEqual(await rpc.request('test/release', { sessionId }), { released: true });
  assert.equal(rpc.closed, false);
});

for (const interrupt of ['abort', 'timeout']) {
  test(`prompt ${interrupt} closes the transport and removes signal listeners`, posix, async (t) => {
    const { rpc } = await start(t);
    await rpc.request('test/barrier'); // Exclude Node startup time from the short timeout.
    const controller = new AbortController();
    const sessionId = 'fake-stall';
    const request = rpc.request('session/prompt', { sessionId }, {
      signal: controller.signal, timeoutMs: interrupt === 'timeout' ? 100 : 3000,
    });
    const rejected = assert.rejects(request, { code: interrupt === 'timeout' ? 'TIMEOUT' : 'ABORT_ERR' });
    if (interrupt === 'abort') {
      assert.deepEqual((await rpc.request('test/barrier')).held, [sessionId]);
      controller.abort(secret);
    }
    await rejected;
    assert.equal(rpc.closed, true);
    assert.deepEqual(getEventListeners(controller.signal, 'abort'), []);
    await rpc.close();
    await assert.rejects(rpc.request('test/barrier'), { code: 'CLOSED' });
  });
}

test('close terminates lingering same-group descendants without harming other groups or hanging', posix, async (t) => {
  const outsider = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 10000)'], {
    detached: true, stdio: 'ignore',
  });
  t.after(() => { try { process.kill(-outsider.pid, 'SIGKILL'); } catch {} });
  const rpcUrl = new URL('../rpc.js', import.meta.url).href;
  const grandCode = 'process.on("SIGTERM", () => {}); setTimeout(() => process.exit(0), 10000); require("node:fs").writeSync(3, "ready");';
  const parentCode = `
    const { spawn } = require('node:child_process');
    const grand = spawn(process.execPath, ['-e', ${JSON.stringify(grandCode)}], {
      stdio: ['ignore', 'inherit', 'ignore', 'pipe'],
    });
    grand.stdio[3].once('data', () => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { grandPid: grand.pid } }) + '\\n', () => process.exit(1));
    });
  `;
  const result = await new Promise((resolve, reject) => {
    const driver = spawn(process.execPath, ['--input-type=module', '-e', `
      import { spawnAgy } from ${JSON.stringify(rpcUrl)};
      const rpc = spawnAgy({}, { binary: process.execPath, args: ['-e', ${JSON.stringify(parentCode)}] });
      const { grandPid } = await rpc.request('test/grandchild');
      await rpc.close();
      await rpc.close();
      console.log(JSON.stringify({ settled: true, grandPid }));
    `], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    driver.stdout.on('data', chunk => { stdout += chunk; });
    driver.stderr.on('data', chunk => { stderr += chunk; });
    driver.on('error', reject);
    driver.on('exit', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.signal, null);
  const { settled, grandPid } = JSON.parse(result.stdout.trim());
  t.after(() => { try { process.kill(grandPid, 'SIGKILL'); } catch {} });
  assert.equal(settled, true);
  assert.throws(() => process.kill(grandPid, 0), { code: 'ESRCH' });
  assert.doesNotThrow(() => process.kill(outsider.pid, 0));
});

const invalidUsage = [[101, 100], [-1, 100], [1.5, 100], ['1', 100], [1, 0], [1, 100.5]];

function idlePeer(t) {
  const rpc = spawnAgy({}, { binary: process.execPath, args: ['-e', `
    const { createInterface } = require('node:readline');
    const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');
    const invalid = ${JSON.stringify(invalidUsage)};
    createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (method !== 'session/prompt') { if (id !== undefined) send({ id, result: {} }); return; }
      const mode = params.sessionId;
      let count = 0;
      const update = u => send({ method: 'session/update', params: { sessionId: mode, update: u } });
      const usage = (used, size) => update({ sessionUpdate: 'usage_update', used, size });
      if (mode === 'usage-idle') setTimeout(() => send({ id, result: { late: true } }), 1600);
      const iv = setInterval(() => {
        count++;
        if (mode === 'keepalive') {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } });
          if (count === 8) { clearInterval(iv); send({ id, result: { ok: true, count } }); }
        } else if (mode === 'thought-keepalive') {
          update({ sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: count % 2 ? ' ' : ' \\n\\t' } });
          if (count === 10) { clearInterval(iv); send({ id, result: { ok: true, count } }); }
        } else if (mode === 'tool-keepalive') {
          if (count === 8) update({ sessionUpdate: 'tool_call', toolCallId: 'call-1', status: 'pending' });
          if (count === 20) update({ sessionUpdate: 'tool_call', toolCallId: 'call-2', status: 'pending' });
          if (count === 28) { clearInterval(iv); send({ id, result: { ok: true } }); }
        } else if (mode === 'noise') {
          update({ sessionUpdate: 'session_info_update', title: 'title-' + count });
          update({ sessionUpdate: 'available_commands_update', availableCommands: [] });
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } });
          update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '' } });
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'in_progress' });
          update({ sessionUpdate: 'tool_call', status: 'pending' });
          if (count === 10) { clearInterval(iv); send({ id, result: { late: true } }); }
        } else if (mode === 'usage-change') {
          if (count === 5) usage(5, 100);
          if (count === 10) usage(6, 100);
          if (count === 15) { clearInterval(iv); send({ id, result: { ok: true } }); }
        } else if (mode === 'stall-after-deltas') {
          if (count <= 4) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } });
          else clearInterval(iv);
        } else if (count % 2) usage(10, 100 + ((count >> 1) % 2));
        else usage(...invalid[((count >> 1) - 1) % invalid.length]);
      }, 50);
    });
  `] });
  t.after(() => rpc.close());
  return rpc;
}

test('prompt idle timer refreshes on text and changed usage but not repeated or malformed usage', { timeout: 8000 }, async (t) => {
  const rpc = idlePeer(t);
  await rpc.request('test/barrier'); // Exclude Node startup time from the short timeout.
  const text = [];
  assert.deepEqual(await rpc.request('session/prompt', { sessionId: 'keepalive' }, {
    timeoutMs: 250, onUpdate: p => text.push(p),
  }), { ok: true, count: 8 });
  assert.equal(text.length, 8);
  const usage = [];
  assert.deepEqual(await rpc.request('session/prompt', { sessionId: 'usage-change' }, {
    timeoutMs: 400, onUpdate: p => usage.push(p),
  }), { ok: true });
  assert.deepEqual(usage.map(p => [p.update.used, p.update.size]), [[5, 100], [6, 100]]);
  await assert.rejects(rpc.request('session/prompt', { sessionId: 'stall-after-deltas' }, { timeoutMs: 250 }), { code: 'TIMEOUT' });
  assert.equal(rpc.closed, true);

  const idle = idlePeer(t); await idle.request('test/barrier');
  const seen = [];
  await assert.rejects(idle.request('session/prompt', { sessionId: 'usage-idle' }, {
    timeoutMs: 650, onUpdate: p => seen.push(p),
  }), { code: 'TIMEOUT' });
  assert.equal(idle.closed, true);
  assert.ok(seen.some(p => p.update.used === 10 && p.update.size === 100)
    && seen.some(p => p.update.used === 10 && p.update.size === 101)
    && seen.some(p => invalidUsage.some(([used, size]) => p.update.used === used && p.update.size === size)));
});

test('prompt idle timer refreshes on spaced thought and new tool calls', { timeout: 8000 }, async (t) => {
  const thoughts = [];
  const thinking = idlePeer(t);
  await thinking.request('test/barrier');
  assert.deepEqual(await thinking.request('session/prompt', { sessionId: 'thought-keepalive' }, {
    timeoutMs: 300, onUpdate: p => thoughts.push(p.update),
  }), { ok: true, count: 10 });
  assert.equal(thoughts.length, 10);
  assert.ok(thoughts.every(u => u.sessionUpdate === 'agent_thought_chunk' &&
    typeof u.content.text === 'string' && u.content.text.length > 0 && u.content.text.trim() === ''));

  const tool = idlePeer(t);
  await tool.request('test/barrier');
  assert.deepEqual(await tool.request('session/prompt', { sessionId: 'tool-keepalive' }, { timeoutMs: 800 }),
    { ok: true });
});

test('prompt idle timer is not extended by metadata, empty chunks, or repeated in_progress', { timeout: 5000 }, async (t) => {
  const rpc = idlePeer(t);
  await rpc.request('test/barrier');
  const delivered = [];
  await assert.rejects(rpc.request('session/prompt', { sessionId: 'noise' }, {
    timeoutMs: 250, onUpdate: params => delivered.push(params.update),
  }), { code: 'TIMEOUT' });
  assert.equal(rpc.closed, true);
  assert.ok(delivered.some(u => u.sessionUpdate === 'tool_call_update' && u.status === 'in_progress'),
    'ignored tool_call_update is still delivered to onUpdate');
  assert.ok(delivered.some(u => u.sessionUpdate === 'tool_call' && u.toolCallId === undefined),
    'ignored tool_call without an ID is still delivered to onUpdate');
});

test('holdPromptIdle pauses only the current prompt and ignores a stale release', posix, async (t) => {
  const { rpc } = await start(t);
  await rpc.request('test/barrier');
  const sessionId = 'fake-stall';
  const oldSignal = new AbortController();
  const finished = rpc.request('session/prompt', { sessionId });
  const releaseOld = rpc.holdPromptIdle(sessionId, oldSignal.signal);
  assert.deepEqual(await rpc.request('test/release', { sessionId }), { released: true });
  assert.deepEqual(await finished, { late: true });
  const updates = [];
  const first = new AbortController();
  const second = new AbortController();
  const pending = rpc.request('session/prompt', { sessionId }, {
    timeoutMs: 1, onUpdate: (params) => updates.push(params),
  });
  const timedOut = assert.rejects(pending, { code: 'TIMEOUT' });
  const releaseFirst = rpc.holdPromptIdle(sessionId, first.signal);
  const releaseSecond = rpc.holdPromptIdle(sessionId, second.signal);
  rpc.holdPromptIdle('other', first.signal)();
  const already = new AbortController();
  already.abort();
  rpc.holdPromptIdle(sessionId, already.signal)();
  oldSignal.abort();
  releaseOld();
  assert.equal(getEventListeners(first.signal, 'abort').length, 1);
  assert.deepEqual((await rpc.request('test/barrier')).held, [sessionId]);
  assert.deepEqual(await rpc.request('test/fragment', { sessionId }), { fragment: true });
  assert.deepEqual(updates, [update(sessionId, '你好'), update(sessionId, '第二条')]);
  releaseFirst();
  releaseFirst();
  assert.deepEqual(await rpc.request('test/fragment', { sessionId }), { fragment: true });
  assert.equal(rpc.closed, false);
  second.abort();
  await timedOut;
  releaseSecond();
  assert.equal(rpc.closed, true);
  assert.deepEqual(getEventListeners(first.signal, 'abort'), []);
  assert.deepEqual(getEventListeners(second.signal, 'abort'), []);
  assert.deepEqual(getEventListeners(oldSignal.signal, 'abort'), []);
});
