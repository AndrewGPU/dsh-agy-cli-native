import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { mkdtemp, readFile, realpath, rm, rmdir, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { spawnAgy } from '../rpc.js';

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

test('defaults launch agy with ACP stdio and no inherited API key', posix, async (t) => {
  const { rpc, cwd } = await start(t, { useDefaultBinary: true });
  assert.deepEqual(await rpc.request('test/inspect'), {
    cwd, args: ['acp', '--stdio', '--disable-telemetry', '--sandbox'], secretPresent: false,
  });
  assert.equal(rpc.closed, false);
  await rpc.close();
  assert.equal(rpc.closed, true);
  await rpc.close();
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
