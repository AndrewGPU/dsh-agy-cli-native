import { mkdtemp, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { spawnAgy } from './rpc.js';
import { buildPrompt, prepareHistory, prepareInput, PROMPT_PLAIN_LIMIT, promptImageTarget, snapshotPrepared, trailingToolUpdateIndex } from './messages.js';
import { openSession } from './models.js';
import { captureToolContext, createBridge } from './mcp.js';

export const PROVIDER = 'agy-cli-native';
const CATALOG_TTL_MS = 300_000;
const CATALOG_FAILURE_TTL_MS = 3_000;
const CATALOG_FAILURE_MAX_TTL_MS = 12_000;
const CATALOG_FAILURE_CODES = new Set([
  'NOT_FOUND', 'SPAWN_FAILED', 'TRANSPORT', 'TIMEOUT', 'PROTOCOL', 'AGY_PROTOCOL_MISMATCH',
]);
const IDLE_TIMEOUT_MS = 600_000;
const MAX_PROCESSES = 8;
// Ordering only: a text history above the plain prompt budget cannot be replayed cold.
const PARKED_REPLAY_TEXT_LIMIT = PROMPT_PLAIN_LIMIT;
const MAX_OUTPUT_CHARS = 4 * 1024 * 1024;
const MAX_OUTPUT_CHUNKS = 32_768;
// Preserve small-stream deltas and the first token; batch only a backlog of
// same-kind updates when the consumer cannot keep up with a dense peer.
const OUTPUT_BATCH_BACKLOG = 64;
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
  AGY_EMPTY_CATALOG: 'Antigravity CLI did not advertise any models.',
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
  AGY_EMPTY_RESPONSE: 'Antigravity CLI ended the turn without a visible reply.',
  AGY_UPSTREAM_ERROR: 'Antigravity CLI returned an upstream error notice instead of a reply.',
  AGY_COMPACTION_REFUSED: 'Antigravity CLI refused the compaction request. No summary was produced.',
  AGY_UNSUPPORTED_IMAGE_OUTPUT: 'Antigravity CLI returned an assistant image that this adapter cannot preserve.',
  AGY_LOAD_REPLAY_MISMATCH: 'Antigravity CLI session replay did not match the committed conversation.',
  AGY_LOAD_REATTACH_REQUIRED: 'Antigravity CLI could not verify the loaded conversation with its earlier image or file attachments. Re-attach the necessary historical attachments and try again.',
  AGY_PROMPT_TOO_LARGE: 'Antigravity CLI prompt exceeds the outbound byte limit; shorten the latest user message or remove context.',
  AGY_EXECUTED_TURN_TRUNCATED: 'Antigravity CLI truncated this turn after a host tool had already run, so the turn is not replayed.',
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
  if (code === 'ABORT_ERR' || (code === 'RPC_REJECTED' && error.rpcCode === -32800)) return failure('ABORTED');
  return failure(typeof code === 'string' && Object.hasOwn(ERRORS, code) ? code : 'AGY_FAILED');
}

const ensureRunning = signal => { if (signal?.aborted) throw failure('ABORTED'); };
const nonempty = value => typeof value === 'string' && value.length > 0;
const hintDigest = value => typeof value === 'string' ? createHash('sha256').update(value).digest('hex') : undefined;
const durableImageId = /^sha256:[0-9a-f]{64}$/i;
const imageMediaTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

function createOffloadedImageText(ctx, dshLlm = {}) {
  return (block, role) => {
    if (role !== 'user' || block?.type !== 'image' || block.offloaded !== true) return;
    const ref = block.attachment;
    if (!ref || typeof ref !== 'object' || !durableImageId.test(ref.attachmentId ?? '')
        || !imageMediaTypes.has(ref.mediaType)
        || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0
        || !Number.isSafeInteger(ref.width) || ref.width < 1
        || !Number.isSafeInteger(ref.height) || ref.height < 1) return;
    const resolveAccess = dshLlm.resolveImageAttachmentAccess;
    const render = dshLlm.offloadedImageText;
    if (typeof resolveAccess !== 'function' || typeof render !== 'function') return;
    let attachments;
    let fs;
    try {
      attachments = ctx?.get?.('attachments');
      fs = ctx?.get?.('fs');
      if (!attachments || typeof fs?.processPathFromHostPath !== 'function') return;
      const access = resolveAccess(attachments, hostPath => fs.processPathFromHostPath(hostPath), ref);
      if (!access || typeof access.readonlyPath !== 'string' || access.readonlyPath.length === 0) return;
      const rendered = render(ref, access);
      return typeof rendered === 'string' && rendered.length > 0 ? rendered : undefined;
    } catch {
      return;
    }
  };
}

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

// The host may shrink maxTokens after advertising a context window. Only an
// authorized tool turn can observe that, and only these three fields count.
function outputLimitLowered(session, options) {
  try {
    // Call it on the session so a host method keeps its receiver.
    const config = session?.requestHeader?.()?.config;
    if (!config || typeof config !== 'object') return false;
    const original = config.maxTokens;
    const current = options.maxTokens;
    return config.provider === options.provider && config.model === options.model
      && Number.isSafeInteger(original) && original > 0
      && Number.isSafeInteger(current) && current > 0 && current < original;
  } catch {
    // A missing or throwing header is an old host, not a failed request.
    return false;
  }
}

// Only a whole end-turn notice counts; ordinary prose mentioning 429 does not.
function isUpstreamErrorNotice(text) {
  const value = text.trim();
  if (!value || value.length > 2048) return false;
  const code = '(?:RESOURCE_EXHAUSTED|RATE_LIMIT_EXCEEDED|QUOTA_EXCEEDED)';
  const reason = '(?:quota(?:\\s+exceeded)?|rate\\s+limit(?:\\s+exceeded)?|rate_limit_exceeded|(?:too\\s+)?many\\s+requests|resource[\\s_-]*exhausted|http\\s+429|status\\s+429|429)';
  const token = `(?:QUOTA_EXCEEDED|${reason})`;
  const list = `${token}(?:[\\s,;:：()\\[\\]-]+${token})*`;
  const paren = '(?:\\s*\\(\\s*429\\s*\\))?';
  const warning = '(?:⚠\\uFE0F?\\s*)?';
  const attemptNotice = /^⚠\uFE0F?\s*API error \(attempt [1-9]\d*\):\s*(?:RESOURCE_EXHAUSTED \(code 429\): Resource has been exhausted(?: \(e\.g\. check quota\)\.|\.\.\.|\.)|UNAUTHENTICATED \(code 401\): Token expired\.)$/i;
  const interruptedNotice = /^⚠\uFE0F? The stream was interrupted\. Please continue the task you were working on\.$/;
  if (/[\r\n]/.test(value)) {
    const lines = value.split(/[\r\n]+/).map(line => line.trim()).filter(Boolean);
    return lines.every(line => attemptNotice.test(line))
      || (lines.length > 1 && interruptedNotice.test(lines.at(-1))
        && lines.slice(0, -1).every(line => attemptNotice.test(line)));
  }
  return new RegExp(`^(?:⚠\\uFE0F?\\s*)?API\\s+error\\s*[:：-]\\s*${list}${paren}\\s*[.!]?$`, 'i').test(value)
    || attemptNotice.test(value)
    || new RegExp(`^${code}(?:\\s*[:：-]\\s*${list})?${paren}\\s*[.!]?$`, 'i').test(value)
    || new RegExp(`^(?:Error\\s*[:：]?\\s*)?(?:HTTP\\s+|status\\s+)?429(?:\\s+Too\\s+Many\\s+Requests)?(?:\\s*[:：-]\\s*${list})?${paren}\\s*[.!]?$`, 'i').test(value)
    || new RegExp(`^(?:Error\\s*[:：]?\\s*)?(?:Too\\s+Many\\s+Requests|Quota(?:\\s+exceeded)?|Rate\\s+limit(?:\\s+exceeded)?|rate_limit_exceeded)(?:\\s*[:：-]\\s*${list})?${paren}\\s*[.!]?$`, 'i').test(value)
    || new RegExp(`^${warning}[A-Z][A-Z0-9_]*\\s*\\(code \\d{3}\\):\\s*\\S.*$`).test(value)
    || new RegExp(`^${warning}(?:agent executor error|failed to construct executor)\\s*:\\s*\\S.*$`, 'i').test(value)
    || new RegExp(`^${warning}Verification Required\\.?$`).test(value)
    || new RegExp(`^${warning}Individual quota reached\\. Please upgrade your subscription[^\\r\\n]{0,200}$`).test(value)
    || /^⚠\uFE0F? 5-hour (?:third-party )?usage limit reached\. Resets in (?:\d{1,2}h(?:\d{1,2}m)?|\d{1,3}m)\.$/.test(value)
    || /^⚠\uFE0F? This feature is not available in your location\.$/.test(value)
    || interruptedNotice.test(value);
}

function finishReason(stop) {
  switch (stop) {
    case 'end_turn': case 'refusal': return { kind: 'stop' };
    case 'max_tokens': return { kind: 'max-tokens' };
    case 'cancelled': case 'canceled': throw failure('ABORTED');
    case 'max_turn_requests': throw failure('AGY_TURN_LIMIT');
    default: throw failure('PROTOCOL');
  }
}

export function createAdapter(LlmAdapter, ctx, configSource = {}, dshLlm = {}) {
  const entries = new Set();
  const parked = new Map();
  const activeTurns = new Set();
  // Capture the execution signal once while the plugin fiber is active. Older
  // hosts do not expose a fiber, so their adapter behavior remains unchanged.
  let fiber;
  let fiberSignal;
  try {
    fiber = ctx?.fiber;
    fiberSignal = fiber?.signal;
  } catch { /* legacy host */ }
  const toolContext = captureToolContext(ctx);
  const offloadedImageText = createOffloadedImageText(ctx, dshLlm);
  let currentConfig;
  let cache;
  let catalogFailure;
  let loading;
  let disposed;
  let warm; // At most one unbound, uninitialized CLI; never a session or bridge.
  let stopListener;

  function fiberStopped() {
    try {
      if (fiber?.isDisposed === true || fiber?.isLive === false) return true;
    } catch { /* legacy host */ }
    try {
      if (fiber?.signal?.aborted === true) return true;
    } catch { /* legacy host */ }
    return fiberSignal?.aborted === true;
  }

  function checkLive(signal) {
    if (fiberStopped()) throw failure('ABORTED');
    ensureRunning(signal);
    if (disposed) throw failure('CLOSED');
  }

  function configSnapshot(signal) {
    checkLive(signal);
    const {
      binary = 'agy', idleTimeoutMs = IDLE_TIMEOUT_MS, catalogTtlMs = CATALOG_TTL_MS, maxProcesses = MAX_PROCESSES,
    } = (typeof configSource === 'function' ? configSource() : configSource) ?? {};
    if (!nonempty(binary) || !Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 1 || idleTimeoutMs > 2_147_483_647 ||
        !Number.isSafeInteger(catalogTtlMs) || catalogTtlMs < 0 || catalogTtlMs > 2_147_483_647 ||
        !Number.isSafeInteger(maxProcesses) || maxProcesses < 1) throw failure('AGY_INVALID_REQUEST');
    const previous = currentConfig;
    const changed = previous?.backend.binary !== binary;
    const backend = changed ? { binary, contextWindows: new Map() } : previous.backend;
    currentConfig = { backend, idleTimeoutMs, catalogTtlMs, maxProcesses: Math.min(MAX_PROCESSES, maxProcesses) };
    if (changed) {
      invalidateCatalog();
      void discardWarm()?.catch(() => {});
      for (const entry of parked.values()) closeSoon(entry);
    } else if (!catalogTtlMs) {
      cache = undefined;
      catalogFailure = undefined;
    }
    if (previous?.idleTimeoutMs !== idleTimeoutMs) {
      for (const entry of parked.values()) armIdleTimer(entry);
      if (warm?.entry?.parkedAt !== undefined) armIdleTimer(warm.entry);
    }
    trimPool();
    return currentConfig;
  }

  function checkBackend(backend, signal) {
    checkLive(signal);
    if (backend !== currentConfig.backend) throw failure('ABORTED');
  }

  function unbind(entry) {
    if (entry.bound) {
      entry.bound = false;
      entry.bridge.unbind();
    }
  }

  async function retireBridge(entry) {
    const bridge = entry.bridge;
    if (!bridge) return;
    await bridge.close();
    if (entry.bridge === bridge) {
      entry.bridge = undefined;
      entry.bridgeTask = undefined;
    }
  }

  function close(entry) {
    if (entry.closing) return entry.closing;
    clearTimeout(entry.timer);
    if (parked.get(entry.key) === entry) parked.delete(entry.key);
    if (warm?.entry === entry) warm = undefined;
    entry.closing = Promise.resolve().then(async () => {
      try {
        await entry.spawn.catch(() => {});
        await entry.bridgeTask?.catch(() => {});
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

  // Fiber teardown is routed through the adapter's local controllers once. This
  // avoids attaching every catalog waiter to a long-lived lifecycle signal.
  function abortFiber() {
    for (const turn of activeTurns) turn.controller.abort();
    stopCatalogLoad();
    for (const entry of entries) closeSoon(entry);
  }
  if (fiberSignal) {
    if (fiberSignal.aborted) abortFiber();
    else fiberSignal.addEventListener('abort', abortFiber, { once: true });
  }

  async function stopSessions(request) {
    const ids = new Set();
    if (Array.isArray(request?.sessionIds)) {
      for (const id of request.sessionIds) if (nonempty(id)) ids.add(id);
    } else if (nonempty(request?.sessionId)) ids.add(request.sessionId);
    if (!ids.size) return;
    for (const turn of activeTurns) if (ids.has(turn.owner)) turn.controller.abort();
    const closing = [];
    for (const entry of entries) {
      if (nonempty(entry.owner) && ids.has(entry.owner)) closing.push(close(entry));
    }
    await Promise.allSettled(closing);
  }

  if (typeof ctx?.on === 'function') {
    stopListener = ctx.on('workspace/session-stop', request => {
      if (!disposed) return stopSessions(request);
    });
  }

  function discardWarm() {
    const slot = warm;
    warm = undefined;
    return slot?.promise.then(() => close(slot.entry), () => slot.entry && close(slot.entry));
  }

  function startWarm(backend) {
    if (warm || disposed || fiberStopped() || backend !== currentConfig.backend || entries.size >= currentConfig.maxProcesses) return;
    const slot = { backend };
    warm = slot;
    // This only spawns a fresh process. No ACP request, bridge, or session exists yet.
    slot.promise = newEntry(undefined, undefined, backend, new AbortController().signal, { holder: slot }).then(async entry => {
      await entry.spawn;
      if (slot.claimed) return entry;
      if (warm !== slot) { closeSoon(entry); return entry; }
      entry.parkedAt = performance.now();
      armIdleTimer(entry);
      return entry;
    });
    void slot.promise.catch(() => {
      if (warm === slot) warm = undefined;
      if (slot.entry) closeSoon(slot.entry);
    });
  }

  async function takeWarm(key, owner, backend, signal, tools) {
    const slot = warm;
    if (!slot || slot.backend !== backend) return;
    checkLive(signal);
    warm = undefined; // One claimant, even while spawn is still pending.
    slot.claimed = true;
    const entry = slot.entry;
    if (entry) {
      entry.key = key;
      entry.owner = owner;
    }
    let taken = false;
    try {
      await slot.promise;
      checkLive(signal);
      if (!entry || entry.closing || entry.rpc?.closed ||
          (entry.parkedAt !== undefined && performance.now() - entry.parkedAt >= currentConfig.idleTimeoutMs)) return;
      clearTimeout(entry.timer);
      if (tools.length) {
        entry.bridgeTask = createBridge(ctx, toolContext).then(bridge => { entry.bridge = bridge; return bridge; });
        await entry.bridgeTask;
      }
      checkLive(signal);
      taken = true;
      return entry;
    } catch {
      // A failed warm process never fails an otherwise valid request.
    } finally {
      if (entry && !taken) closeSoon(entry);
    }
  }

  async function newEntry(key, owner, backend, signal, { tools = [], holder } = {}) {
    // Count catalog and closing entries too. A concurrent config change may
    // reduce the limit while this call is waiting for an occupied slot.
    while (entries.size >= currentConfig.maxProcesses) {
      checkLive(signal);
      const unused = discardWarm();
      const idle = parkedVictim();
      const closing = [...entries].find(entry => entry.closing)?.closing;
      if (!unused && !closing && !idle) throw failure('AGY_POOL_BUSY');
      // Only a live automatic caller may displace a reusable conversation.
      // Recheck after every close, since callers can cancel while we wait.
      if (holder?.waiters && !unused && !closing && idle && !idle.rpc?.closed) {
        const live = [...holder.waiters].filter(waiter => !waiter.signal?.aborted);
        if (!live.length) {
          settleCatalogLoad(holder);
          throw failure('ABORTED');
        }
        if (!live.some(waiter => waiter.mode !== 'refresh')) {
          if (loading === holder) loading = undefined;
          throw failure('AGY_POOL_BUSY');
        }
      }
      await waitFor(unused ?? closing ?? close(idle), signal);
    }
    checkLive(signal);
    const entry = { key, owner, backend, controller: new AbortController() };
    if (holder) holder.entry = entry;
    entries.add(entry);
    entry.spawn = (async () => {
      entry.cwd = await mkdtemp(join(tmpdir(), 'agy-'));
      checkLive(signal);
      ensureRunning(entry.controller.signal);
      if (tools.length) entry.bridge = await createBridge(ctx, toolContext);
      checkLive(signal);
      ensureRunning(entry.controller.signal);
      entry.rpc = spawnAgy(ctx, { binary: backend.binary, cwd: entry.cwd, permission: params => entry.bridge?.permission(params) });
    })();
    // Ownership is handed to the caller before awaiting spawn.
    void entry.spawn.catch(() => {});
    return entry;
  }

  // Estimate JSON-escaped text cost only, not the exact cold replay size.
  function addReplayTextBytes(bytes, text) {
    const remaining = PARKED_REPLAY_TEXT_LIMIT - bytes;
    // JSON escaping never makes a UTF-16 string shorter in UTF-8 bytes.
    if (text.length >= remaining) return PARKED_REPLAY_TEXT_LIMIT;
    return Math.min(PARKED_REPLAY_TEXT_LIMIT, bytes + Buffer.byteLength(JSON.stringify(text), 'utf8') - 2);
  }

  function parkedVictim() {
    let text, difficult;
    for (const entry of parked.values()) {
      if (entry.rpc?.closed) return entry;
      if (entry.hardToRebuild) difficult ??= entry;
      else if (!text || (entry.replayTextBytes ?? 0) < (text.replayTextBytes ?? 0)) text = entry;
    }
    return text ?? difficult;
  }

  function takeParked(key, backend) {
    const entry = parked.get(key);
    if (entry?.backend !== backend) return;
    if (performance.now() - entry.parkedAt >= currentConfig.idleTimeoutMs) {
      closeSoon(entry);
      return;
    }
    parked.delete(key);
    clearTimeout(entry.timer);
    return entry;
  }

  function armIdleTimer(entry) {
    clearTimeout(entry.timer);
    const remaining = currentConfig.idleTimeoutMs - (performance.now() - entry.parkedAt);
    if (remaining <= 0) closeSoon(entry);
    else entry.timer = setTimeout(() => closeSoon(entry), Math.min(Math.ceil(remaining), 2_147_483_647)).unref();
  }

  function trimPool() {
    let excess = [...entries].filter(entry => !entry.closing).length - currentConfig.maxProcesses;
    // Active turns can finish using the snapshot they started with.
    if (excess > 0 && warm) { void discardWarm()?.catch(() => {}); excess--; }
    while (excess > 0) {
      const idle = parkedVictim();
      if (!idle) break;
      closeSoon(idle);
      excess--;
    }
  }

  function park(entry) {
    entry.parkedAt = performance.now();
    parked.set(entry.key, entry);
    armIdleTimer(entry);
    trimPool();
  }

  function bindBridge(entry, request, signal, sessionId) {
    if (!entry.bridge) return;
    if (!request || toolContext.get(request.options) !== request.context) throw failure('AGY_TOOL_CONTEXT_UNAVAILABLE');
    if (sessionId !== undefined) {
      if (!entry.bound || entry.bridge.attach(sessionId, signal, entry.rpc.holdPromptIdle) !== true) throw failure('AGY_TOOL_CONTEXT_UNAVAILABLE');
      return;
    }
    entry.bound = true;
    if (entry.bridge.bind(request.options, undefined, signal) !== true) throw failure('AGY_TOOL_CONTEXT_UNAVAILABLE');
  }

  async function startSession(entry, signal, request) {
    await waitFor(entry.spawn, signal);
    checkLive(signal);
    // Eager discovery can call tools/list before session/new has returned its ID.
    bindBridge(entry, request, signal);
    if (entry.key !== undefined && entry.bridge) startWarm(entry.backend);
    const mcpServers = entry.bridge ? [entry.bridge.server] : [];
    return waitFor(openSession(entry.rpc, { cwd: entry.cwd, signal, mcpServers }), signal);
  }

  function stopCatalogLoad() {
    const stale = loading;
    settleCatalogLoad(stale);
    stale?.controller.abort();
    // Mark the slot as closing immediately so a replacement can wait for it
    // even when the pool limit is one.
    if (stale?.entry) closeSoon(stale.entry);
  }

  function settleCatalogLoad(record) {
    if (!record || loading !== record) return;
    loading = undefined;
    if (catalogFailure === record.previousFailure) catalogFailure = undefined;
  }

  function invalidateCatalog() {
    cache = undefined;
    catalogFailure = undefined;
    stopCatalogLoad();
  }

  async function discover(backend, record) {
    const signal = record.controller.signal;
    let entry;
    let catalog;
    try {
      entry = await newEntry(undefined, undefined, backend, signal, { holder: record });
      const scoped = AbortSignal.any([signal, entry.controller.signal]);
      const session = await startSession(entry, scoped);
      catalog = await session.discoverCatalog(scoped);
    } finally {
      if (entry) {
        const cleanup = close(entry);
        // A cleanup error must not replace a transport or cancellation error.
        if (catalog === undefined) await cleanup.catch(() => {});
        else await cleanup;
      }
    }
    return catalog;
  }

  async function readCatalog({ backend, catalogTtlMs }, signal, mode) {
    const cachedTtlMs = cache?.catalog?.incomplete === true ? Math.min(30_000, catalogTtlMs) : catalogTtlMs;
    if (mode !== 'refresh' && cache && performance.now() - cache.loadedAt < cachedTtlMs) return cache.catalog;
    const waiter = { mode, signal };
    let record = loading;
    if (!record) {
      if (mode !== 'refresh' && catalogTtlMs > 0 && catalogFailure) {
        const now = performance.now();
        const ttlMs = mode === 'list' ? catalogFailure.ttlMs : CATALOG_FAILURE_TTL_MS;
        if (now - catalogFailure.at < Math.min(ttlMs, catalogTtlMs)) throw failure(catalogFailure.code);
      }
      const previousFailure = catalogFailure;
      record = { controller: new AbortController(), waiters: new Set([waiter]), previousFailure };
      loading = record;
      record.promise = discover(backend, record).then(catalog => {
        checkBackend(backend, record.controller.signal);
        // An empty discovery is not published and is not retried. A previous
        // catalog, including its original expiry, stays in place.
        if (!Array.isArray(catalog?.models) || catalog.models.length === 0) throw failure('AGY_EMPTY_CATALOG');
        if (loading === record && catalogTtlMs > 0 && currentConfig.catalogTtlMs > 0) {
          cache = { catalog, loadedAt: performance.now() };
        }
        return catalog;
      }).catch(error => {
        if (loading === record && catalogTtlMs > 0 && currentConfig.catalogTtlMs > 0 &&
            CATALOG_FAILURE_CODES.has(error?.code)) {
          const at = performance.now();
          const ttlMs = mode === 'list' && previousFailure?.code === error.code
            ? Math.min(previousFailure.ttlMs * 2, CATALOG_FAILURE_MAX_TTL_MS)
            : CATALOG_FAILURE_TTL_MS;
          catalogFailure = { code: error.code, at, ttlMs };
        }
        throw error;
      }).finally(() => {
        settleCatalogLoad(record);
      });
    } else record.waiters.add(waiter);
    try {
      return await waitFor(record.promise, signal);
    } finally {
      record.waiters.delete(waiter);
      if (record.waiters.size === 0 && loading === record) stopCatalogLoad();
    }
  }

  async function findModel(provider, model, signal) {
    checkLive(signal);
    if (provider !== PROVIDER || !nonempty(model)) throw failure('AGY_INVALID_REQUEST');
    const config = configSnapshot(signal);
    const { models } = await readCatalog(config, signal);
    checkBackend(config.backend, signal);
    const known = models.find(row => row.id === model);
    if (!known) throw failure('AGY_MODEL_NOT_FOUND');
    return { config, model: withContextWindow(config.backend, structuredClone(known)) };
  }

  function withContextWindow(backend, model) {
    const contextWindow = backend.contextWindows.get(model.id);
    if (contextWindow === undefined) return model;
    return { ...model, context: { ...model.context, contextWindow } };
  }

  // Copy these source fields when present. Whether a missing form still names host context is decided in messages.js.
  function projectedSource(message) {
    if (message.role !== 'user') return;
    const source = message.source;
    // DSH's one-request RequestUserInput has exactly its own role and content,
    // with no identity or source metadata. Only that strict shape is a real
    // user; erased or malformed metadata must stay distinguishable from it.
    if (source === undefined && message.id === undefined) {
      const keys = Reflect.ownKeys(message);
      if (keys.length === 2 && keys.includes('role') && keys.includes('content')
          && Array.isArray(message.content)) return { kind: 'user' };
    }
    if (!source || typeof source !== 'object' || Array.isArray(source)) return;
    const { kind, form } = source;
    if (typeof kind !== 'string') return;
    if (kind === 'skill-catalog') {
      const projected = form === undefined || typeof form !== 'string' ? { kind } : { kind, form };
      if (form === 'catalog' && source.update === true && !Object.hasOwn(source, 'incomplete')) projected.complete = true;
      return projected;
    }
    if (form !== undefined && typeof form !== 'string') return;
    return form === undefined ? { kind } : { kind, form };
  }

  // Snapshot only fields consumed by prompt construction and history matching.
  // Hidden reasoning and other host metadata stay out; attachments and less
  // common block types retain their complete, isolated structures.
  function snapshotMessages(source) {
    return source.map(message => {
      if (!message || typeof message !== 'object') return structuredClone(message);
      const sourceContent = message.content;
      const content = Array.isArray(sourceContent) ? sourceContent.map(block => {
        const type = block?.type;
        if (type === 'text') return { type, text: block.text };
        if (type === 'reasoning' || type === 'thinking') return { type };
        return structuredClone(block);
      }) : structuredClone(sourceContent);
      const projected = { role: message.role, toolCallId: message.toolCallId,
        isError: message.isError, content };
      const origin = projectedSource(message);
      if (origin) projected.source = origin;
      return projected;
    });
  }

  async function* generate(options, consumer, prepared) {
    const owner = nonempty(options.sessionId) ? options.sessionId : undefined;
    const key = options.purpose == null ? owner : undefined;
    const signal = options.signal ? AbortSignal.any([options.signal, consumer.signal]) : consumer.signal;
    let entry;
    let reusable = false;
    let rejectedToolRequest;
    let settled = false;
    let terminal;
    let streamError;
    let done = false;
    let wake;
    let scoped;
    let active;
    const notify = () => {
      const resolve = wake;
      wake = undefined;
      resolve?.();
    };
    const release = () => { if (active) activeTurns.delete(active); };
    const onAbort = () => {
      if (entry) void close(entry).catch(() => {}).finally(release);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      checkLive(signal);
      // Prepared calls have already exposed this backend's model capabilities
      // to the host. A later config change must not redirect their messages.
      const { backend, idleTimeoutMs } = prepared?.config ?? configSnapshot(signal);
      if (options.provider !== PROVIDER || !nonempty(options.model) || (prepared && prepared.model !== options.model) ||
          !Array.isArray(options.messages) ||
          (options.system != null && typeof options.system !== 'string') ||
          (options.tools != null && !Array.isArray(options.tools))) throw failure('AGY_INVALID_REQUEST');
      // Compaction carries the conversation tools only as a prefix and forbids calls.
      // Use an empty list before any bridge, clone, or session lookup. Do not copy
      // toolHistory or write the host's objects. Every other purpose still needs context.
      const compaction = options.purpose === 'compaction';
      const tools = compaction ? [] : (options.tools ?? []);
      const context = tools.length ? toolContext.get(options) : undefined;
      if (tools.length && !context) throw failure('AGY_TOOL_CONTEXT_UNAVAILABLE');
      const hostSession = context?.session;
      // Before the first await: a later host change must not rewrite this decision.
      const lowered = Boolean(context) && outputLimitLowered(hostSession, options);
      if (owner !== undefined) {
        if (key !== undefined && [...activeTurns].some(turn => turn.key === key)) throw failure('AGY_SESSION_BUSY');
        active = { key, owner, controller: consumer };
        activeTurns.add(active);
      }
      if (key !== undefined) entry = takeParked(key, backend);
      // A tool-less step still carries the same-signal owner capture. Use it only
      // to verify attachment history after an old parked tool session loses tools.
      const ownerContext = context ?? (!tools.length && entry?.resumableTools ? toolContext.get(options) : undefined);
      const ownerAgent = entry?.agentRef?.deref(), ownerSession = entry?.hostSessionRef?.deref();
      const sameOwner = ownerAgent !== undefined && ownerSession !== undefined
        && ownerContext?.agent === ownerAgent && ownerContext.session === ownerSession;
      const messages = snapshotMessages(options.system ? [
        { role: 'system', content: [{ type: 'text', text: options.system }] }, ...options.messages,
      ] : options.messages);
      const rawSettings = { model: options.model, effort: options.reasoningEffort,
        tools, toolHistory: compaction ? undefined : options.toolHistory };
      const sameToolOwner = !rawSettings.tools.length ||
        (entry?.resumableTools && sameOwner && typeof entry.session?.resume === 'function');
      // Compare before yielding; only the private snapshot may survive the turn.
      const settings = entry && !entry.rpc.closed && sameToolOwner && isDeepStrictEqual(entry.settings, rawSettings)
        ? entry.settings : structuredClone(rawSettings);
      const request = context && { context, options: {
        provider: options.provider, sessionId: options.sessionId, purpose: options.purpose,
        signal: options.signal, tools: settings.tools,
      } };
      // The verified prefix also bounds this request's unsent attachments. A
      // settings change still forces its cold restart below; it must not turn
      // an already-verified new user batch into history. An old tool session
      // needs the same captured agent and session, never an absent identity.
      const verifiedOwner = !entry?.resumableTools
        || Boolean(rawSettings.tools.length ? sameToolOwner : sameOwner);
      const preparedHistory = entry && verifiedOwner ? prepareHistory(messages, entry.previous) : undefined;
      // A trailing pure developer tool update cannot grant reuse (skip stays 0);
      // trim it only to locate the verified unsent boundary for attachments.
      let boundaryHistory = preparedHistory;
      if (!boundaryHistory && entry && verifiedOwner) {
        const trailingUpdate = trailingToolUpdateIndex(messages);
        if (trailingUpdate >= 0) boundaryHistory = prepareHistory(messages.slice(0, trailingUpdate), entry.previous);
      }
      let skip = 0;
      let updateEffort = false;
      let resumeTools = false;
      let restoring = false;
      let effortOnly = false;
      let binaryHistory = false;
      let targetEffort;
      if (entry) {
        const closed = entry.rpc.closed;
        // Cloning can normalize prototypes even when raw settings differed.
        const sameSettings = isDeepStrictEqual(entry.settings, settings);
        // A dead transport cannot reattach. Do not cold-replay placeholders for
        // a verified, unchanged session that actually received binary input.
        // Tool sessions get the ACP marker; tool-less sessions use hardToRebuild,
        // whose only cause is binary prompt content when no bridge exists.
        binaryHistory = entry.resumableTools
          ? entry.session.hasBinaryAttachments?.() === true
          : entry.hardToRebuild === true;
        effortOnly = !sameSettings && sameToolOwner &&
          isDeepStrictEqual({ ...entry.settings, effort: settings.effort }, settings);
        restoring = !sameSettings && settings.effort === undefined;
        targetEffort = nonempty(settings.effort) ? settings.effort
          : restoring ? entry.session?.defaultEffort?.() : undefined;
        const canUpdateEffort = effortOnly && key !== undefined && !entry.bridge && nonempty(targetEffort);
        if (closed && sameToolOwner && preparedHistory?.length && binaryHistory && (sameSettings || effortOnly)) {
          throw failure('AGY_LOAD_REATTACH_REQUIRED');
        }
        if (!closed || (sameSettings && sameToolOwner)) {
          if (preparedHistory?.length && binaryHistory && effortOnly && restoring && !canUpdateEffort) {
            throw failure('AGY_LOAD_REATTACH_REQUIRED');
          }
          if ((sameSettings && sameToolOwner) || canUpdateEffort || (effortOnly && restoring)) {
            skip = closed || (restoring && !canUpdateEffort) ? 0 : preparedHistory?.length ?? 0;
            updateEffort = Boolean(skip) && canUpdateEffort;
            resumeTools = Boolean(skip && settings.tools.length);
          }
        }
        if (skip && entry.imageHints?.size) {
          // Never reattach a session to a path that is no longer mapped. A
          // cold replay could silently discard earlier real image blocks.
          const missing = new Set(entry.imageHints);
          for (let index = 0; index < skip && missing.size; index++) {
            const message = messages[index];
            if (message.role !== 'user' || !Array.isArray(message.content)) continue;
            for (const block of message.content) {
              if (block?.type === 'image' && block.offloaded === true) {
                missing.delete(hintDigest(offloadedImageText(block, 'user')));
              }
            }
          }
          if (missing.size) {
            if (binaryHistory) {
              // No prompt was sent. Park only an unchanged, healthy session
              // whose caller still owns its authority; recheck it on retirement.
              if ((sameSettings || (skip && canUpdateEffort && effortOnly)) && sameToolOwner && verifiedOwner && !entry.rpc.closed &&
                  !entry.closing && !entry.bridge && entry.backend === currentConfig.backend &&
                  (!entry.resumableTools || ownerContext)) {
                if (entry.resumableTools) rejectedToolRequest = request ?? { options, context: ownerContext };
                reusable = true;
              }
              throw failure('AGY_LOAD_REATTACH_REQUIRED');
            }
            skip = 0;
            updateEffort = false;
            resumeTools = false;
          }
        }
        if (!skip) {
          await close(entry);
          entry = undefined;
        }
      }
      if (!entry) entry = await takeWarm(key, owner, backend, signal, settings.tools) ?? await newEntry(key, owner, backend, signal, settings);
      scoped = AbortSignal.any([signal, entry.controller.signal]);
      if (updateEffort) {
        try {
          await waitFor(entry.session.select(undefined, targetEffort, scoped), scoped);
          if (restoring && !entry.session.confirmedEffort?.(targetEffort)) throw failure('AGY_CONFIG_REJECTED');
          ensureRunning(scoped);
          entry.settings = settings;
        } catch (error) {
          checkLive(scoped);
          // select(undefined, ...) rejected this explicit non-empty effort locally,
          // before any RPC or session mutation. A tool session is retained only
          // if its captured authority is still live after final bridge cleanup.
          if (!restoring && error?.code === 'AGY_EFFORT_UNAVAILABLE' &&
              !entry.rpc.closed && !entry.closing && !entry.bridge &&
              (!entry.resumableTools ? !settings.tools.length : request) &&
              entry.backend === currentConfig.backend) {
            if (entry.resumableTools) rejectedToolRequest = { options: request.options, context: request.context };
            reusable = true;
            throw error;
          }
          if (!restoring || entry.rpc.closed || error?.rpcCode === -32800 ||
              !['AGY_CONFIG_REJECTED', 'AGY_EFFORT_UNAVAILABLE', 'RPC_REJECTED'].includes(error?.code)) throw error;
          if (request && toolContext.get(request.options) !== request.context) throw failure('AGY_TOOL_CONTEXT_UNAVAILABLE');
          if (preparedHistory?.length && binaryHistory && effortOnly) throw failure('AGY_LOAD_REATTACH_REQUIRED');
          await close(entry);
          entry = undefined;
          entry = await newEntry(key, owner, backend, signal, settings);
          scoped = AbortSignal.any([signal, entry.controller.signal]);
          skip = 0;
          resumeTools = false;
        }
      }
      if (resumeTools) {
        // Each attempt gets its own authorized bridge; only that bridge's
        // tools/list may confirm the reattachment.
        const attach = async run => {
          entry.bridgeTask = createBridge(ctx, toolContext).then(bridge => { entry.bridge = bridge; return bridge; });
          await waitFor(entry.bridgeTask, scoped);
          checkLive(scoped);
          bindBridge(entry, request, scoped);
          if (entry.bridge.withdrawn) throw failure('AGY_TOOL_CONTEXT_UNAVAILABLE');
          await waitFor(run(entry.bridge.server), scoped);
          checkLive(scoped);
        };
        try {
          try {
            // The previous turn's server is gone. Make a fresh, request-scoped
            // server and authorize it only while ACP reattaches to this session.
            // A session whose resume was explicitly missing and whose load
            // verified the replay stays on load without probing resume again.
            await attach(server => entry.resumeMissing
              ? entry.session.load([server], scoped)
              : entry.session.resume([server], scoped));
          } catch (error) {
            // Only the CLI's explicit refusal of this session/resume may retry
            // the same ACP session with load. Never after cancellation, changed
            // authority, a closed transport, or any other stage's failure.
            if (error?.code !== 'RPC_REJECTED' || entry.rpc.closed ||
                typeof entry.session.load !== 'function' ||
                (error.rpcCode !== -32601 && (error.rpcCode !== -32603 || error.rpcLoadHint !== true))) throw error;
            // A remembered load failure is never retried as another load.
            if (entry.resumeMissing === true) throw error;
            checkLive(scoped);
            if (entry.bridge?.withdrawn || toolContext.get(request.options) !== request.context) {
              throw failure('AGY_TOOL_CONTEXT_UNAVAILABLE');
            }
            // Revoke and close the rejected bridge first. A separate fresh bridge
            // is required so an early or late old tools/list cannot authorize load.
            unbind(entry);
            await retireBridge(entry);
            checkLive(scoped);
            if (toolContext.get(request.options) !== request.context) throw failure('AGY_TOOL_CONTEXT_UNAVAILABLE');
            if (entry.rpc.closed) throw error;
            await attach(server => entry.session.load([server], scoped));
            if (error.rpcCode === -32601) entry.resumeMissing = true;
          }
          if (!entry.rpc.closed && !entry.bridge.listed && !entry.bridge.withdrawn) {
            // The resumed CLI can deliver its first tool list just after ACP confirms.
            await waitFor(entry.bridge.waitListed(1500), scoped);
            checkLive(scoped);
          }
          if (entry.bridge.withdrawn) throw failure('AGY_TOOL_CONTEXT_UNAVAILABLE');
          if (entry.rpc.closed || !entry.bridge.listed) throw failure('AGY_MCP_UNSUPPORTED');
        } catch (error) {
          // No prompt was submitted yet. A failed reattachment may cold-start
          // once, but never turn cancellation or revoked authority into retry.
          checkLive(scoped);
          if (entry.bridge?.withdrawn) throw failure('AGY_TOOL_CONTEXT_UNAVAILABLE');
          if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || error?.rpcCode === -32800 ||
              error?.code === 'AGY_TOOL_CONTEXT_UNAVAILABLE') throw error;
          if (toolContext.get(request.options) !== request.context) throw failure('AGY_TOOL_CONTEXT_UNAVAILABLE');
          if (entry.session.hasBinaryAttachments?.() === true) {
            throw failure('AGY_LOAD_REATTACH_REQUIRED');
          }
          await close(entry);
          entry = await newEntry(key, owner, backend, signal, settings);
          scoped = AbortSignal.any([signal, entry.controller.signal]);
          skip = 0;
        }
      }
      if (!skip) {
        entry.session = await startSession(entry, scoped, request);
        await waitFor(entry.session.select(settings.model, settings.effort, scoped), scoped);
        ensureRunning(scoped);
        entry.settings = settings;
      }
      ensureRunning(scoped);
      const { sessionId, capabilities } = entry.session;
      const toolNotice = entry.bridge ? { type: 'text', text:
        `Only use tools from MCP server ${entry.bridge.server.name} this turn. Do not use built-in tools. Report missing tools; never substitute.\n\n` } : undefined;
      const inputSnapshot = key !== undefined ? preparedHistory ?? prepareInput(messages) : undefined;
      const sentHints = new Set(skip ? entry.imageHints : undefined);
      let runtimeParts;
      let prompt;
      try {
        prompt = await waitFor(buildPrompt(messages.slice(skip), {
          attachments: ctx.get?.('attachments'), capabilities, signal: scoped,
          offloadedText: offloadedImageText,
          onOffloaded(rendered) { sentHints.add(hintDigest(rendered)); },
          omitSupersededRuntimeContext: key !== undefined, outboundBudget: true,
          onRuntimeContext(parts) { runtimeParts = new Set(parts); },
          unsentFrom: boundaryHistory ? boundaryHistory.length - skip : undefined,
          envelope: { sessionId, prefix: toolNotice },
          imageSearch: entry.bridge ? () => entry.bridge?.imageSearch === true : undefined,
        }), scoped);
      } catch (error) {
        // A verified prefix is still safe to park after a local build failure:
        // nothing was dispatched, and the failed input is not cached or committed.
        const code = safeFailure(error, scoped).code;
        let keep = skip > 0 && (code === 'AGY_FAILED' || code === 'AGY_PROMPT_TOO_LARGE') &&
          !entry.rpc.closed && (!entry.bridge || entry.bridge.listed);
        if (keep && entry.bridge) {
          try { bindBridge(entry, request, scoped, sessionId); keep = entry.bridge.listed; }
          catch { keep = false; }
        }
        if (keep) reusable = true;
        throw error;
      }
      checkLive(scoped);
      if (!prompt.length) throw failure('AGY_INVALID_REQUEST');
      if (toolNotice) prompt.unshift(toolNotice);
      bindBridge(entry, request, scoped, sessionId);
      if (skip > 0 && entry.bridge?.withdrawn) throw failure('AGY_TOOL_CONTEXT_UNAVAILABLE');
      scoped.addEventListener('abort', notify, { once: true });

      const queue = [];
      const visible = [];
      let unsupportedImageOutput = false;
      let response;
      let size = 0;
      let chunks = 0;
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
        if (update?.sessionUpdate === 'usage_update') {
          const { used, size: contextWindow } = update;
          if (Number.isSafeInteger(used) && used >= 0 && Number.isSafeInteger(contextWindow) &&
              contextWindow > 0 && used <= contextWindow) {
            backend.contextWindows.set(settings.model, contextWindow);
          }
          return;
        }
        if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'image') {
          unsupportedImageOutput = true;
          return;
        }
        const type = update?.sessionUpdate === 'agent_message_chunk' ? 'text' :
          update?.sessionUpdate === 'agent_thought_chunk' ? 'reasoning' : undefined;
        if (!type || update.content?.type !== 'text' || !nonempty(update.content.text)) return;
        const { text } = update.content;
        size += text.length;
        if (size > MAX_OUTPUT_CHARS || ++chunks > MAX_OUTPUT_CHUNKS) {
          streamError = failure('AGY_OUTPUT_LIMIT');
          closeSoon(entry);
        } else {
          const tail = queue.at(-1);
          if (queue.length >= OUTPUT_BATCH_BACKLOG && tail?.type === type) {
            (tail.parts ??= [tail.text]).push(text);
            tail.text = undefined;
          } else queue.push({ type, text });
        }
        notify();
      };
      // Observe rejection even if the consumer stops before awaiting the next chunk.
      entry.rpc.request('session/prompt', { sessionId, prompt }, {
        signal: scoped, timeoutMs: idleTimeoutMs, onUpdate,
      }).then(result => { response = result; }, error => { streamError ??= error; })
        .then(() => {
          try { settled = entry.bridge?.settled === true; }
          catch (error) { streamError ??= error; }
          finally {
            try { unbind(entry); } catch (error) { streamError ??= error; }
          }
          done = true;
          notify();
        });
      let index = -1;
      let blockType;
      let parts = [];
      const endBlock = () => {
        const text = parts.join('');
        parts = [];
        // Keep primitives, not the mutable event or its block, for the turn.
        if (blockType === 'text') visible.push(text);
        return { type: 'block-end', index, block: { type: blockType, text } };
      };
      for (;;) {
        if (streamError) throw safeFailure(streamError, signal);
        ensureRunning(scoped);
        if (!queue.length) {
          if (done) break;
          await new Promise(resolve => { wake = resolve; });
          continue;
        }
        for (const delta of queue.splice(0)) {
          if (streamError) throw safeFailure(streamError, signal);
          ensureRunning(scoped);
          if (delta.type !== blockType) {
            if (blockType) yield endBlock();
            ensureRunning(scoped);
            blockType = delta.type;
            yield { type: 'block-start', index: ++index, blockType };
            ensureRunning(scoped);
          }
          const text = delta.parts ? delta.parts.join('') : delta.text;
          parts.push(text);
          yield { type: `${blockType}-delta`, index, text };
        }
      }
      if (blockType) yield endBlock();
      ensureRunning(scoped);
      const usage = parseUsage(response?.usage);
      if (usage) yield { type: 'usage', usage };
      ensureRunning(scoped);
      // A refusal is not a usable compaction summary, even when it has text.
      if (compaction && response?.stopReason === 'refusal') throw failure('AGY_COMPACTION_REFUSED');
      const reason = finishReason(response?.stopReason);
      // A lowered ceiling plus a tool that already ran must not finish as
      // max-tokens: the host would resend the turn and execute it again.
      if (lowered && entry.bridge?.executed === true && response?.stopReason === 'max_tokens') {
        throw failure('AGY_EXECUTED_TURN_TRUNCATED');
      }
      if (unsupportedImageOutput) throw failure('AGY_UNSUPPORTED_IMAGE_OUTPUT');
      // Preserve closed blocks and confirmed usage, but never commit an empty turn.
      const assistantText = response?.stopReason === 'end_turn'
        ? (visible.length === 1 ? visible[0] : visible.join('')) : undefined;
      if (assistantText !== undefined) {
        if (!assistantText.trim()) throw failure('AGY_EMPTY_RESPONSE');
        if (isUpstreamErrorNotice(assistantText)) throw failure('AGY_UPSTREAM_ERROR');
      }
      // MCP HTTP has no ACP turn identifier: never carry a bridge across prompts.
      // A settled tool turn may retain only its ACP session and verified digest.
      if (key !== undefined && response.stopReason === 'end_turn' && !entry.rpc.closed &&
          (!entry.bridge || (settled && typeof entry.session.resume === 'function'))) {
        entry.previous = snapshotPrepared(inputSnapshot, assistantText);
        reusable = Boolean(entry.previous);
        if (reusable) entry.imageHints = sentHints;
        entry.resumableTools = Boolean(entry.bridge);
        if (reusable && !entry.hardToRebuild) {
          entry.hardToRebuild = entry.bridge?.executed === true ||
            prompt.some(block => block?.type === 'image' || block?.type === 'resource');
        }
        if (reusable && !entry.hardToRebuild && assistantText !== undefined) {
          let body = skip > 0 ? entry.replayBodyBytes ?? 0 : 0;
          let runtime = skip > 0 && !runtimeParts ? entry.replayRuntimeBytes ?? 0 : 0;
          body = addReplayTextBytes(body, assistantText);
          for (const block of prompt) {
            if (body >= PARKED_REPLAY_TEXT_LIMIT) break;
            if (block?.type !== 'text') continue;
            if (runtimeParts?.has(block)) runtime = addReplayTextBytes(runtime, block.text);
            else body = addReplayTextBytes(body, block.text);
          }
          entry.replayBodyBytes = body;
          entry.replayRuntimeBytes = runtime;
          entry.replayTextBytes = Math.min(PARKED_REPLAY_TEXT_LIMIT, body + runtime);
        }
        if (entry.resumableTools) {
          entry.agentRef = new WeakRef(context.agent);
          entry.hostSessionRef = new WeakRef(hostSession);
          entry.session.rememberTurn?.(prompt, assistantText, entry.bridge?.binarySent === true);
        }
      }
      terminal = { type: 'finish', reason };
    } catch (error) {
      throw safeFailure(streamError ?? error, signal);
    } finally {
      signal.removeEventListener('abort', onAbort);
      scoped?.removeEventListener('abort', notify);
      try {
        if (entry) {
          if (reusable && !disposed && !signal.aborted && !entry.closing && entry.backend === currentConfig.backend) {
            try {
              unbind(entry);
              await retireBridge(entry);
              if (rejectedToolRequest &&
                  toolContext.get(rejectedToolRequest.options) !== rejectedToolRequest.context) reusable = false;
            } catch (error) { await close(entry); throw error; }
            if (reusable && !entry.closing && !signal.aborted && !disposed && entry.backend === currentConfig.backend) park(entry);
            else await close(entry);
          } else await close(entry);
        }
      } catch (error) {
        if (terminal) throw safeFailure(error, signal);
      } finally { release(); }
    }
    checkLive(signal);
    yield terminal;
  }

  function createStream(options, prepared) {
    // AsyncGenerator.return() alone waits behind a pending next(). Abort the
    // in-flight operation first so explicit stream shutdown is prompt too.
    const consumer = new AbortController();
    const iterator = generate(options, consumer, prepared);
    return {
      [Symbol.asyncIterator]() { return this; },
      next: value => iterator.next(value),
      return(value) { consumer.abort(); return iterator.return(value); },
      throw() { consumer.abort(); return iterator.throw(failure('ABORTED')); },
    };
  }

  return new class extends LlmAdapter {
    providerInfo() { return { id: PROVIDER, name: 'Antigravity CLI Native' }; }
    providerRetryPolicy() { return RETRY_POLICY; }
    imageRequestTarget() { return promptImageTarget(); }
    async refreshCatalog(signal) {
      return (await this.refreshCatalogStatus(signal)).models;
    }
    async refreshCatalogStatus(signal) {
      try {
        const config = configSnapshot(signal);
        const catalog = await readCatalog(config, signal, 'refresh');
        checkBackend(config.backend, signal);
        const copy = structuredClone(catalog);
        copy.models = copy.models.map(model => withContextWindow(config.backend, model));
        return copy;
      } catch (error) { throw safeFailure(error, signal); }
    }
    async listModels(provider = PROVIDER) {
      try {
        if (provider !== PROVIDER) throw failure('AGY_INVALID_REQUEST');
        const config = configSnapshot();
        const { models } = await readCatalog(config, undefined, 'list');
        checkBackend(config.backend);
        return structuredClone(models).map(model => withContextWindow(config.backend, model));
      } catch (error) { throw safeFailure(error); }
    }
    async resolveModel(provider, model, signal) {
      try { return (await findModel(provider, model, signal)).model; }
      catch (error) { throw safeFailure(error, signal); }
    }
    async prepareCall(provider, model, signal) {
      try {
        const { config, model: known } = await findModel(provider, model, signal);
        checkLive(signal);
        return { model: known, stream: options => createStream(options, { config, model }) };
      } catch (error) { throw safeFailure(error, signal); }
    }
    stream(options) { return createStream(options); }
    dispose() {
      if (!disposed) {
        disposed = Promise.resolve().then(async () => {
          invalidateCatalog();
          const unused = discardWarm();
          await Promise.allSettled([
            unused,
            ...[...entries].map(close),
            Promise.resolve().then(() => toolContext.dispose()),
          ]);
        });
        const detach = stopListener;
        stopListener = undefined;
        try { if (typeof detach === 'function') detach(); } catch { /* the listener is no longer active */ }
        if (fiberSignal) fiberSignal.removeEventListener('abort', abortFiber);
        abortFiber();
      }
      return disposed;
    }
  }();
}
