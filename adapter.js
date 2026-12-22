import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { spawnAgy } from './rpc.js';
import { buildPrompt, prefixLength, snapshot } from './messages.js';
import { openSession } from './models.js';
import { captureToolContext, createBridge } from './mcp.js';

export const PROVIDER = 'agy-cli-native';
const CATALOG_TTL_MS = 300_000;
const MAX_PROCESSES = 8;
const MAX_OUTPUT_CHARS = 4 * 1024 * 1024;
const MAX_OUTPUT_CHUNKS = 32_768;
const RETRY_POLICY = Object.freeze({
  mode: 'normal', maxRetries: 0, retryableCodes: Object.freeze(['TRANSPORT']),
  initialDelayMs: 500, maxDelayMs: 500, jitterRatio: 0,
});
const ERRORS = Object.freeze({
  ABORTED: 'Antigravity CLI request was cancelled.',
  CLOSED: 'Antigravity CLI connection is closed.',
  NOT_FOUND: 'Antigravity CLI executable was not found.',
  SPAWN_FAILED: 'Antigravity CLI could not be started.',
  TRANSPORT: 'Antigravity CLI connection was lost.',
  PROTOCOL: 'Antigravity CLI returned an invalid response.',
  TIMEOUT: 'Antigravity CLI did not respond in time.',
  RPC_REJECTED: 'Antigravity CLI rejected the request.',
  LIMIT: 'Antigravity CLI request exceeded a transport limit.',
  AGY_INVALID_REQUEST: 'Invalid Antigravity CLI model request.',
  AGY_MODEL_NOT_FOUND: 'This model is not advertised by the Antigravity CLI. Refresh models and select an available model.',
  AGY_MODEL_UNAVAILABLE: 'This model is not selectable in the current Antigravity CLI session.',
  AGY_EFFORT_UNAVAILABLE: 'This reasoning effort is not selectable in the current Antigravity CLI session.',
  AGY_CONFIG_REJECTED: 'Antigravity CLI did not confirm the requested option.',
  AGY_PROTOCOL_MISMATCH: 'Antigravity CLI did not negotiate a compatible ACP session.',
  AGY_MCP_UNSUPPORTED: 'This Antigravity CLI does not advertise HTTP MCP support.',
  AGY_TOOL_CONTEXT_UNAVAILABLE: 'Antigravity CLI tools require a matching DSH agent request.',
  AGY_NATIVE_TOOL_DENIED: 'Antigravity CLI reported an unverified tool call; the session was closed.',
  AGY_SESSION_BUSY: 'Another Antigravity CLI request is active for this session.',
  AGY_POOL_BUSY: 'All Antigravity CLI process slots are in use.',
  AGY_OUTPUT_LIMIT: 'Antigravity CLI response exceeded the streaming output limit.',
  AGY_TURN_LIMIT: 'Antigravity CLI reached its turn request limit.',
  AGY_CLEANUP: 'Antigravity CLI temporary session could not be cleaned up.',
  AGY_FAILED: 'Antigravity CLI request failed.',
});

function failure(code) {
  const message = ERRORS[code];
  const error = Object.assign(new Error(message), { code, failure: { code, message } });
  if (code === 'ABORTED') error.name = 'AbortError';
  return error;
}

function safeFailure(error, signal) {
  if (signal?.aborted || error?.name === 'AbortError') return failure('ABORTED');
  const code = error?.code;
  if (code === 'ABORT_ERR') return failure('ABORTED'); // ACP transport's internal code.
  return failure(typeof code === 'string' && Object.hasOwn(ERRORS, code) ? code : 'AGY_FAILED');
}

const ensureRunning = signal => { if (signal?.aborted) throw failure('ABORTED'); };
const nonempty = value => typeof value === 'string' && value.length > 0;

// Cancel the individual wait without propagating a caller's private abort reason or
// cancelling an operation (such as model discovery) shared with other callers.
async function waitFor(operation, signal) {
  if (!signal) return operation;
  // Observe operation even when abort happened synchronously during its creation.
  if (signal.aborted) {
    void Promise.resolve(operation).catch(() => {});
    throw failure('ABORTED');
  }
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(failure('ABORTED'));
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([operation, cancelled]); }
  finally { signal.removeEventListener('abort', abort); }
}

function parseUsage(value) {
  const count = n => Number.isSafeInteger(n) && n >= 0;
  if (!count(value?.inputTokens) || !count(value.outputTokens)) return undefined;
  const { inputTokens, outputTokens } = value;
  const cacheReadTokens = value.cachedReadTokens ?? value.cacheReadTokens;
  const cacheWriteTokens = value.cachedWriteTokens ?? value.cacheWriteTokens;
  const reasoningTokens = value.thoughtTokens ?? value.reasoningTokens;
  if ((cacheReadTokens !== undefined && !count(cacheReadTokens)) ||
      (cacheWriteTokens !== undefined && !count(cacheWriteTokens))) return undefined;
  // agy reports uncached input, cache reads and output separately (on the wire:
  // 2303 + 9562 + 26 = 11891). Thought tokens are already part of output.
  const cached = (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  const base = inputTokens + outputTokens;
  // Only subtract when a reported total explicitly accounts for both cache
  // counts within input. In particular, never subtract on a missing total.
  const folded = cached > 0 && inputTokens >= cached && count(value.totalTokens) && value.totalTokens === base;
  const total = folded ? base : base + cached;
  const confirmed = count(total) && value.totalTokens === total;
  // Do not guess at a cache split that conflicts with the reported total,
  // or report nonzero writes without a total confirming their accounting.
  if (cached && !confirmed && (value.totalTokens != null || cacheWriteTokens > 0)) return undefined;
  return {
    inputTokens: folded ? inputTokens - cached : inputTokens, outputTokens,
    ...(confirmed || (count(total) && value.totalTokens == null) ? { totalTokens: total } : {}),
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    ...(count(reasoningTokens) && reasoningTokens <= outputTokens ? { reasoningTokens } : {}),
  };
}

function finishReason(stop) {
  switch (stop) {
    case 'end_turn': case 'refusal': return { kind: 'stop' };
    case 'max_tokens': return { kind: 'max-tokens' };
    case 'cancelled': throw failure('ABORTED');
    case 'max_turn_requests': throw failure('AGY_TURN_LIMIT');
    default: throw failure('PROTOCOL');
  }
}

export function createAdapter(LlmAdapter, ctx, { binary = 'agy', idleTimeoutMs = 600_000 } = {}) {
  const entries = new Set();
  const parked = new Map();
  const activeKeys = new Map();
  const toolContext = captureToolContext(ctx);
  let cache;
  let loading;
  let disposed;

  function checkLive(signal) {
    ensureRunning(signal);
    if (disposed) throw failure('CLOSED');
  }

  function unbind(entry) {
    if (entry.bound) {
      entry.bound = false;
      entry.bridge.unbind();
    }
  }

  function close(entry) {
    if (entry.closing) return entry.closing;
    clearTimeout(entry.timer);
    if (parked.get(entry.key) === entry) parked.delete(entry.key);
    entry.closing = Promise.resolve().then(async () => {
      try {
        await entry.spawn.catch(() => {});
        try { unbind(entry); }
        finally {
          await Promise.allSettled([
            Promise.resolve().then(() => entry.rpc?.close()),
            Promise.resolve().then(() => entry.bridge?.close()),
          ]);
        }
      } finally {
        try { if (entry.cwd) await rm(entry.cwd, { recursive: true, force: true }); }
        catch { throw failure('AGY_CLEANUP'); }
        finally { entries.delete(entry); }
      }
    });
    // Revoke tool authority immediately, even when the host's signal is not
    // aborted (consumer return, idle eviction, output limit, plugin unload).
    try { unbind(entry); } catch { /* the teardown above still closes the bridge */ }
    // RPC observes abort before close, allowing session/cancel to be sent.
    entry.controller.abort();
    return entry.closing;
  }

  function closeSoon(entry) { void close(entry).catch(() => {}); }

  async function newEntry(key, signal, tools = []) {
    while (entries.size >= MAX_PROCESSES) {
      checkLive(signal);
      const idle = parked.values().next().value;
      const closing = [...entries].find(entry => entry.closing)?.closing;
      if (!closing && !idle) throw failure('AGY_POOL_BUSY');
      await waitFor(closing ?? close(idle), signal);
    }
    checkLive(signal);
    const entry = { key, controller: new AbortController() };
    entries.add(entry);
    entry.spawn = (async () => {
      entry.cwd = await mkdtemp(join(tmpdir(), 'dsh-agy-'));
      checkLive(signal);
      ensureRunning(entry.controller.signal);
      if (tools.length) entry.bridge = await createBridge(ctx, toolContext);
      checkLive(signal);
      ensureRunning(entry.controller.signal);
      entry.rpc = spawnAgy(ctx, { binary, cwd: entry.cwd, permission: params => entry.bridge?.permission(params) });
    })();
    // Ownership is handed to the caller before awaiting spawn.
    void entry.spawn.catch(() => {});
    return entry;
  }

  function takeParked(key) {
    const entry = parked.get(key);
    if (entry) {
      parked.delete(key);
      clearTimeout(entry.timer);
    }
    return entry;
  }

  function park(entry) {
    parked.set(entry.key, entry);
    entry.timer = setTimeout(() => closeSoon(entry), idleTimeoutMs).unref();
  }

  function bindBridge(entry, request, signal, sessionId) {
    if (!entry.bridge) return;
    if (!request || toolContext.get(request.options) !== request.context) throw failure('AGY_TOOL_CONTEXT_UNAVAILABLE');
    entry.bound = true;
    if (entry.bridge.bind(request.options, sessionId, signal) !== true) throw failure('AGY_TOOL_CONTEXT_UNAVAILABLE');
  }

  async function startSession(entry, signal, request) {
    await waitFor(entry.spawn, signal);
    ensureRunning(signal);
    // Eager discovery can call tools/list before session/new has returned its ID.
    bindBridge(entry, request, signal);
    const mcpServers = entry.bridge ? [entry.bridge.server] : [];
    return waitFor(openSession(entry.rpc, { cwd: entry.cwd, signal, mcpServers }), signal);
  }

  function updateCatalogReasoning(cached, model, reasoning) {
    if (!cached || !reasoning || disposed || cache !== cached || cached.expires <= Date.now()) return;
    const row = cached.models.find(item => item.id === model);
    if (!row || isDeepStrictEqual(row.reasoning, reasoning)) return;
    row.reasoning = reasoning;
    try { ctx.emit?.('llm/models-updated', PROVIDER); }
    catch { /* Notification failures must not interrupt streaming. */ }
  }

  function invalidateCatalog() {
    cache = undefined;
    const stale = loading;
    loading = undefined;
    stale?.controller.abort();
  }

  async function discover(signal) {
    let entry;
    try {
      entry = await newEntry(undefined, signal);
      const scoped = AbortSignal.any([signal, entry.controller.signal]);
      const session = await startSession(entry, scoped);
      ensureRunning(scoped);
      return session.models;
    } finally {
      if (entry) await close(entry);
    }
  }

  async function readCatalog(signal, refresh = false) {
    checkLive(signal);
    if (!refresh && cache?.expires > Date.now()) return cache.models;
    if (!loading) {
      const record = { controller: new AbortController() };
      loading = record;
      record.promise = discover(record.controller.signal).then(models => {
        checkLive(record.controller.signal);
        if (loading === record) cache = { models, expires: Date.now() + CATALOG_TTL_MS };
        return models;
      }).finally(() => {
        if (loading === record) loading = undefined;
      });
    }
    return waitFor(loading.promise, signal);
  }

  async function* generate(options, consumerSignal) {
    const signal = options.signal ? AbortSignal.any([options.signal, consumerSignal]) : consumerSignal;
    const key = options.purpose == null && nonempty(options.sessionId) ? options.sessionId : undefined;
    let entry;
    let committed = false;
    let terminal;
    let streamError;
    const release = () => { if (activeKeys.get(key) === signal) activeKeys.delete(key); };
    const onAbort = () => {
      if (entry) void close(entry).catch(() => {}).finally(release);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      checkLive(signal);
      if (options.provider !== PROVIDER || !nonempty(options.model) || !Array.isArray(options.messages) ||
          (options.system != null && typeof options.system !== 'string') ||
          (options.tools != null && !Array.isArray(options.tools))) throw failure('AGY_INVALID_REQUEST');
      const context = options.tools?.length ? toolContext.get(options) : undefined;
      if (options.tools?.length && !context) throw failure('AGY_TOOL_CONTEXT_UNAVAILABLE');
      if (key !== undefined) {
        if (activeKeys.has(key)) throw failure('AGY_SESSION_BUSY');
        activeKeys.set(key, signal);
        entry = takeParked(key);
      }
      const messages = structuredClone(options.system ? [
        { role: 'system', content: [{ type: 'text', text: options.system }] }, ...options.messages,
      ] : options.messages);
      const settings = structuredClone({ model: options.model, effort: options.reasoningEffort,
        tools: options.tools ?? [], toolHistory: options.toolHistory });
      const request = context && { context, options: { ...options, tools: settings.tools } };
      let skip = 0;
      let updateEffort = false;
      let restoring = false;
      let targetEffort;
      if (entry) {
        if (!entry.rpc.closed) {
          const sameSettings = isDeepStrictEqual(entry.settings, settings);
          restoring = !sameSettings && settings.effort === undefined;
          targetEffort = nonempty(settings.effort) ? settings.effort
            : restoring ? entry.session?.defaultEffort?.() : undefined;
          const canUpdateEffort = !sameSettings && key !== undefined && !entry.bridge &&
            !settings.tools.length && nonempty(targetEffort) &&
            isDeepStrictEqual({ ...entry.settings, effort: settings.effort }, settings);
          if (sameSettings || canUpdateEffort) {
            skip = prefixLength(messages, entry.previous);
            updateEffort = Boolean(skip) && canUpdateEffort;
          }
        }
        if (!skip) {
          await close(entry);
          entry = undefined;
        }
      }
      if (!entry) entry = await newEntry(key, signal, settings.tools);
      let scoped = AbortSignal.any([signal, entry.controller.signal]);
      if (updateEffort) {
        try {
          await waitFor(entry.session.select(undefined, targetEffort, scoped), scoped);
          if (restoring && !entry.session.confirmedEffort?.(targetEffort)) throw failure('AGY_CONFIG_REJECTED');
          ensureRunning(scoped);
          entry.settings = settings;
        } catch (error) {
          ensureRunning(scoped);
          if (!restoring || entry.rpc.closed ||
              !['AGY_CONFIG_REJECTED', 'AGY_EFFORT_UNAVAILABLE', 'RPC_REJECTED'].includes(error?.code)) throw error;
          await close(entry);
          entry = undefined;
          entry = await newEntry(key, signal, settings.tools);
          scoped = AbortSignal.any([signal, entry.controller.signal]);
          skip = 0;
        }
      }
      if (!skip) {
        entry.session = await startSession(entry, scoped, request);
        const cached = cache;
        const reasoning = await waitFor(entry.session.select(settings.model, settings.effort, scoped), scoped);
        ensureRunning(scoped);
        entry.settings = settings;
        updateCatalogReasoning(cached, settings.model, reasoning);
      }
      ensureRunning(scoped);
      const { sessionId, capabilities } = entry.session;
      const prompt = await waitFor(buildPrompt(messages.slice(skip), {
        attachments: ctx.get?.('attachments'), capabilities, signal: scoped,
      }), scoped);
      ensureRunning(scoped);
      if (!prompt.length) throw failure('AGY_INVALID_REQUEST');
      bindBridge(entry, request, scoped, sessionId);

      const queue = [];
      let wake;
      let response;
      let done = false;
      let size = 0;
      let chunks = 0;
      const notify = () => wake?.();
      const onUpdate = params => {
        if (scoped.aborted || streamError || done || params?.sessionId !== sessionId) return;
        const update = params.update;
        if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
          let observed = false;
          try { observed = entry.bridge?.observe(params) === true; }
          catch { /* An unrecognized update is denied below. */ }
          if (!observed) {
            streamError = failure('AGY_NATIVE_TOOL_DENIED');
            closeSoon(entry);
            notify();
          }
          // The CLI owns this tool loop. DSH receives the final text, not a
          // tool-call chunk that would execute the same tool a second time.
          return;
        }
        // ACP usage_update reports context occupancy, not turn billing.
        const type = update?.sessionUpdate === 'agent_message_chunk' ? 'text' :
          update?.sessionUpdate === 'agent_thought_chunk' ? 'reasoning' : undefined;
        if (!type || update.content?.type !== 'text' || !nonempty(update.content.text)) return;
        const { text } = update.content;
        size += text.length;
        if (size > MAX_OUTPUT_CHARS || ++chunks > MAX_OUTPUT_CHUNKS) {
          streamError = failure('AGY_OUTPUT_LIMIT');
          closeSoon(entry);
        } else queue.push({ type, text });
        notify();
      };
      // Observe rejection even if the consumer stops before awaiting the next chunk.
      void entry.rpc.request('session/prompt', { sessionId, prompt }, {
        signal: scoped, timeoutMs: idleTimeoutMs, onUpdate,
      }).then(result => { response = result; }, error => { streamError ??= error; })
        .then(() => {
          try { unbind(entry); } catch (error) { streamError ??= error; }
          done = true;
          notify();
        });

      let index = -1;
      let blockType;
      let parts = [];
      const visible = [];
      for (;;) {
        if (streamError) throw safeFailure(streamError, signal);
        ensureRunning(scoped);
        if (!queue.length) {
          if (done) break;
          await waitFor(new Promise(resolve => { wake = resolve; }), scoped);
          wake = undefined;
          continue;
        }
        for (const delta of queue.splice(0)) {
          if (streamError) throw safeFailure(streamError, signal);
          ensureRunning(scoped);
          if (delta.type !== blockType) {
            if (blockType) yield { type: 'block-end', index, block: { type: blockType, text: parts.join('') } };
            ensureRunning(scoped);
            blockType = delta.type;
            parts = [];
            yield { type: 'block-start', index: ++index, blockType };
            ensureRunning(scoped);
          }
          parts.push(delta.text);
          if (blockType === 'text') visible.push(delta.text);
          yield { type: `${blockType}-delta`, index, text: delta.text };
        }
      }
      const reason = finishReason(response?.stopReason);
      if (blockType) yield { type: 'block-end', index, block: { type: blockType, text: parts.join('') } };
      ensureRunning(scoped);
      const usage = parseUsage(response?.usage);
      if (usage) yield { type: 'usage', usage };
      ensureRunning(scoped);
      // MCP HTTP has no ACP turn identifier: never carry a bridge across prompts.
      if (key !== undefined && !entry.bridge && response.stopReason === 'end_turn' && !entry.rpc.closed) {
        entry.previous = snapshot(messages, visible.join(''));
        committed = Boolean(entry.previous);
      }
      terminal = { type: 'finish', reason };
    } catch (error) {
      throw safeFailure(streamError ?? error, signal);
    } finally {
      signal.removeEventListener('abort', onAbort);
      try {
        if (entry) {
          if (committed && !disposed && !signal.aborted && !entry.closing) {
            try { unbind(entry); }
            catch (error) { await close(entry); throw error; }
            park(entry);
          } else await close(entry);
        }
      } catch (error) {
        if (terminal) throw safeFailure(error, signal);
      } finally { release(); }
    }
    checkLive(signal);
    yield terminal;
  }

  return new class extends LlmAdapter {
    providerInfo() { return { id: PROVIDER, name: 'Antigravity CLI Native' }; }
    providerRetryPolicy() { return RETRY_POLICY; }
    async refreshCatalog(signal) {
      try {
        const models = await readCatalog(signal, true);
        checkLive(signal);
        return structuredClone(models);
      } catch (error) { throw safeFailure(error, signal); }
    }
    async listModels(provider = PROVIDER) {
      try {
        if (provider !== PROVIDER) throw failure('AGY_INVALID_REQUEST');
        const models = await readCatalog();
        checkLive();
        return structuredClone(models);
      } catch (error) { throw safeFailure(error); }
    }
    async resolveModel(provider, model, signal) {
      try {
        checkLive(signal);
        if (provider !== PROVIDER || !nonempty(model)) throw failure('AGY_INVALID_REQUEST');
        const known = (await readCatalog(signal)).find(row => row.id === model);
        checkLive(signal);
        if (!known) throw failure('AGY_MODEL_NOT_FOUND');
        return structuredClone(known);
      } catch (error) { throw safeFailure(error, signal); }
    }
    stream(options) {
      // AsyncGenerator.return() alone waits behind a pending next(). Abort the
      // in-flight operation first so explicit stream shutdown is prompt too.
      const consumer = new AbortController();
      const iterator = generate(options, consumer.signal);
      return {
        [Symbol.asyncIterator]() { return this; },
        next: value => iterator.next(value),
        return(value) { consumer.abort(); return iterator.return(value); },
        throw() { consumer.abort(); return iterator.throw(failure('ABORTED')); },
      };
    }
    dispose() {
      if (!disposed) {
        disposed = Promise.resolve().then(async () => {
          invalidateCatalog();
          await Promise.allSettled([
            ...[...entries].map(close),
            Promise.resolve().then(() => toolContext.dispose()),
          ]);
        });
      }
      return disposed;
    }
  }();
}
