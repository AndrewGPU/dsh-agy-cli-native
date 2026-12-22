const PROVIDER = 'agy-cli-native';
const PROTOCOL_VERSION = 1;
const text = value => typeof value === 'string' && value.length > 0;
const rows = value => Array.isArray(value) ? value : [];

function error(code, message) {
  return Object.assign(new Error(message), { code });
}

function choices(options, key = 'value') {
  const entries = new Map();
  for (const option of rows(options)) {
    // ACP select options can be grouped. A group's name is only a display label.
    const members = key === 'value' && Array.isArray(option?.options) ? option.options : [option];
    for (const member of members) {
      const id = member?.[key];
      if (!text(id) || entries.has(id)) continue;
      entries.set(id, {
        id,
        name: text(member.name) ? member.name : id,
        ...(text(member.description) ? { description: member.description } : {}),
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
  return findOption(result.configOptions, ['model'], ['model']);
}

function configEffort(result) {
  return findOption(result.configOptions, ['thought_level'], ['thought_level', 'thought']);
}

function modelChoices(result) {
  const option = configModel(result);
  if (option) return option.type === 'select' ? choices(option.options) : new Map();
  return choices(result.models?.availableModels, 'modelId');
}

const effortOrder = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function reasoning(result) {
  const option = configEffort(result);
  if (option?.type !== 'select') return undefined;
  const efforts = [...choices(option.options).values()];
  // Known sizes are least to greatest in DSH; prefer agent order for opaque vocabularies.
  if (efforts.every(effort => effortOrder.includes(effort.id))) {
    efforts.sort((a, b) => effortOrder.indexOf(a.id) - effortOrder.indexOf(b.id));
  }
  return efforts.length ? { efforts } : undefined;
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
  if (mcpServers.length && init.agentCapabilities?.mcpCapabilities?.http !== true) {
    throw error('AGY_MCP_UNSUPPORTED', 'The local agy CLI does not advertise ACP HTTP MCP support.');
  }
  const prompt = init.agentCapabilities?.promptCapabilities;
  const capabilities = Object.fromEntries(['image', 'audio', 'embeddedContext']
    .filter(key => typeof prompt?.[key] === 'boolean').map(key => [key, prompt[key]]));
  let session = await rpc.request('session/new', {
    cwd,
    mcpServers,
    _meta: { antigravity: { enabledTools: [], ...(mcpServers.length ? { eagerMcpServers: mcpServers.map(server => server.name) } : {}) } },
  }, { signal });
  signal?.throwIfAborted();
  if (!text(session?.sessionId)) {
    throw error('AGY_PROTOCOL_MISMATCH', 'The local agy CLI did not return an ACP session ID.');
  }
  const { sessionId } = session;
  const modalities = capabilities.image === true ? ['text', 'image'] : ['text'];
  // Discovery is read-only. The thought-level options belong to the initial
  // current model; peers are validated after selection during a prompt.
  const current = configModel(session)?.currentValue ?? session.models?.currentModelId;
  const metadata = reasoning(session);
  const models = [...modelChoices(session).values()].map(model => ({
    ...model, provider: PROVIDER, inputModalities: [...modalities],
    ...(model.id === current && metadata ? { reasoning: metadata } : {}),
  }));

  async function setConfigOption(option, value, signal) {
    const reply = await rpc.request('session/set_config_option', { sessionId, configId: option.id, value }, { signal });
    signal?.throwIfAborted();
    const current = rows(reply?.configOptions).find(row => row?.id === option.id);
    if (current?.type !== 'select' || current.currentValue !== value || !choices(current.options).has(value)) {
      throw error('AGY_CONFIG_REJECTED', 'The local agy CLI did not confirm the requested ACP option.');
    }
    session = { ...session, configOptions: reply.configOptions };
  }

  async function select(model, reasoningEffort, signal) {
    signal?.throwIfAborted();
    if (model !== undefined) {
      if (!modelChoices(session).has(model)) {
        throw error('AGY_MODEL_UNAVAILABLE', 'The requested model is not selectable in the local agy CLI session.');
      }
      const option = configModel(session);
      if (option) {
        if (option.currentValue !== model) await setConfigOption(option, model, signal);
      } else if (session.models?.currentModelId !== model) {
        // Older ACP agents may expose only the legacy model list and setter.
        await rpc.request('session/set_model', { sessionId, modelId: model }, { signal });
        signal?.throwIfAborted();
        session = { ...session, models: { ...session.models, currentModelId: model } };
      }
    }
    if (reasoningEffort !== undefined) {
      // Re-check after setting the model: the agent may return different effort options now.
      const option = configEffort(session);
      if (option?.type !== 'select' || !choices(option.options).has(reasoningEffort)) {
        throw error('AGY_EFFORT_UNAVAILABLE', 'The requested reasoning effort is not selectable in the local agy CLI session.');
      }
      if (option.currentValue !== reasoningEffort) await setConfigOption(option, reasoningEffort, signal);
    }
  }

  return { sessionId, capabilities, models, select };
}
