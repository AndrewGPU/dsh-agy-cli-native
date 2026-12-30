import { createHash } from 'node:crypto';

const PROVIDER = 'agy-cli-native';
const PROTOCOL_VERSION = 1;
const text = value => typeof value === 'string' && value.length > 0;
const rows = value => Array.isArray(value) ? value : [];
const unsafeLabel = /[\p{Cc}\p{Bidi_Control}]/u;
const LOAD_DIGEST_SEED = 'agy-load-replay-v1';

function error(code, message) {
  return Object.assign(new Error(message), { code });
}

// One bounded streaming digest for committed turns and session/load replay.
// Consecutive same-role text is one segment; each image or resource block is
// its own segment. Switching role or type starts a new segment from the prior
// fixed-size digest and explicit role/type, so text chunk borders do not matter.
function loadAccumulator(previous) {
  let digest = previous?.digest ?? LOAD_DIGEST_SEED;
  let segments = previous?.segments ?? 0;
  let pending;
  let bad = false;
  const closeText = () => {
    if (!pending) return;
    digest = pending.hash.digest('hex');
    segments++;
    pending = undefined;
  };
  const start = (role, type) => createHash('sha256').update(digest).update('\0')
    .update(role).update('\0').update(type).update('\0');
  return {
    add(role, block) {
      if (bad) return;
      const type = block?.type;
      if (type === 'text' && typeof block.text === 'string') {
        if (!block.text.length) return;
        if (!pending || pending.role !== role) {
          closeText();
          pending = { role, hash: start(role, 'text') };
        }
        pending.hash.update(block.text, 'utf16le');
      } else if (type === 'image' && text(block.mimeType) && text(block.data)) {
        closeText();
        digest = start(role, 'image').update(JSON.stringify([block.mimeType, block.data])).digest('hex');
        segments++;
      } else if (type === 'resource' && text(block.resource?.uri) &&
                 text(block.resource.mimeType) && typeof block.resource.blob === 'string') {
        closeText();
        digest = start(role, 'resource')
          .update(JSON.stringify([block.resource.uri, block.resource.mimeType, block.resource.blob])).digest('hex');
        segments++;
      } else bad = true;
    },
    finish() {
      if (bad) return null;
      closeText();
      return segments ? { digest, segments } : null;
    },
  };
}

function choices(options, key = 'value', model = false) {
  const entries = new Map();
  for (const option of rows(options)) {
    // ACP select options can be grouped. A group's name is only a display label.
    const members = key === 'value' && Array.isArray(option?.options) ? option.options : [option];
    for (const member of members) {
      const id = member?.[key];
      // Model ids keep internal spaces. Effort ids still reject any whitespace.
      const badId = !text(id) || /[\p{Cc}\p{Cf}]/u.test(id) || (model ? id !== id.trim() : /\s/u.test(id));
      if (badId || entries.has(id)) continue;
      const name = text(member.name) ? member.name : id;
      const description = member.description;
      // Names never accept controls. Only a model description may contain tabs or line breaks.
      const badDescription = text(description) && unsafeLabel.test(model ? description.replace(/[\r\n\t]/g, '') : description);
      entries.set(id, {
        id,
        name: name.trim() && !unsafeLabel.test(name) ? name : id,
        ...(!badDescription && text(description) ? { description } : {}),
      });
    }
  }
  return entries;
}

function findOption(configOptions, ids, categories) {
  return rows(configOptions).find(row => ids.includes(row?.id))
    ?? rows(configOptions).find(row => text(row?.id) && categories.includes(row.category));
}

function configModel(result) {
  return findOption(result?.configOptions, ['model'], ['model']);
}

function configEffort(result) {
  return findOption(result?.configOptions, ['thought_level'], ['thought_level', 'thought']);
}

function modelChoices(result) {
  const option = configModel(result);
  if (option) return option.type === 'select' ? choices(option.options, 'value', true) : new Map();
  return choices(result.models?.availableModels, 'modelId', true);
}

function effortChoices(option) {
  return option?.type === 'select' ? choices(option.options) : new Map();
}

function reasoning(result) {
  const option = configEffort(result);
  if (!option || rows(result?.configOptions).filter(row => row?.id === option.id).length !== 1) return undefined;
  const available = effortChoices(option);
  // ACP reports the session's current value, not a declared model default.
  // Leaving defaultEffort unset keeps the CLI's own default for new prompts.
  return available.size ? { efforts: [...available.values()] } : undefined;
}

function confirmedOption(result, configId, value) {
  const matching = rows(result?.configOptions).filter(row => row?.id === configId);
  const option = matching[0];
  const model = configId === 'model' || option?.category === 'model';
  return matching.length === 1 && option?.type === 'select' && option.currentValue === value
    && choices(option.options, 'value', model).has(value);
}

function strictCurrentOption(result, ids, categories, value) {
  const matching = rows(result?.configOptions).filter(row => ids.includes(row?.id) || categories.includes(row?.category));
  const option = matching[0];
  if (!text(value) || matching.length !== 1 || !text(option?.id) || option.type !== 'select' || option.currentValue !== value) return false;
  const members = rows(option.options).flatMap(row => Array.isArray(row?.options) ? row.options : [row]);
  return members.filter(row => row?.value === value).length === 1;
}

function noEffort(result) {
  if (!Array.isArray(result?.configOptions)) return false;
  for (const row of result.configOptions) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || !text(row.id) || row.id === 'thought_level') return false;
    if (row.category !== undefined && (!text(row.category) || row.category === 'thought_level' || row.category === 'thought')) return false;
  }
  return true;
}

function sessionParams(cwd, mcpServers) {
  return {
    cwd,
    mcpServers,
    _meta: { antigravity: { enabledTools: [], ...(mcpServers.length ? { eagerMcpServers: mcpServers.map(server => server.name) } : {}) } },
  };
}

function statusAgentInfo(info) {
  const name = info?.name;
  const version = info?.version;
  if (typeof name !== 'string' || name.length > 80 || !/^[a-z0-9][a-z0-9 ._+-]*$/i.test(name) ||
      typeof version !== 'string' || version.length > 48 ||
      !/^v?\d+(?:\.\d+)*(?:-[a-z0-9]+(?:[.-][a-z0-9]+)*)?(?:\+[a-z0-9]+(?:[.-][a-z0-9]+)*)?$/i.test(version)) return undefined;
  return { name, version };
}

// Same resume advertisement the live session uses. An object declares the
// capability; it does not mean this session opened an MCP connection.
function isDeclaredResume(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Conservative local budget so model-switch compaction has a context window
// before the first usage update. Not a live provider limit or max output.
function defaultContextWindowForModel(id) {
  const key = id.toLowerCase();
  if (key.startsWith('gemini-')) return 500_000;
  if (key.startsWith('claude-')) return 200_000;
  return 131_072;
}

/** Set up an ACP v1 client session. Authentication remains entirely with the local CLI. */
export async function openSession(rpc, { cwd, signal, mcpServers = [] }) {
  signal?.throwIfAborted();
  if (!text(cwd)) throw new TypeError('ACP requires a working directory.');
  if (!Array.isArray(mcpServers) || mcpServers.some(server => server?.type !== 'http')) {
    throw new TypeError('Only HTTP MCP servers are supported by this adapter.');
  }
  const init = await rpc.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }, { signal });
  signal?.throwIfAborted();
  if (init?.protocolVersion !== PROTOCOL_VERSION) {
    throw error('AGY_PROTOCOL_MISMATCH', 'The local agy CLI did not negotiate ACP v1.');
  }
  const httpMcpDeclared = init.agentCapabilities?.mcpCapabilities?.http === true;
  if (mcpServers.length && !httpMcpDeclared) {
    throw error('AGY_MCP_UNSUPPORTED', 'The local agy CLI does not advertise ACP HTTP MCP support.');
  }
  const prompt = init.agentCapabilities?.promptCapabilities;
  const capabilities = Object.fromEntries(['image', 'audio', 'embeddedContext']
    .filter(key => typeof prompt?.[key] === 'boolean').map(key => [key, prompt[key]]));
  const resumeDeclared = isDeclaredResume(init.agentCapabilities?.sessionCapabilities?.resume);
  const loadDeclared = init.agentCapabilities?.loadSession === true;
  const attachMethod = resumeDeclared ? 'session/resume' : loadDeclared ? 'session/load' : undefined;
  const acpDeclared = { image: capabilities.image === true, httpMcp: httpMcpDeclared, resume: resumeDeclared, load: loadDeclared };
  let session = await rpc.request('session/new', sessionParams(cwd, mcpServers), { signal });
  signal?.throwIfAborted();
  if (!text(session?.sessionId)) {
    throw error('AGY_PROTOCOL_MISMATCH', 'The local agy CLI did not return an ACP session ID.');
  }
  const { sessionId } = session;
  const modalities = capabilities.image === true ? ['text', 'image'] : ['text'];
  const agentInfo = statusAgentInfo(init.agentInfo);

  // Use only in a disposable catalog session: this changes its model, never
  // its effort, and does not send a prompt. Never reuse another model's options.
  async function discoverCatalog(signal, { probeTimeoutMs = 6000 } = {}) {
    signal?.throwIfAborted();
    const option = configModel(session);
    const current = option ? option.currentValue : session.models?.currentModelId;
    const models = [...modelChoices(session).values()].map(model => ({
      ...model, provider: PROVIDER, inputModalities: [...modalities],
      context: { contextWindow: defaultContextWindowForModel(model.id) },
    }));
    const initial = (!option || confirmedOption(session, option.id, current)) && models.find(row => row.id === current);
    const initialReasoning = initial && reasoning(session);
    if (initialReasoning) initial.reasoning = initialReasoning;
    const catalog = { models, acpDeclared: { ...acpDeclared }, ...(agentInfo && { agentInfo }) };
    if (option?.type !== 'select') return catalog;
    let effortProbeTimeouts = 0;
    let unconfirmedModels = 0;

    for (const row of models) {
      signal?.throwIfAborted();
      if (row === initial) continue;
      let reply;
      // Cancel only this probe, never the shared ACP transport.
      const probeTimeout = AbortSignal.timeout(probeTimeoutMs);
      const probeSignal = signal ? AbortSignal.any([signal, probeTimeout]) : probeTimeout;
      try {
        reply = await rpc.request('session/set_config_option', { sessionId, configId: option.id, value: row.id },
          { signal: probeSignal });
      } catch (err) {
        signal?.throwIfAborted();
        if (rpc.closed) throw err;
        // A refusal is local to this model, except that an unsupported setter
        // means there is no way to read further peers. Transport/abort is fatal.
        if (err?.code === 'RPC_REJECTED') {
          if (err.rpcCode === -32800) throw err;
          if (err.rpcCode === -32601) break;
          continue;
        }
        // Only this probe's own timeout skips the model. A caller abort or a
        // transport failure remains fatal.
        if (probeTimeout.aborted && !signal?.aborted) {
          effortProbeTimeouts++;
          continue;
        }
        throw err;
      }
      signal?.throwIfAborted();
      // The matching RPC response owns this config snapshot. Uncorrelated
      // session/update notifications (including late ones) cannot substitute.
      if (!confirmedOption(reply, option.id, row.id) || configModel(reply)?.id !== option.id) {
        unconfirmedModels++;
        continue;
      }
      const metadata = reasoning(reply);
      if (metadata) row.reasoning = metadata;
    }
    return effortProbeTimeouts || unconfirmedModels
      ? { ...catalog, incomplete: true, incompleteDiagnostics: { effortProbeTimeouts, unconfirmedModels } }
      : catalog;
  }

  let activeModel = configModel(session)?.currentValue ?? session.models?.currentModelId;
  let initialEffort;
  let effortRequested = false;

  const modelConfirmed = () => {
    const option = configModel(session);
    return activeModel !== undefined && option?.type === 'select' && option.currentValue === activeModel;
  };
  const confirmedEffort = value => {
    const option = configEffort(session);
    return modelConfirmed() && option?.currentValue === value && effortChoices(option).has(value);
  };
  const defaultEffort = () => {
    return initialEffort !== undefined && modelConfirmed() &&
      effortChoices(configEffort(session)).has(initialEffort) ? initialEffort : undefined;
  };

  async function setConfigOption(option, value, signal, expectedModel) {
    const reply = await rpc.request('session/set_config_option', { sessionId, configId: option.id, value }, { signal });
    signal?.throwIfAborted();
    if (!confirmedOption(reply, option.id, value)) {
      throw error('AGY_CONFIG_REJECTED', 'The local agy CLI did not confirm the requested ACP option.');
    }
    const reported = configModel(reply)?.currentValue;
    if (expectedModel !== undefined && reported !== undefined && reported !== expectedModel) {
      throw error('AGY_CONFIG_REJECTED', 'The local agy CLI reported a different model after updating an ACP option.');
    }
    session = { ...session, configOptions: reply.configOptions };
  }

  async function select(model, reasoningEffort, signal) {
    signal?.throwIfAborted();
    const expectedModel = model ?? activeModel;
    if (model !== undefined) {
      const available = modelChoices(session);
      if (!available.has(model)) {
        if (available.size === 0) {
          throw error('AGY_EMPTY_CATALOG', 'Antigravity CLI did not advertise any models.');
        }
        throw error('AGY_MODEL_UNAVAILABLE', 'The requested model is not selectable in the local agy CLI session.');
      }
      const option = configModel(session);
      if (option) {
        if (option.currentValue !== model) {
          await setConfigOption(option, model, signal, expectedModel);
        }
      } else if (session.models?.currentModelId !== model) {
        // Older ACP agents may expose only the legacy model list and setter.
        await rpc.request('session/set_model', { sessionId, modelId: model }, { signal });
        signal?.throwIfAborted();
        // The legacy acknowledgement does not confirm options for this model.
        // In particular, an effort reported for the previous model is stale.
        session = { ...session, configOptions: [], models: { ...session.models, currentModelId: model } };
      }
      activeModel = model;
      if (initialEffort === undefined) {
        const currentModel = configModel(session);
        const currentEffort = configEffort(session);
        if (currentModel?.type === 'select' && currentModel.currentValue === model &&
            effortChoices(currentEffort).has(currentEffort?.currentValue)) {
          initialEffort = currentEffort.currentValue;
        }
      }
    }
    if (reasoningEffort !== undefined) {
      // Re-check after setting the model: the agent may return different effort options now.
      const option = configEffort(session);
      if (!effortChoices(option).has(reasoningEffort)) {
        throw error('AGY_EFFORT_UNAVAILABLE', 'The requested reasoning effort is not selectable in the local agy CLI session.');
      }
      // A rejected local option is not a requested effort for later attach checks.
      effortRequested = true;
      if (option.currentValue !== reasoningEffort) await setConfigOption(option, reasoningEffort, signal, expectedModel);
    }
  }

  // One attachment method is chosen at handshake time. Only an explicit
  // session/resume rejection may try the same ACP session/load once, and only
  // when both methods were advertised at handshake.
  const canResume = mcpServers.length > 0 && httpMcpDeclared && attachMethod !== undefined;
  const canLoadAfterResume = canResume && resumeDeclared && loadDeclared;
  const loadable = canResume && loadDeclared;
  let loadSummary;
  let binarySent = false;

  function rememberTurn(prompt, assistantText, toolBinary = false) {
    if (!canResume) return;
    if (!Array.isArray(prompt) || !text(assistantText)) {
      if (loadable) loadSummary = null;
      return;
    }
    if (toolBinary === true) binarySent = true;
    const next = loadable && loadSummary !== null ? loadAccumulator(loadSummary) : undefined;
    for (const block of prompt) {
      if (block?.type === 'image' || block?.type === 'resource') binarySent = true;
      next?.add('user', block);
    }
    if (!loadable) return;
    if (!next) return;
    next.add('agent', { type: 'text', text: assistantText });
    loadSummary = next.finish();
  }

  function replayFailure(message) {
    return error('AGY_LOAD_REPLAY_MISMATCH', message);
  }

  async function attach(method, mcpServers, signal) {
    signal?.throwIfAborted();
    if (!Array.isArray(mcpServers) || !mcpServers.length || mcpServers.some(server => server?.type !== 'http')) {
      throw new TypeError('Resume requires at least one HTTP MCP server.');
    }
    const model = activeModel;
    const effort = configEffort(session)?.currentValue;
    const allowAbsentEffort = !effortRequested && noEffort(session);
    const modelOk = result => strictCurrentOption(result, ['model'], ['model'], model);
    const effortOk = result => allowAbsentEffort
      ? noEffort(result)
      : strictCurrentOption(result, ['thought_level'], ['thought_level', 'thought'], effort);
    const configFailure = message => method === 'session/load' && binarySent
      ? replayFailure(message) : error('AGY_CONFIG_REJECTED', message);
    if (!modelOk(session) || !effortOk(session)) {
      throw configFailure('The current ACP model or reasoning effort is not confirmed.');
    }
    const expected = method === 'session/load' ? loadSummary : undefined;
    if (method === 'session/load' && !expected) {
      throw replayFailure('The local agy CLI session/load replay cannot be verified.');
    }
    const replay = expected ? loadAccumulator() : undefined;
    const onUpdate = replay ? params => {
      const update = params?.update;
      const role = update?.sessionUpdate === 'user_message_chunk' ? 'user' :
        update?.sessionUpdate === 'agent_message_chunk' ? 'agent' : undefined;
      if (role) replay.add(role, update.content);
    } : undefined;
    // session/load replays history before its reply. Only this local
    // accumulator sees those chunks; session/resume installs no subscriber.
    let reply;
    try {
      reply = await rpc.request(method, { sessionId, ...sessionParams(cwd, mcpServers) }, {
        signal, ...(onUpdate ? { onUpdate } : {}),
      });
    } catch (err) {
      signal?.throwIfAborted();
      if (method !== 'session/load' || !binarySent || err?.name === 'AbortError' ||
          err?.code === 'ABORT_ERR' || err?.rpcCode === -32800) throw err;
      throw replayFailure('The local agy CLI session/load could not verify the committed conversation.');
    }
    signal?.throwIfAborted();
    if (replay) {
      const observed = replay.finish();
      if (!observed || observed.digest !== expected.digest || observed.segments !== expected.segments) {
        throw replayFailure('The local agy CLI did not replay the committed conversation.');
      }
    }
    if (!reply || typeof reply !== 'object' || Array.isArray(reply) ||
        (Object.hasOwn(reply, 'sessionId') && reply.sessionId !== sessionId) ||
        !modelOk(reply) || !effortOk(reply)) {
      throw configFailure('The local agy CLI did not confirm the resumed ACP model and reasoning effort.');
    }
    session = { ...session, configOptions: reply.configOptions };
  }

  async function resume(mcpServers, signal) { return attach(attachMethod, mcpServers, signal); }
  async function load(mcpServers, signal) { return attach('session/load', mcpServers, signal); }

  return { sessionId, capabilities, discoverCatalog, select, defaultEffort, confirmedEffort,
    ...(canResume ? { resume } : {}), ...(canLoadAfterResume ? { load } : {}),
    ...(canResume ? { rememberTurn, hasBinaryAttachments: () => binarySent } : {}) };
}
