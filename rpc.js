import { spawn } from 'node:child_process';
import { addAbortListener } from 'node:events';

const MAX_FRAME = 24 * 1024 * 1024;
const MAX_PENDING = 64;
const CLOSE_GRACE_MS = 250;
// This official ACP flag overrides only the user-agent *name*, not the full HTTP UA.
const USER_AGENT_NAME = 'antigravity/hub';
const DEFAULT_ARGS = ['acp', '--stdio', '--disable-telemetry', '--sandbox',
  '--override_user_agent_name', USER_AGENT_NAME];
const ERRORS = {
  NOT_FOUND: 'Agy executable or working directory not found',
  SPAWN_FAILED: 'Could not launch Agy',
  TRANSPORT: 'Agy transport disconnected',
  PROTOCOL: 'Invalid Agy ACP message',
  TIMEOUT: 'Agy request timed out',
  RPC_REJECTED: 'Agy rejected the request',
  CLOSED: 'Agy transport is closed',
  PROMPT_BUSY: 'An Agy prompt is already running',
  INVALID_REQUEST: 'Invalid Agy request',
  LIMIT: 'Agy transport limit exceeded',
  ABORT_ERR: 'Agy request cancelled',
};

function failure(code) {
  const error = Object.assign(new Error(ERRORS[code]), { code });
  if (code === 'ABORT_ERR') error.name = 'AbortError';
  return error;
}

function childEnvironment() {
  // An own undefined entry prevents Node's special coverage-path propagation.
  const env = { NODE_V8_COVERAGE: undefined };
  const allowed = [
    'HOME', 'PATH', 'USER', 'LOGNAME', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE',
    'TMPDIR', 'TMP', 'TEMP', 'XDG_CONFIG_HOME',
    'SystemRoot', 'windir', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  ];
  for (const key of allowed) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  if (process.platform === 'win32' && env.PATH === undefined && process.env.Path !== undefined) env.PATH = process.env.Path;
  return env;
}

export function spawnAgy(_ctx, {
  binary = 'agy', cwd, args = DEFAULT_ARGS, permission,
} = {}) {
  const detached = process.platform !== 'win32';
  let child;
  try {
    // DSH's subprocess service merges a parent base; ACP needs an exact allowlist.
    child = spawn(binary, args, {
      cwd, env: childEnvironment(), shell: false, windowsHide: true,
      ...(detached ? { detached: true } : {}),
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  } catch (error) {
    throw failure(error?.code === 'ENOENT' ? 'NOT_FOUND' : 'SPAWN_FAILED');
  }
  const groupId = detached && Number.isSafeInteger(child.pid) && child.pid > 1 ? child.pid : null;
  let groupActive = groupId !== null;
  let phase = 'idle';

  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const pending = new Map();
  let nextId = 1;
  let prompt = null;
  let partial;
  let partialSize = 0;
  let closeCause;
  let exited = false;
  let timer;
  let resolveClosed;
  const closedDone = new Promise(resolve => { resolveClosed = resolve; });

  function settle(entry, error, result) {
    if (!pending.delete(entry.id)) return;
    if (prompt === entry) prompt = null;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.abortListener?.[Symbol.dispose]();
    if (error) entry.reject(error);
    else entry.resolve(result);
  }

  function finishClose() {
    if (phase === 'done') return;
    phase = 'done';
    groupActive = false;
    clearTimeout(timer);
    timer = undefined;
    child.stdin.destroy();
    // A descendant can hold stdout open after agy exits; don't wait for pipe EOF here.
    child.stdout.destroy();
    child.unref();
    resolveClosed();
  }

  function signalProcess(signal) {
    if (groupId !== null) {
      if (!groupActive) return false;
      try {
        process.kill(-groupId, signal);
        return true;
      } catch (error) {
        if (error?.code === 'ESRCH') { groupActive = false; return false; }
        return true;
      }
    }
    if (exited || signal === 0) return false;
    try { child.kill(signal); return true; } catch { return false; }
  }

  function scheduleClose(fn, keepAlive = false) {
    clearTimeout(timer);
    timer = setTimeout(fn, CLOSE_GRACE_MS);
    if (!keepAlive) timer.unref();
  }

  function terminate(signal = 'SIGTERM') {
    if (phase === 'done') return;
    phase = signal === 'SIGKILL' ? 'kill' : 'term';
    if (!signalProcess(signal)) return finishClose();
    scheduleClose(() => (signal === 'SIGKILL' ? finishClose() : terminate('SIGKILL')), exited && groupActive);
  }

  function stop(error) {
    if (closeCause) return;
    closeCause = error;
    for (const entry of pending.values()) settle(entry, error);
    partial = undefined;
    partialSize = 0;
    child.stdout.off('data', onData);
    // Discard output without breaking agy's writes during its EOF shutdown.
    child.stdout.resume();
    clearTimeout(timer);
    timer = undefined;
    if (exited) return terminate();
    // Flush a queued session/cancel before escalating from EOF to TERM to KILL.
    phase = 'eof';
    child.stdin.end();
    scheduleClose(terminate);
  }

  function send(message) {
    if (closeCause) throw closeCause;
    let wire;
    try { wire = JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'; }
    catch { throw failure('INVALID_REQUEST'); }
    const size = Buffer.byteLength(wire);
    if (size > MAX_FRAME) throw failure('LIMIT');
    if (closeCause) throw closeCause;
    if (child.stdin.writableLength + size > MAX_FRAME) stop(failure('LIMIT'));
    if (!closeCause) {
      try { child.stdin.write(wire); }
      catch { stop(failure('TRANSPORT')); }
    }
    if (closeCause) throw closeCause;
  }

  function notify(method, params = {}) {
    if (typeof method !== 'string' || !method) throw failure('INVALID_REQUEST');
    send({ method, params });
  }

  function interruptPrompt(entry, error) {
    settle(entry, error);
    try { notify('session/cancel', { sessionId: entry.sessionId }); } catch { /* still close */ }
    stop(failure('CLOSED'));
  }

  function arm(entry) {
    // A host execution pauses this prompt's idle clock; updates must not restart it.
    if (entry.holds) return;
    if (entry.timer) {
      entry.timer.refresh();
      return;
    }
    entry.timer = setTimeout(() => {
      const error = failure('TIMEOUT');
      if (entry === prompt) interruptPrompt(entry, error);
      else stop(error);
    }, entry.timeoutMs).unref();
  }

  function holdPromptIdle(sessionId, signal) {
    const active = prompt;
    if (!active || active.sessionId !== sessionId || !(signal instanceof AbortSignal) || signal.aborted) return () => {};
    active.holds = (active.holds || 0) + 1;
    clearTimeout(active.timer);
    active.timer = undefined;
    let done = false;
    let listener;
    const release = () => {
      if (done) return;
      done = true;
      listener?.[Symbol.dispose]();
      active.holds -= 1;
      if (!active.holds && prompt === active && pending.has(active.id)) arm(active);
    };
    listener = addAbortListener(signal, release);
    return release;
  }

  async function request(method, params = {}, { signal, timeoutMs = 30000, onUpdate } = {}) {
    if (signal?.aborted) throw failure('ABORT_ERR');
    if (closeCause) throw closeCause;
    const isPrompt = method === 'session/prompt';
    const sessionId = typeof params?.sessionId === 'string' && params.sessionId ? params.sessionId : null;
    if (typeof method !== 'string' || !method || !Number.isFinite(timeoutMs) || timeoutMs < 1 ||
        timeoutMs > 2_147_483_647 || (isPrompt && !sessionId)) throw failure('INVALID_REQUEST');
    if (isPrompt && prompt) throw failure('PROMPT_BUSY');
    if (pending.size >= MAX_PENDING) throw failure('LIMIT');
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const entry = { id, method, sessionId, timeoutMs, onUpdate, resolve, reject };
      if (signal != null) {
        try {
          entry.abortListener = addAbortListener(signal, () => {
            if (entry === prompt) interruptPrompt(entry, failure('ABORT_ERR'));
            else settle(entry, failure('ABORT_ERR'));
          });
        } catch {
          reject(failure('INVALID_REQUEST'));
          return;
        }
      }
      pending.set(id, entry);
      if (isPrompt) prompt = entry;
      arm(entry);
      try { send({ id, method, params }); } catch (error) { settle(entry, error); }
    });
  }

  function permissionResult(params) {
    const cancelled = { outcome: { outcome: 'cancelled' } };
    const active = prompt;
    if (!active || active.sessionId !== params?.sessionId || typeof permission !== 'function') return cancelled;
    // Snapshot the exact options from this request before the consumer callback runs.
    const options = new Map();
    if (Array.isArray(params.options)) {
      for (const option of params.options) {
        const id = option?.optionId;
        if (typeof id === 'string' && id) options.set(id, !options.has(id) && option.kind === 'allow_once');
      }
    }
    try {
      const decision = permission(params);
      if (typeof decision?.then === 'function') {
        Promise.resolve(decision).catch(() => {});
        return cancelled;
      }
      const selected = decision?.outcome;
      const id = selected?.optionId;
      if (prompt === active && selected?.outcome === 'selected' && options.get(id) === true) {
        return { outcome: { outcome: 'selected', optionId: id } };
      }
    } catch { /* permission failures default to denial */ }
    return cancelled;
  }

  // Only new progress may extend a prompt's idle clock: non-empty text or
  // thought deltas, a tool_call with a non-empty ID, or a valid usage_update
  // whose used value changed. Metadata, tool_call_update, empty or non-text
  // chunks, repeats, and malformed usage are still delivered to onUpdate but
  // cannot keep a stalled prompt alive. The MCP bridge observes tool_call and
  // rejects duplicates (closing the prompt) while capping accepted calls at
  // 256, so RPC does not keep a second set of tool call IDs.
  function refreshesPromptIdle(entry, params) {
    const update = params?.update;
    if (update?.sessionUpdate === 'usage_update') {
      const { used, size } = update;
      if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(size) || size <= 0 || used > size) return false;
      if (entry.usageUsed === used) return false;
      entry.usageUsed = used;
      return true;
    }
    if (update?.sessionUpdate === 'agent_message_chunk' || update?.sessionUpdate === 'agent_thought_chunk') {
      return update.content?.type === 'text' &&
        typeof update.content.text === 'string' && update.content.text.length > 0;
    }
    return update?.sessionUpdate === 'tool_call' &&
      typeof update.toolCallId === 'string' && update.toolCallId.length > 0;
  }

  function deliverUpdate(entry, params, sessionId) {
    if (!pending.has(entry.id) || entry.sessionId !== sessionId) return;
    if (entry === prompt && refreshesPromptIdle(entry, params)) arm(entry);
    const { onUpdate } = entry;
    if (typeof onUpdate !== 'function') return;
    try {
      const result = onUpdate(params);
      if (result != null && (typeof result === 'object' || typeof result === 'function')) {
        Promise.resolve(result).catch(() => {});
      }
    } catch { /* isolate subscribers from framing and request settlement */ }
  }

  function processFrame(frame) {
    const line = decoder.decode(frame);
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    const protocolError = () => stop(failure('PROTOCOL'));
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') return protocolError();
    const hasId = Object.hasOwn(msg, 'id');
    const hasResult = Object.hasOwn(msg, 'result');
    const hasError = Object.hasOwn(msg, 'error');
    if (hasId && msg.id !== null && typeof msg.id !== 'string' && !Number.isSafeInteger(msg.id)) return protocolError();
    if (Object.hasOwn(msg, 'method')) {
      if (typeof msg.method !== 'string' || !msg.method || hasResult || hasError) return protocolError();
      if (hasId) {
        if (msg.method === 'session/request_permission') {
          const result = permissionResult(msg.params);
          if (!closeCause) send({ id: msg.id, result });
        } else {
          send({ id: msg.id, error: { code: -32601, message: 'Request denied' } });
        }
      } else if (msg.method === 'session/update' && typeof msg.params?.sessionId === 'string') {
        const { sessionId } = msg.params;
        if (!pending.size) return;
        if (pending.size === 1 && prompt) {
          deliverUpdate(prompt, msg.params, sessionId);
          return;
        }
        for (const entry of [...pending.values()]) {
          deliverUpdate(entry, msg.params, sessionId);
        }
      }
    } else {
      if (!hasId || hasResult === hasError ||
          (hasError && (!Number.isSafeInteger(msg.error?.code) || typeof msg.error.message !== 'string'))) {
        return protocolError();
      }
      const entry = pending.get(msg.id);
      if (entry) {
        // Never retain the peer's text: compare the complete, single-line
        // instruction for this exact session/resume and expose only a boolean.
        const loadHint = hasError && msg.error.code === -32603 && entry.method === 'session/resume' &&
          typeof entry.sessionId === 'string' && !/[\r\n]/.test(msg.error.message) &&
          msg.error.message === `Failed to read session ${entry.sessionId}; retry, or load it with session/load`;
        const error = hasError ? Object.assign(failure('RPC_REJECTED'),
          { rpcCode: msg.error.code, ...(loadHint ? { rpcLoadHint: true } : {}) }) : null;
        settle(entry, error, msg.result);
      }
    }
  }

  function onData(chunk) {
    try {
      for (let start = 0; !closeCause && start < chunk.length;) {
        const newline = chunk.indexOf(10, start);
        const end = newline === -1 ? chunk.length : newline;
        const size = partialSize + end - start;
        if (size >= MAX_FRAME) return stop(failure('LIMIT'));
        if (newline !== -1 && !partialSize) {
          processFrame(chunk.subarray(start, end));
        } else {
          if (!partial || partial.length < size) {
            const bigger = Buffer.allocUnsafe(Math.min(MAX_FRAME, Math.max(4096, (partial?.length ?? 0) * 2, size)));
            partial?.copy(bigger, 0, 0, partialSize);
            partial = bigger;
          }
          chunk.copy(partial, partialSize, start, end);
          partialSize = size;
          if (newline === -1) return;
          const frame = partial.subarray(0, size);
          partial = undefined;
          partialSize = 0;
          processFrame(frame);
        }
        start = end + 1;
      }
    } catch { stop(failure('PROTOCOL')); }
  }

  child.on('error', error => {
    if (!child.pid) {
      exited = true;
      if (closeCause) return finishClose();
      stop(failure(error?.code === 'ENOENT' ? 'NOT_FOUND' : 'SPAWN_FAILED'));
    } else if (!closeCause) stop(failure('TRANSPORT'));
  });
  child.once('exit', () => {
    exited = true;
    if (!closeCause) {
      // Probe right away to record an empty group without dropping buffered stdout frames.
      signalProcess(0);
      scheduleClose(() => stop(failure('TRANSPORT')));
    } else if (phase === 'eof') terminate();
    else if (phase !== 'done') {
      if (!signalProcess(0)) finishClose();
      else timer?.ref();
    }
  });
  child.stdin.on('error', () => stop(failure('TRANSPORT')));
  child.stdout.on('error', () => stop(failure('TRANSPORT')));
  child.stdout.once('end', () => stop(failure(partialSize ? 'PROTOCOL' : 'TRANSPORT')));
  child.stdout.on('data', onData);

  return {
    request,
    notify,
    holdPromptIdle,
    close() {
      stop(failure('CLOSED'));
      return closedDone;
    },
    get closed() { return Boolean(closeCause); },
  };
}
