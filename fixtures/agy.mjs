#!/usr/bin/env node
// Standalone JSON-RPC/ACP peer for offline tests. Launch by absolute path.
import { createInterface } from 'node:readline';

const id = 'fake-session';
const rpc = (data) => ({ jsonrpc: '2.0', ...data });
const frame = (data) => `${JSON.stringify(rpc(data))}\n`;
const send = (data) => process.stdout.write(frame(data));
const done = (id, result) => send({ id, result });
const update = (sessionId, text) => ({
  method: 'session/update',
  params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
});
const held = new Map();
const received = [];
const permissions = new Map();
let nextPermission = 0;
let promptCount = 0;
let sessionCount = 0;
const models = [{ value: 'fake-fast', name: 'Fake Fast' }, { value: 'fake-pro', name: 'Fake Pro' }];
const efforts = {
  'fake-fast': [{ value: 'high', name: 'High' }, { value: 'low', name: 'Low' }],
  'fake-pro': [{ value: 'high', name: 'High' }, { value: 'medium', name: 'Medium' }],
};
let model = 'fake-fast';
let effort = 'low';
const configOptions = () => [
  { id: 'model', name: 'Model', type: 'select', currentValue: model, options: models },
  { id: 'thought_level', name: 'Thinking', type: 'select', currentValue: effort, options: efforts[model] },
];

function askPermission(requestId, sessionId) {
  const permissionId = `permission-${++nextPermission}`;
  permissions.set(permissionId, requestId);
  send({ id: permissionId, method: 'session/request_permission', params: {
    sessionId,
    toolCall: { toolCallId: 'fake-tool', title: 'Fake tool', status: 'pending' },
    options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' },
      { optionId: 'always', kind: 'allow_always', name: 'Always allow' },
      { optionId: 'reject', kind: 'reject_once', name: 'Reject' }],
  } });
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (!line.trim()) continue;
  const { id: requestId, method, params, result, error } = JSON.parse(line);
  if (!method) {
    if (permissions.has(requestId)) {
      done(permissions.get(requestId), { permission: result ?? null, error: error ?? null });
      permissions.delete(requestId);
    }
    continue;
  }
  switch (method) {
    case 'initialize':
      done(requestId, { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } }, authMethods: [] });
      break;
    case 'session/new':
      sessionCount++;
      promptCount = 0;
      model = 'fake-fast';
      effort = 'low';
      done(requestId, { sessionId: id, configOptions: configOptions() });
      break;
    case 'session/set_config_option': {
      const option = configOptions().find(({ id }) => id === params.configId);
      if (params.sessionId === id && option?.options.some(({ value }) => value === params.value)) {
        if (params.configId === 'model') {
          model = params.value;
          effort = model === 'fake-pro' ? 'medium' : 'low';
        } else if (params.configId === 'thought_level') effort = params.value;
      }
      done(requestId, { configOptions: configOptions() });
      break;
    }
    case 'session/prompt': {
      const { sessionId, permissionSessionId } = params;
      promptCount++;
      if (sessionId === 'fake-stall') held.set(sessionId, requestId);
      else if (permissionSessionId !== undefined) askPermission(requestId, permissionSessionId);
      else {
        const text = (params.prompt ?? []).map((part) => part.text ?? '').join('');
        if (text.includes('test:stats')) {
          send(update(sessionId, 'stats:'));
          send(update(sessionId, JSON.stringify({ pid: process.pid, sessionCount, promptCount, textLength: text.length,
            model, effort })));
        } else send(update(sessionId, 'fake reply'));
        done(requestId, { stopReason: 'end_turn' });
      }
      break;
    }
    case 'test/inspect':
      done(requestId, {
        args: process.argv.slice(2), cwd: process.cwd(),
        secretPresent: Object.hasOwn(process.env, 'DSH_AGY_TEST_API_KEY'),
      });
      break;
    case 'test/fragment': {
      const text = '你好';
      const data = Buffer.from(frame(update(params.sessionId, text)));
      const split = data.indexOf(Buffer.from(text)) + 1;
      process.stdout.write(data.subarray(0, split));
      await new Promise((resolve) => setTimeout(resolve, 20));
      process.stdout.write(Buffer.concat([data.subarray(split), Buffer.from(
        frame(update('unrelated-session', 'must not be forwarded')) +
        frame(update(params.sessionId, '第二条')) + frame({ id: requestId, result: { fragment: true } }),
      )]));
      break;
    }
    case 'test/permission':
      askPermission(requestId, params.sessionId);
      break;
    case 'test/error':
      process.stderr.write(`${params.stderr}\n`);
      send({ id: requestId, error: { code: -32000, message: params.message, data: { detail: params.detail } } });
      break;
    case 'test/stall':
      held.set(params.sessionId, requestId);
      break;
    case 'test/release':
      if (held.has(params.sessionId)) {
        done(held.get(params.sessionId), { late: true });
        held.delete(params.sessionId);
      }
      done(requestId, { released: true });
      break;
    case 'test/barrier':
      done(requestId, { held: [...held.keys()], received });
      break;
    default:
      if (requestId === undefined) received.push({ method, params });
      else send({ id: requestId, error: { code: -32601, message: 'Method not found' } });
  }
}
