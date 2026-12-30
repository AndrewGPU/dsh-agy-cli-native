import assert from 'node:assert/strict';
import test from 'node:test';
import { openSession } from '../models.js';

const model = (value, name = value) => ({ value, name });

function fakeRpc(onSet, session = undefined) {
  const calls = [];
  const rpc = {
    calls, closed: false,
    async request(method, params, options = {}) {
      calls.push({ method, params, timeoutMs: options.timeoutMs, signal: options.signal });
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
      if (method === 'session/new') return session ?? {
        sessionId: 'fake-session',
        configOptions: [{
          id: 'model', type: 'select', currentValue: 'fake-fast',
          options: [model('fake-fast'), model('fake-timeout'), model('fake-reject'), model('fake-pro')],
        }, {
          id: 'thought_level', type: 'select', currentValue: 'low', options: [model('low')],
        }],
      };
      if (method === 'session/set_config_option') return onSet(params, options, calls, rpc);
      throw new Error(`unexpected ${method}`);
    },
  };
  return rpc;
}

const configFor = value => [{
  id: 'model', type: 'select', currentValue: value,
  options: [model('fake-fast'), model('fake-timeout'), model('fake-reject'), model('fake-pro')],
}, ...(value === 'fake-pro' ? [{
  id: 'thought_level', type: 'select', currentValue: 'careful',
  options: [model('careful', 'Careful'), model('deep', 'Deep')],
}] : value === 'fake-fast' ? [{
  id: 'thought_level', type: 'select', currentValue: 'low', options: [model('low', 'Low')],
}] : [])];

const abortError = () => Object.assign(new Error('cancelled'), { code: 'ABORT_ERR' });
const waitForSignal = options => new Promise((resolve, reject) => {
  const fail = () => reject(abortError());
  if (options.signal?.aborted) fail();
  else options.signal?.addEventListener('abort', fail, { once: true });
});

test('model catalog probes time out independently and skip only that model', async () => {
  const rpc = fakeRpc((params, options) => {
    assert.ok(options.signal instanceof AbortSignal);
    if (params.value === 'fake-timeout') return waitForSignal(options);
    if (params.value === 'fake-reject') throw Object.assign(new Error('not selectable'), { code: 'RPC_REJECTED', rpcCode: -32000 });
    return { configOptions: configFor(params.value) };
  });
  const session = await openSession(rpc, { cwd: '/tmp' });
  const catalog = await session.discoverCatalog(new AbortController().signal, { probeTimeoutMs: 25 });
  assert.deepEqual(catalog.models.map(({ id, reasoning }) => [id, reasoning?.efforts.map(e => e.id)]), [
    ['fake-fast', ['low']],
    ['fake-timeout', undefined],
    ['fake-reject', undefined],
    ['fake-pro', ['careful', 'deep']],
  ]);
  assert.equal(catalog.incomplete, true);
  assert.deepEqual(catalog.incompleteDiagnostics, { effortProbeTimeouts: 1, unconfirmedModels: 0 });
  const probes = rpc.calls.filter(call => call.method === 'session/set_config_option');
  assert.deepEqual(probes.map(call => call.params.value), ['fake-timeout', 'fake-reject', 'fake-pro']);
  assert.ok(rpc.calls.every(call => call.timeoutMs === undefined));
  assert.equal(rpc.closed, false);
});

test('an unconfirmed successful probe marks only its model incomplete', async () => {
  const rpc = fakeRpc(params => params.value === 'fake-reject'
    ? { configOptions: configFor('fake-fast') } : { configOptions: configFor(params.value) });
  const catalog = await (await openSession(rpc, { cwd: '/tmp' }))
    .discoverCatalog(new AbortController().signal, { probeTimeoutMs: 100 });
  assert.equal(catalog.incomplete, true);
  assert.deepEqual(catalog.incompleteDiagnostics, { effortProbeTimeouts: 0, unconfirmedModels: 1 });
  assert.equal(catalog.models.find(row => row.id === 'fake-reject').reasoning, undefined);
  assert.deepEqual(catalog.models.find(row => row.id === 'fake-pro').reasoning.efforts.map(e => e.id), ['careful', 'deep']);
});

test('RPC refusals and successful probes do not mark the catalog incomplete', async () => {
  const rejecting = fakeRpc(() => {
    throw Object.assign(new Error('not selectable'), { code: 'RPC_REJECTED', rpcCode: -32000 });
  });
  const rejected = await (await openSession(rejecting, { cwd: '/tmp' }))
    .discoverCatalog(new AbortController().signal, { probeTimeoutMs: 25 });
  assert.notEqual(rejected.incomplete, true);
  assert.equal(rejected.incompleteDiagnostics, undefined);

  const succeeding = fakeRpc(params => ({ configOptions: configFor(params.value) }));
  const succeeded = await (await openSession(succeeding, { cwd: '/tmp' }))
    .discoverCatalog(new AbortController().signal, { probeTimeoutMs: 25 });
  assert.notEqual(succeeded.incomplete, true);
});

test('an unsupported setter still stops further catalog probes', async () => {
  const rpc = fakeRpc((params, options, calls) => {
    if (params.value === 'fake-timeout') return waitForSignal(options);
    if (params.value === 'fake-reject') throw Object.assign(new Error('unsupported'), { code: 'RPC_REJECTED', rpcCode: -32601 });
    return { configOptions: configFor(params.value) };
  });
  const session = await openSession(rpc, { cwd: '/tmp' });
  const catalog = await session.discoverCatalog(new AbortController().signal, { probeTimeoutMs: 25 });
  assert.equal(catalog.models.find(row => row.id === 'fake-pro').reasoning, undefined);
  const probes = rpc.calls.filter(call => call.method === 'session/set_config_option');
  assert.deepEqual(probes.map(call => call.params.value), ['fake-timeout', 'fake-reject']);
});

test('caller abort, closed rpc, transport and -32800 remain fatal for catalog probes', async () => {
  const session = await openSession(fakeRpc((params, options) => waitForSignal(options)), { cwd: '/tmp' });
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(session.discoverCatalog(preAborted.signal, { probeTimeoutMs: 25 }), { name: 'AbortError' });

  const during = new AbortController();
  const pending = session.discoverCatalog(during.signal, { probeTimeoutMs: 250 });
  setTimeout(() => during.abort(), 10);
  await assert.rejects(pending, error => error.name === 'AbortError' || error.code === 'ABORT_ERR');

  for (const [code, rpcCode] of [['ABORT_ERR'], ['TIMEOUT'], ['TRANSPORT'], ['RPC_REJECTED', -32800]]) {
    const rpc = fakeRpc((params, options, calls, self) => {
      self.closed = true;
      throw Object.assign(new Error(code), { code, ...(rpcCode && { rpcCode }) });
    });
    const failing = await openSession(rpc, { cwd: '/tmp' });
    await assert.rejects(failing.discoverCatalog(new AbortController().signal, { probeTimeoutMs: 25 }), { code });
  }
});

test('select distinguishes an empty model catalog from a missing requested model without selecting or prompting', async () => {
  const cases = [
    [{ sessionId: 'empty', configOptions: [] }, 'AGY_EMPTY_CATALOG'],
    [{ sessionId: 'legacy-empty', models: { availableModels: [] } }, 'AGY_EMPTY_CATALOG'],
    [{ sessionId: 'missing', configOptions: [{
      id: 'model', type: 'select', currentValue: 'fake-fast', options: [model('fake-fast')],
    }] }, 'AGY_MODEL_UNAVAILABLE'],
    [{ sessionId: 'legacy-missing', models: {
      currentModelId: 'fake-fast', availableModels: [{ modelId: 'fake-fast', name: 'fake-fast' }],
    } }, 'AGY_MODEL_UNAVAILABLE'],
  ];
  for (const [config, code] of cases) {
    const rpc = fakeRpc(() => assert.fail('must not change the selected model'), config);
    const session = await openSession(rpc, { cwd: '/tmp' });
    await assert.rejects(session.select('missing-model', undefined, new AbortController().signal), { code });
    assert.deepEqual(rpc.calls.map(call => call.method), ['initialize', 'session/new'],
      'a rejected model must not send a selection or prompt request');
  }
});
