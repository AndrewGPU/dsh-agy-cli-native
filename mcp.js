import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { setImageResizeNotice, withImageResizeNotices } from './messages.js';

const PROVIDER = 'agy-cli-native';
const MAX_TOOL_CALLS = 256;
const MAX_DISCOVERY_ENTRIES = 64;
const TOOL_STATES = new Set(['pending', 'in_progress', 'completed', 'failed']);
const TOKEN = 'x-dsh-mcp-token';
const BODY_LIMIT = 1024 * 1024;
const RESULT_LIMIT = 8 * 1024 * 1024;
const IMAGE_LIMIT = 1024 * 1024;
const MAX_RESULT_IMAGES = 8;
const IMAGE_MIME = /^image\/[a-z0-9.+-]{1,64}$/i;
const VERSIONS = new Set(['2025-11-25', '2025-06-18', '2025-03-26']);
const own = (object, key) => Object.hasOwn(object, key);
const record = value => value != null && typeof value === 'object' && !Array.isArray(value);
const string = value => typeof value === 'string' && value.length !== 0;
const requestKey = value => createHash('sha256').update(JSON.stringify(value)).digest('base64url');
const remember = (set, key) => {
  if (set.has(key)) return;
  if (set.size >= MAX_DISCOVERY_ENTRIES) set.delete(set.values().next().value);
  set.add(key);
};

function stepDeclarations(agent, toolStep, toolSet) {
  if (toolSet !== undefined && typeof toolSet?.view !== 'function') return;
  const legacy = toolSet?.view(agent);
  if (toolSet !== undefined && !(legacy instanceof Map)) return;
  if (toolStep === undefined) return legacy && new Map(legacy);
  if (toolStep?.agent !== agent || typeof toolStep.declares !== 'function') return;
  const { declarations } = toolStep;
  if (!Array.isArray(declarations)) return;
  const admitted = new Map();
  for (const entry of declarations) {
    if (!string(entry?.name) || admitted.has(entry.name) || !toolStep.declares(entry)) return;
    if (!legacy || legacy.get(entry.name) === entry) admitted.set(entry.name, entry);
  }
  return admitted;
}

// The hook scope is for event routing, not the request principal. Bind the
// captured declarations to the registered Agent, its Session and the exact
// turn signal. The signal can be reused by subsequent steps of the same turn.
export function captureToolContext(ctx) {
  let contexts = new WeakMap();
  const lifetime = new AbortController();
  const neutralizeIdentity = (presentation, modelSelection) => {
    if (modelSelection?.provider !== PROVIDER || !Array.isArray(presentation?.sections)) return presentation;
    let changed = false;
    const sections = presentation.sections.map(section => {
      if (section?.name !== 'harness:identity' || section?.text !== 'You are an AI agent powered by DeepSeek Harness.') return section;
      changed = true;
      return { ...section, text: 'You are an AI agent.' };
    });
    return changed ? { ...presentation, sections } : presentation;
  };
  const stop = ctx.on?.('system-prompt/assemble', async (_assembly, context, next) => {
    const { agent, session, signal, toolStep, toolSet, modelSelection } = context ?? {};
    let captured;
    if (!lifetime.signal.aborted && signal instanceof AbortSignal && !signal.aborted &&
        string(agent?.session?.id) && ctx.get?.('agents')?.get?.(agent.session.id) === agent &&
        (session === undefined || session === agent.session) && string(modelSelection?.provider)) {
      const previous = contexts.get(agent);
      // An unrelated assembly without a step gate is not a new tool request.
      if (toolStep === undefined && toolSet === undefined && previous?.requestSignal !== signal) {
        return neutralizeIdentity(await next(), modelSelection);
      }
      contexts.delete(agent);
      if (modelSelection.provider === PROVIDER) {
        let declarations;
        try { declarations = stepDeclarations(agent, toolStep, toolSet); }
        catch { /* A failed scoped resolution grants no tools. */ }
        if (declarations) {
          const revocation = new AbortController();
          captured = { agent, session: agent.session, requestSignal: signal, toolStep, toolSet,
            declarations, revocation, ready: false,
            signal: AbortSignal.any([signal, lifetime.signal, revocation.signal]) };
          contexts.set(agent, captured);
        }
      }
      previous?.revocation.abort();
    }
    try {
      const presentation = await next();
      if (captured) captured.ready = true;
      return neutralizeIdentity(presentation, modelSelection);
    } catch (error) {
      captured?.revocation.abort();
      throw error;
    }
  });
  return {
    get(options) {
      if (lifetime.signal.aborted || options?.provider !== PROVIDER || options.purpose != null ||
          !(options.signal instanceof AbortSignal) || options.signal.aborted || !string(options.sessionId)) return;
      const agent = ctx.get?.('agents')?.get?.(options.sessionId);
      const captured = contexts.get(agent);
      if (captured?.ready && !captured.signal.aborted && captured.requestSignal === options.signal &&
          captured.session === agent.session && agent.session.id === options.sessionId) return captured;
    },
    dispose() {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      contexts = new WeakMap();
      if (typeof stop === 'function') stop();
    },
  };
}

function toolCatalog(tools, declarations) {
  const result = new Map();
  const seen = new Set();
  if (!Array.isArray(tools)) return result;
  for (const item of tools) {
    const name = item?.name;
    if (!string(name) || !/^[A-Za-z0-9_.:/-]{1,128}$/.test(name) || !declarations.has(name)) continue;
    if (seen.has(name)) {
      result.delete(name);
      continue;
    }
    seen.add(name);
    if (typeof item.description !== 'string' || !record(item.parameters)) continue;
    const inputSchema = structuredClone(item.parameters);
    if (inputSchema.type != null && inputSchema.type !== 'object') continue;
    inputSchema.type = 'object';
    if (record(inputSchema.properties)) {
      let properties;
      for (const key of Object.keys(inputSchema.properties)) {
        const field = inputSchema.properties[key];
        if (!key.trim() || !record(field) || !own(field, 'title') || field.title !== key) continue;
        properties ??= { ...inputSchema.properties };
        properties[key] = { ...field };
        delete properties[key].title;
      }
      if (properties) inputSchema.properties = properties;
    }
    result.set(name, { name, description: item.description, inputSchema });
  }
  return result;
}

const CATALOG_COMPACT_BYTES = 60 * 1024;
const KEEP_PARAM_NAME = /(?:sandbox|permission|justif|approv|authoriz|consent|bypass|escalat|danger|confirm|force|secret|credential|password|protect|unsafe|destructiv|elevat|sudo)/i;
const SAFETY_TEXT = /\b(?:sandbox\w*|permission\w*|justif\w*|approv\w*|authoriz\w*|consent|bypass\w*|escalat\w*|danger(?:ous)?|confirm(?:ed|ing|ation|s)?|force|must|never|do(?:n't|\s+not)|should(?:\s+not|n't)|shall\s+not|cannot|can't|forbid\w*|prohibit\w*|disallow\w*|den(?:y|ied|ial|ies)|refus\w*|untrusted|protect(?:ed|ion|s)?|before\s+any|wider\s+access|only\s+after|rolled\s+back|rollback|unsafe|destructiv\w*|irreversibl\w*|secret\w*|credential\w*|password\w*|private\s+key|api\s+key|warning|caution|privileg\w*|sudo|elevat\w*|not\s+instructions|as\s+data|does\s+not\s+retract|can\s+execute|affects?\s+every\s+session)\b|沙箱|权限|授权|审批|批准|确认|同意|必须|禁止|严禁|不得|不要|请勿|切勿|危险|风险|受保护|不可信|不可逆|不可回滚|副作用|删除前|移动前|覆盖前|绕过|越权|提权|密钥|凭据|凭证|密码|敏感|机密|隐私|安全|警告|强制/i;
const MAX_SCHEMA_DEPTH = 5;
const PTC_TOOLS = new Set(['run_code', 'cua_run_code']);
const KEEP_FULL_TOOLS = new Set(['bash', 'ops_glob', 'ops_grep', 'dsh_browser_do']);
const KEEP_USAGE_RULES = {
  context_compression_retrieve: /\b(?:rout(?:e|es|ing)|ref|session:\/\/|tailtrim|query|start_line|max_lines|to_file|fallback|match:|clamp\w*|redirected)\b|路由|检索|回源|行号|范围|偏移/i,
};
const BOUNDARY = /([.!?])(\s+)|([。！？])(\s*)|(\r?\n[ \t]*\r?\n\s*)|(\r?\n)(?=[ \t]*(?:[-*+]|\d+[.)]|#)[ \t])/g;
const ABBREV = /(?:^|[\s(\[])(?:e\.g|i\.e|etc|vs|cf|al|approx|ref|fig|dr|mr|mrs|ms)\.$/i;
const BULLET_LINE = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]/;

function splitSentences(text) {
  const parts = [];
  let start = 0, sep = '';
  for (const m of text.matchAll(BOUNDARY)) {
    const end = m.index + (m[1] ?? m[3] ?? '').length, next = m.index + m[0].length;
    if (m[1] === '.') {
      const k = Math.max(start, m.index - 10), tail = (k > start ? 'x' : '') + text.slice(k, m.index + 1);
      if (text[m.index - 1] === '.' || ABBREV.test(tail) || (m.index - start <= 12 && /^[ \t]*\d+\.$/.test(text.slice(start, m.index + 1)))) continue;
    }
    if (next >= text.length && (m[1] || m[3])) break;
    const chunk = text.slice(start, end).trim();
    if (!chunk) continue;
    const raw = m[2] ?? m[4] ?? m[5] ?? m[6] ?? '';
    parts.push({ text: chunk, sep });
    sep = /\r?\n[ \t]*\r?\n/.test(raw) ? '\n\n' : raw.includes('\n') ? '\n' : m[3] ? raw : ' ';
    start = next;
  }
  const last = text.slice(start).trim();
  if (last) parts.push({ text: last, sep });
  return parts;
}

function leadClause(lead) {
  if (lead.length <= 24) return lead;
  const cut = /^([^()]{16,}?)(?:\s\(|[:;]\s|[：；]|\s[—–]\s|, (?:including|for example|falling back|such as) )/.exec(lead)?.[1].trimEnd();
  return cut && cut.length >= 16 ? cut : lead;
}

function compactDescription(text, usageRule) {
  const parts = splitSentences(text);
  if (parts.length === 0) return text;
  const matches = value => SAFETY_TEXT.test(value) || !!usageRule?.test(value);
  const lead = parts[0].text;
  const first = !usageRule && !SAFETY_TEXT.test(lead) && !/[:：]$/.test(lead) ? leadClause(lead) : lead;
  const kept = [first];
  let keepTail = matches(lead) && /[:：]$/.test(lead);
  for (const part of parts.slice(1)) {
    const cont = keepTail && ((part.sep !== '\n\n' && BULLET_LINE.test(part.text)) || part.sep === ' ' || part.sep === '');
    const keep = matches(part.text);
    if (keep || cont) {
      kept.push(part.sep + part.text);
      keepTail = (keep && /[:：]$/.test(part.text)) || cont;
    } else keepTail = false;
  }
  if (first !== lead && kept.length > 1 && kept[1].startsWith(' ')) kept[0] += '.';
  const joined = kept.join('');
  return joined.length < text.length ? joined : text;
}

function compactSchema(schema, budget, depth = 0) {
  if (!record(schema) || budget.needed <= 0) return schema;
  let next = schema;
  if (depth > 0 && own(schema, 'description') && typeof schema.description === 'string' && !SAFETY_TEXT.test(schema.description)) {
    const { description: _dropped, ...rest } = schema;
    // JSON omits undefined properties, so a description-only object has no comma.
    budget.needed -= descriptionBytes(_dropped) - (Object.values(rest).some(value => value !== undefined) ? 0 : 1);
    next = rest;
  }
  if (depth >= MAX_SCHEMA_DEPTH || budget.needed <= 0) return next;
  if (own(schema, 'properties') && record(schema.properties)) {
    let nextProperties;
    for (const [name, child] of Object.entries(schema.properties)) {
      if (budget.needed <= 0) break;
      if (!record(child) || KEEP_PARAM_NAME.test(name)) continue;
      const nextChild = compactSchema(child, budget, depth + 1);
      if (nextChild === child) continue;
      nextProperties ??= { ...schema.properties };
      Object.defineProperty(nextProperties, name, { value: nextChild, enumerable: true, writable: true, configurable: true });
    }
    if (nextProperties) {
      if (next === schema) next = { ...schema };
      next.properties = nextProperties;
    }
  }
  if (own(schema, 'items') && record(schema.items)) {
    const nextItems = compactSchema(schema.items, budget, depth + 1);
    if (nextItems !== schema.items) {
      if (next === schema) next = { ...schema };
      next.items = nextItems;
    }
  }
  return next;
}

// Large MCP catalogs exceed agy's eager tool budget, which drops the largest
// tools first. The byte threshold is heuristic, not an exact token count.
function hasEdgeDescription(text, description, trailing = false) {
  if (typeof text !== 'string' || typeof description !== 'string' || !/\S/.test(description) ||
      /\r?\n[ \t]*\r?\n/.test(description)) return false;
  if (trailing) {
    if (!text.endsWith(description)) return false;
    const prefix = text.slice(0, -description.length);
    const blank = /\r?\n[ \t]*\r?\n$/.exec(prefix);
    return !!blank && /\S/.test(prefix.slice(0, blank.index));
  }
  const blank = /\r?\n[ \t]*\r?\n/.exec(text);
  return !!blank && blank.index === description.length && text.startsWith(description) &&
    /\S/.test(text.slice(blank.index + blank[0].length));
}

function hasMiddleDescription(text, description) {
  if (typeof text !== 'string' || typeof description !== 'string' || !/\S/.test(description) ||
      /^\r?\n|\r?\n$/.test(description) || /\r?\n[ \t]*\r?\n/.test(description)) return false;
  const lastBody = text.trimEnd().length;
  let start = 0, hasBody = false;
  for (const blank of text.matchAll(/\r?\n(?:[ \t]*\r?\n)+/g)) {
    const end = blank.index, after = end + blank[0].length;
    if (start > 0 && hasBody && lastBody > after && text.slice(start, end) === description) return true;
    hasBody ||= /\S/.test(text.slice(start, end));
    start = after;
  }
  return false;
}

function hasParagraphDescription(text, description) {
  return hasEdgeDescription(text, description) ||
    hasEdgeDescription(text, description, true) ||
    hasMiddleDescription(text, description);
}

function catalogOverageBytes(tools, wireDelta) {
  const bytes = jsonBytes([...tools.values()]);
  return Math.max(0, Math.max(bytes, bytes + wireDelta) - CATALOG_COMPACT_BYTES);
}

const jsonBytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
// Count a description property including its comma; callers handle the sole-property case.
const descriptionBytes = value => Buffer.byteLength(',"description":', 'utf8') + jsonBytes(value);

function compactLargeCatalog(tools, wireDelta) {
  const deduped = new Set();
  const paragraphDescriptions = new Map();
  for (const tool of tools.values()) {
    const schema = tool.inputSchema;
    if (own(schema, 'description') && typeof schema.description === 'string' &&
        schema.description === tool.description) {
      delete schema.description;
      deduped.add(tool);
    } else if (own(schema, 'description') && hasParagraphDescription(tool.description, schema.description)) {
      paragraphDescriptions.set(tool, schema.description);
      delete schema.description;
    }
  }
  let needed = catalogOverageBytes(tools, wireDelta);
  if (needed === 0) return;

  // Stage 1: shorten tool-level prose only. Parameter descriptions remain
  // intact when this alone brings the original (or prefixed) estimate under
  // the limit. Stop in catalog order as soon as the larger estimate fits.
  for (const tool of tools.values()) {
    if (PTC_TOOLS.has(tool.name) || KEEP_FULL_TOOLS.has(tool.name) || deduped.has(tool)) continue;
    const description = tool.description;
    const nextDescription = compactDescription(description, own(KEEP_USAGE_RULES, tool.name) ? KEEP_USAGE_RULES[tool.name] : undefined);
    if (nextDescription === description) continue;
    let nextSchema = tool.inputSchema;
    let delta = jsonBytes(nextDescription) - jsonBytes(description);
    const schemaDescription = paragraphDescriptions.get(tool);
    if (schemaDescription !== undefined && nextDescription !== schemaDescription &&
        !hasParagraphDescription(nextDescription, schemaDescription)) {
      nextSchema = { description: schemaDescription, ...nextSchema };
      delta += descriptionBytes(schemaDescription);
    }
    if (own(nextSchema, 'description') && typeof nextSchema.description === 'string' &&
        nextSchema.description === nextDescription) {
      delta -= descriptionBytes(nextSchema.description);
      const { description: _duplicate, ...rest } = nextSchema;
      nextSchema = rest;
    }
    // Only these two strings can change. Count their JSON-escaped UTF-8 bytes
    // without serializing the schema or the entire catalog on every iteration.
    // Keep the deduped structure when shortening plus restoring would not shrink it.
    if (delta < 0) {
      tool.description = nextDescription;
      tool.inputSchema = nextSchema;
      needed += delta;
    }
    if (needed <= 0) return;
  }
  const budget = { needed };
  for (const tool of tools.values()) {
    if (PTC_TOOLS.has(tool.name)) continue;
    tool.inputSchema = compactSchema(tool.inputSchema, budget);
    if (budget.needed <= 0) break;
  }
}

function declaredView(context) {
  try { return context.toolSet?.view(context.agent) ?? null; }
  catch { return null; }
}

function scopedDefinitions(tools, { agent, toolStep }, count) {
  try {
    let definitions;
    if (typeof tools?.definitions === 'function') definitions = tools.definitions(agent);
    else if (toolStep !== undefined && count > 1 && typeof tools?.getAll === 'function') {
      try { definitions = tools.getAll(agent); }
      catch { return undefined; }
    }
    else return undefined; // Older host or single-tool request: use get per tool.
    if (!Array.isArray(definitions)) return null;
    const byName = new Map();
    for (const definition of definitions) {
      if (!string(definition?.name) || byName.has(definition.name)) return null;
      byName.set(definition.name, definition);
    }
    return byName;
  } catch { return null; }
}

function isDeclaredNow(tools, context, name, view, definitions) {
  const { agent, declarations, toolSet, toolStep } = context;
  const declared = declarations.get(name);
  try {
    return declared?.name === name &&
      (definitions === undefined ? tools?.get?.(name, agent) : definitions?.get(name)) === declared &&
      (!toolStep || toolStep.declares(declared)) &&
      (!toolSet || (view === undefined ? declaredView(context) : view).get(name) === declared);
  } catch { return false; }
}

// agy 1.6.2 adds top-level toolSummary in ACP but not in the MCP arguments.
// Do not discard a field the host declared, or accept mismatched ACP fields.
function acpArguments(update, tool) {
  if (!record(update)) return null;
  const raw = own(update, 'rawInput');
  const args = own(update, 'args');
  if ((raw && !record(update.rawInput)) || (args && !record(update.args)) ||
      (raw && args && !isDeepStrictEqual(update.rawInput, update.args))) return null;
  if (!raw && !args) return undefined;
  const result = { ...(raw ? update.rawInput : update.args) };
  if (typeof result.toolSummary === 'string' && !own(tool.inputSchema.properties ?? {}, 'toolSummary')) delete result.toolSummary;
  return result;
}

const TOOL_TEXT_FOLD_BYTES = 8800;
const ANSI_SEQUENCE = /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B\u009C]*(?:\u0007|\u001B\\|\u009C)|[PX^_][^\u001B\u009C]*(?:\u001B\\|\u009C)|(?![\[\]PX^_\\])[ -/]*[0-~])|\u009B[0-?]*[ -/]*[@-~]|\u009D[^\u0007\u009C]*(?:\u0007|\u009C|\u001B\\)|[\u0090\u0098\u009E\u009F][^\u001B\u009C]*(?:\u001B\\|\u009C)/g;
// A maxBytes+1 UTF-16 window covers maxBytes UTF-8 bytes; an outer split surrogate stays outside the kept budget.
function toolTextHead(value, maxBytes) {
  if (maxBytes <= 0) return '';
  const buffer = Buffer.from(value.slice(0, maxBytes + 1), 'utf8');
  if (buffer.length <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString('utf8');
}

function toolTextTail(value, maxBytes) {
  if (maxBytes <= 0) return '';
  // Same bound as head: the last maxBytes+1 UTF-16 units cover the kept tail.
  const buffer = Buffer.from(value.slice(-(maxBytes + 1)), 'utf8');
  if (buffer.length <= maxBytes) return value;
  let start = buffer.length - maxBytes;
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start++;
  return buffer.subarray(start).toString('utf8');
}

// Strip terminal control output and carriage-return redraws from tool text only.
function cleanToolText(value) {
  if (!/[\u001B\u009B\r\u0007\u009C]/.test(value)) return value;
  if (!/[\u001B\u009B\r]/.test(value)) {
    // Scan only terminated pure-C1 spans; leave an unterminated tail untouched.
    const st = value.lastIndexOf('\u009C') + 1;
    const bel = value.lastIndexOf('\u0007') + 1;
    const head = value.slice(0, st).replace(ANSI_SEQUENCE, '');
    const middle = bel > st ? value.slice(st, bel).replace(/\u009D[^\u0007]*\u0007/g, '') : '';
    return head + middle + value.slice(Math.max(st, bel));
  }
  const stripped = value.replace(ANSI_SEQUENCE, '');
  if (!stripped.includes('\r')) return stripped;
  return stripped.split('\n').map(line => {
    if (!line.includes('\r')) return line;
    const trimmed = line.replace(/\r+$/, '');
    if (!trimmed.includes('\r')) return trimmed;
    return trimmed.slice(trimmed.lastIndexOf('\r') + 1);
  }).join('\n');
}

// Only these exact host tools return terminal output.
const TERMINAL_TOOL_NAMES = new Set(['bash', 'pwsh', 'terminal_open', 'terminal_send', 'terminal_read']);

// Keep half of the remaining budget at each end, with the marker inside it.
function foldToolText(value, total) {
  if (total <= TOOL_TEXT_FOLD_BYTES) return value;
  const marker = `\n[... ${total} bytes omitted ...]\n`;
  const available = Math.max(0, TOOL_TEXT_FOLD_BYTES - Buffer.byteLength(marker, 'utf8'));
  const headBudget = Math.ceil(available / 2);
  return toolTextHead(value, headBudget) + marker + toolTextTail(value, available - headBudget);
}

// Accept the durable reference fields the host handle needs; backend-specific
// name policy stays with the host.
function validFileRef(ref) {
  if (!record(ref) || typeof ref.attachmentId !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(ref.attachmentId) ||
      typeof ref.name !== 'string' || !ref.name.trim() || ref.name === '.' || ref.name === '..' ||
      /[/\\\u0000-\u001f\u007f]/.test(ref.name)) return false;
  return Number.isSafeInteger(ref.bytes) && ref.bytes >= 0;
}

function error(code, message) { return { error: { code, message } }; }
function failure(text = 'The host tool failed or was denied.') {
  return { isError: true, content: [{ type: 'text', text }] };
}
function noticeText(message, goalTag, successfulTool) {
  if (!record(message) || message.role !== 'user' || !record(message.source) ||
      message.source.form !== 'notice' || !Array.isArray(message.content) ||
      message.content.length !== 1) return;
  const { kind } = message.source;
  if (kind !== 'repeat-tool-reminder' && kind !== 'tool-goal' && kind !== 'cua-held-inputs') return;
  const [part] = message.content;
  if (part?.type !== 'text' || !string(part.text)) return;
  if (kind === 'cua-held-inputs') {
    if ((successfulTool !== 'run_code' && successfulTool !== 'cua_run_code') ||
        !part.text.startsWith('<system-reminder>\nCUA inputs are still held:\n') ||
        !part.text.endsWith('\n</system-reminder>')) return;
    return part.text;
  }
  if (kind === 'tool-goal' && (!goalTag || !part.text.startsWith(`<${goalTag}>`) ||
      !part.text.endsWith(`</${goalTag}>`))) return;
  return part.text;
}

function workspaceSwitchFailure(result) {
  if (result?.error?.info?.name !== 'CodeRunFailedError' || result.error?.info?.code !== 'CODE_RUN_FAILED' ||
      result.isError !== true ||
      typeof result.error.message !== 'string') return false;
  const prefix = 'code run failed (abort): The workspace root changed to ';
  const suffix = '. The current program was stopped.';
  const newline = result.error.message.indexOf('\n');
  const firstLine = newline < 0 ? result.error.message : result.error.message.slice(0, newline);
  if (!firstLine.startsWith(prefix) || !firstLine.endsWith(suffix)) return false;
  const root = firstLine.slice(prefix.length, -suffix.length);
  try {
    const decoded = JSON.parse(root);
    return string(decoded) && JSON.stringify(decoded) === root;
  } catch { return false; }
}

function ptcModeContent(message, mode) {
  if (mode === undefined ||
      message?.role !== 'user' || !record(message.source) ||
      message.source.kind !== 'ptc-mode' || message.source.form !== undefined ||
      !Array.isArray(message.content) || message.content.length === 0) return;
  const failedWorkspaceSwitch = mode === 'failed';
  for (const part of message.content) {
    if (part?.type === 'text') {
      if (typeof part.text !== 'string') return;
    } else if (part?.type === 'image') {
      if (failedWorkspaceSwitch) return;
      if (!record(part.attachment) || !string(part.attachment.attachmentId)) return;
    } else if (part?.type === 'file') {
      if (failedWorkspaceSwitch) return;
      if (!validFileRef(part.attachment)) return;
    } else return;
  }
  return message.content;
}

async function modelContent(result, ctx, signal, goalTag, toolName, requestId) {
  // This is the authoritative ToolExecutionResult, not ToolResultMessage
  // (the latter has an optional error flag in history).
  if (typeof result?.isError !== 'boolean' || !Array.isArray(result.content)) return failure();
  const failed = result.isError;
  const runTool = PTC_TOOLS.has(toolName);
  const ptcMode = runTool ? (failed ? (workspaceSwitchFailure(result) ? 'failed' : undefined) : 'success') : undefined;
  const content = [];
  const resizeNotices = new Map();
  let remaining = RESULT_LIMIT - 1024; // Reserve the MCP result envelope.
  let images = 0;
  // Per-result reuse of successful durable image reads. The reader is fixed
  // lazily on first use; entries retain the target and a complete-ref snapshot.
  const imageCache = [];
  let imageReader;
  const unavailable = { type: 'text', text: '[Additional context unavailable: bridge result size limit]' };
  const unavailableSize = Buffer.byteLength(JSON.stringify(unavailable)) + 1;
  async function append(parts, extra) {
    for (const part of parts) {
      signal.throwIfAborted();
      let item;
      if (part?.type === 'text' && typeof part.text === 'string') {
        const text = TERMINAL_TOOL_NAMES.has(toolName) ? cleanToolText(part.text) : part.text;
        const bytes = Buffer.byteLength(text, 'utf8');
        const value = bytes > remaining ? foldToolText(text, bytes) : text;
        if (failed && !value) continue;
        item = { type: 'text', text: value };
      } else if (!failed && part?.type === 'image') {
        const maxImageBytes = Math.min(IMAGE_LIMIT, Math.floor(Math.max(0, remaining - 128) / 4) * 3);
        if (part.offloaded !== true && ++images <= MAX_RESULT_IMAGES && maxImageBytes > 0) {
          const ref = part.attachment;
          if (string(ref?.attachmentId)) {
            if (!imageReader) {
              const attachments = ctx.get?.('attachments');
              if (typeof attachments?.readImageRequest === 'function') {
                imageReader = { attachments, readImageRequest: attachments.readImageRequest };
              }
            }
            if (imageReader) {
              const { attachments, readImageRequest } = imageReader;
              let cached;
              try {
                cached = imageCache.find(entry => entry.maxImageBytes === maxImageBytes &&
                  isDeepStrictEqual(entry.ref, ref));
              } catch { /* A failed lookup must not discard the original image. */ }
              if (cached) {
                signal.throwIfAborted();
                item = { type: 'image', data: cached.data, mimeType: cached.mimeType };
                setImageResizeNotice(resizeNotices, item, ref, cached);
              } else {
                let snapshot;
                try { snapshot = structuredClone(ref); } catch { /* Read without caching. */ }
                try {
                  const image = await readImageRequest.call(attachments, ref, {
                    width: 2048, height: 2048, maxImageBytes, imageTargetBytes: maxImageBytes,
                  }, signal);
                  signal.throwIfAborted();
                  if (image?.data instanceof Uint8Array && image.data.byteLength > 0 && image.data.byteLength <= maxImageBytes &&
                      typeof image.mediaType === 'string' && IMAGE_MIME.test(image.mediaType)) {
                    item = { type: 'image', data: Buffer.from(image.data).toString('base64'), mimeType: image.mediaType };
                    setImageResizeNotice(resizeNotices, item, snapshot ?? ref, image);
                    if (snapshot !== undefined && isDeepStrictEqual(snapshot, ref)) imageCache.push({
                      ref: snapshot, maxImageBytes, data: item.data, mimeType: item.mimeType,
                      width: image.width, height: image.height,
                    });
                  }
                } catch { signal.throwIfAborted(); }
              }
            }
          } else if (!ref) {
            const { data, mimeType } = part;
            if (string(data) && data.length <= Math.floor(maxImageBytes / 3) * 4 &&
                data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(data) &&
                typeof mimeType === 'string' && IMAGE_MIME.test(mimeType)) {
              item = { type: 'image', data, mimeType };
            }
          }
        }
        item ??= { type: 'text', text: '[Image unavailable in the host tool result]' };
      } else if (!failed && part?.type === 'file') {
        let text;
        try {
          const ref = part.attachment;
          if (part.offloaded !== true && validFileRef(ref)) {
            const llm = ctx.get?.('llm');
            const value = typeof llm?.fileRequestText === 'function' ? llm.fileRequestText(ref) : undefined;
            signal.throwIfAborted();
            if (string(value) && value.trim()) text = value;
          }
        } catch { signal.throwIfAborted(); }
        item = { type: 'text', text: text ?? '[File unavailable in the host tool result]' };
      }
      if (!item) continue;
      if (extra && item.type === 'text' && !item.text) continue;
      // Validated base64 is ASCII and requires no JSON escaping.
      const size = item.type === 'image'
        ? Buffer.byteLength(JSON.stringify({ ...item, data: '' })) + 1 + item.data.length
        : Buffer.byteLength(JSON.stringify(item)) + 1;
      if (size > remaining) {
        if (!extra) return false;
        if (unavailableSize <= remaining) {
          remaining -= unavailableSize;
          content.push({ ...unavailable });
        }
        continue;
      }
      remaining -= size;
      content.push(item);
    }
    return true;
  }
  if (!await append(result.content, false)) return failure('The host tool result exceeds the bridge limit.');
  if (failed && !content.length) {
    const [item] = failure().content;
    remaining -= Buffer.byteLength(JSON.stringify(item)) + 1;
    content.push(item);
  }
  // ToolBatch flattens every result's contexts; only authorized notices on the
  // matched result follow its output. A goal notice is unique and success-only.
  const notices = Array.isArray(result.additionalContexts) ? result.additionalContexts : [];
  const goals = goalTag && !failed ? notices.filter(notice => record(notice?.source) &&
    notice.source.kind === 'tool-goal' && notice.source.form === 'notice') : [];
  const goal = goals.length === 1 ? goals[0] : undefined;
  for (const notice of notices) {
    signal.throwIfAborted();
    const text = noticeText(notice, notice === goal ? goalTag : undefined, failed ? undefined : toolName);
    if (!text || text.length > remaining) continue;
    const item = { type: 'text', text };
    const size = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (size > remaining) continue;
    remaining -= size;
    content.push(item);
  }
  // Reserve already-fitted primary image hints before PTC can consume the remaining budget.
  let resizeReserve = 0;
  for (const text of resizeNotices.values()) {
    const size = 1 + Buffer.byteLength(JSON.stringify({ type: 'text', text }), 'utf8');
    if (size <= remaining - resizeReserve) resizeReserve += size;
  }
  remaining -= resizeReserve;
  for (const notice of notices) {
    signal.throwIfAborted();
    const ptc = ptcModeContent(notice, ptcMode);
    if (ptc) await append(ptc, true);
  }
  remaining += resizeReserve;
  // Settle hooks last: they must not displace existing output or image hints.
  const projected = failed ? content : withImageResizeNotices(content, resizeNotices, remaining);
  let chargedEnvelope = false;
  for (const notice of notices) {
    if (!record(notice) || notice.role !== 'user' || !record(notice.source) || notice.source.form !== undefined ||
        (notice.source.kind !== 'hooks-codex' && notice.source.kind !== 'hooks-claude-code') ||
        !Array.isArray(notice.content) || !notice.content.length) continue;
    if (!chargedEnvelope) {
      const emptyResult = failed ? { isError: true, content: [] } : { content: [] };
      const envelopeBytes = jsonBytes({ jsonrpc: '2.0', id: requestId, result: emptyResult });
      // Each content block already charges a comma, including the first one.
      remaining -= Math.max(0, envelopeBytes - 1 - 1024);
      if (projected !== content) {
        let index = 0;
        for (const item of projected) {
          if (item === content[index]) index++;
          else remaining -= Buffer.byteLength(JSON.stringify(item)) + 1;
        }
      }
      chargedEnvelope = true;
    }
    const parts = [];
    let cost = 0;
    for (const part of notice.content) {
      if (!record(part) || part.type !== 'text' || !string(part.text) ||
          part.text.length > remaining - cost) { cost = Infinity; break; }
      const item = { type: 'text', text: part.text };
      cost += Buffer.byteLength(JSON.stringify(item)) + 1;
      if (cost > remaining) break;
      parts.push(item);
    }
    if (cost > remaining) continue;
    remaining -= cost;
    for (const part of parts) projected.push(part);
  }
  return failed ? { isError: true, content: projected } : { content: projected };
}

function abortsFor(req, res) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  req.once('aborted', abort);
  res.once('close', abort);
  return controller.signal;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', bytes => {
      size += bytes.length;
      if (size > BODY_LIMIT) {
        req.pause();
        resolve(undefined);
      } else chunks.push(bytes);
    });
    req.once('end', () => resolve(Buffer.concat(chunks, size)));
    req.once('aborted', () => reject(new Error('Request disconnected')));
    req.once('error', reject);
  });
}

function send(res, status, payload, close = false) {
  if (res.destroyed || res.writableEnded) return false;
  const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
  if (status === 405) headers.allow = 'POST';
  if (close) headers.connection = 'close';
  if (payload === undefined) {
    res.writeHead(status, headers).end();
    return false;
  }
  const body = JSON.stringify(payload);
  const bytes = Buffer.byteLength(body);
  if (bytes > RESULT_LIMIT) {
    const result = own(payload, 'result') && own(payload.result, 'content')
      ? { result: failure('The host tool result exceeds the bridge limit.') }
      : error(-32603, 'Response exceeds the bridge limit');
    send(res, status, { jsonrpc: '2.0', id: payload.id, ...result }, close);
    return false;
  }
  res.writeHead(status, { ...headers, 'content-type': 'application/json', 'content-length': bytes });
  res.end(body);
  return true;
}

/** One loopback MCP endpoint, dedicated to a single ACP process and session. */
export async function createBridge(ctx, toolContext) {
  // Keep each bridge distinct while leaving 50 of agy's 64 wire characters for the tool name.
  const serverName = `h${randomBytes(6).toString('base64url')}`;
  const wirePrefix = `mcp_${serverName}_`;
  const nameLimit = 64 - wirePrefix.length;
  const path = `/mcp/${randomBytes(24).toString('hex')}`;
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from(token);
  const sockets = new Set();
  let authority;
  let origin;
  let lease;
  let hostSession;
  let hostAgent;
  let acpSession;
  let closing;
  // Survives unbind so the adapter can see this turn's evidence. bind() clears it.
  let executed = false;
  let binarySent = false;

  function unbind() {
    const current = lease;
    lease = undefined;
    if (current) {
      current.signal.removeEventListener('abort', current.onAbort);
      current.revocation.abort();
      current.seen.clear();
      current.confirmed.clear();
      current.cancelled.clear();
      current.listedWait?.(false);
    }
  }

  function bind(options, acpSessionId, adapterSignal) {
    executed = false;
    binarySent = false;
    unbind();
    if (closing || (adapterSignal !== undefined && !(adapterSignal instanceof AbortSignal))) return false;
    if (acpSessionId !== undefined && (!string(acpSessionId) || (acpSession && acpSession !== acpSessionId))) {
      throw new Error('Cannot rebind MCP bridge to another ACP session');
    }
    if (!string(options?.sessionId) || (hostSession && hostSession !== options.sessionId)) {
      if (hostSession) throw new Error('Cannot rebind MCP bridge to another host session');
      return false;
    }
    hostSession = options.sessionId;
    if (acpSessionId !== undefined) acpSession = acpSessionId;
    const context = toolContext?.get(options);
    if (!context || context.agent.session.id !== hostSession || (hostAgent && hostAgent !== context.agent)) return false;
    hostAgent = context.agent;
    const { provider, sessionId, purpose } = options;
    // The adapter lifetime can only narrow a lease authorized by the host signal.
    const signal = adapterSignal === undefined ? context.signal : AbortSignal.any([context.signal, adapterSignal]);
    const tools = toolCatalog(options.tools, context.declarations);
    const requested = tools.size;
    const registry = ctx.get?.('tools');
    const definitions = scopedDefinitions(registry, context, tools.size);
    const view = declaredView(context);
    for (const name of tools.keys()) if (!isDeclaredNow(registry, context, name, view, definitions)) tools.delete(name);
    if (signal.aborted || tools.size === 0) return false;
    const wireTools = new Map();
    let wireDelta = 0;
    let serial = 0;
    for (const tool of tools.values()) {
      let name = tool.name;
      if (name.length > nameLimit || /[.:/]/.test(name)) {
        const base = name.replace(/[.:/]/g, '_');
        // Reserve every host name, even later declarations. The suffix is unique per lease.
        do {
          const suffix = `_${++serial}`;
          name = base.slice(0, nameLimit - suffix.length) + suffix;
        } while (context.declarations.has(name));
      } else {
        const schema = tool.inputSchema;
        if (own(schema, 'title') && schema.title === tool.name) delete schema.title;
      }
      const wireName = wirePrefix + name;
      wireTools.set(wireName, tool);
      wireDelta += wireName.length - tool.name.length;
    }
    compactLargeCatalog(tools, wireDelta);
    const current = { request: { provider, sessionId, purpose, signal: options.signal }, context,
      tools, wireTools, seen: new Map(), grantSequence: 0, acpSessionId, adapterSignal, signal,
      listed: undefined, confirmed: new Set(), cancelled: new Set(),
      withdrawn: tools.size < requested, listedWait: undefined,
      revocation: new AbortController(), onAbort: () => {
        if (lease === current) unbind();
      } };
    lease = current;
    signal.addEventListener('abort', current.onAbort, { once: true });
    return true;
  }

  function attach(acpSessionId, adapterSignal, holdPromptIdle) {
    const current = lease;
    if (closing || (adapterSignal !== undefined && !(adapterSignal instanceof AbortSignal))) {
      unbind();
      return false;
    }
    if (!string(acpSessionId) || (acpSession && acpSession !== acpSessionId)) {
      unbind();
      throw new Error('Cannot rebind MCP bridge to another ACP session');
    }
    if (!current || current.acpSessionId !== undefined || current.adapterSignal !== adapterSignal || !live(current)) {
      unbind();
      return false;
    }
    acpSession = acpSessionId;
    // undefined: no discovery yet; false: only a cancelled list remains.
    if (!listedTools(current).length || !live(current) || current.listed === false) {
      unbind();
      return false;
    }
    current.acpSessionId = acpSessionId;
    if (typeof holdPromptIdle === 'function') current.holdPromptIdle = holdPromptIdle;
    return true;
  }

  function live(current) {
    return current && lease === current && !current.signal.aborted &&
      toolContext.get(current.request) === current.context;
  }

  function cancelPreload(current, requestId, preload) {
    if (!preload || !live(current)) return;
    const key = requestKey(requestId);
    remember(current.cancelled, key);
    if (!current.confirmed.delete(key) || current.acpSessionId !== undefined) return;
    current.listed = current.confirmed.size > 0;
  }

  function cancelCall(current, requestId) {
    if (!live(current)) return;
    const key = requestKey(requestId);
    const calls = [...current.seen.values()].filter(pending => pending.requestKey === key && pending.inflight &&
      !pending.cancelAmbiguous);
    if (calls.length === 1) calls[0].inflight.abort();
  }

  function waitListed(timeoutMs) {
    const current = lease;
    if (!current || closing || current.withdrawn || !live(current)) return Promise.resolve(false);
    if (current.listed) return Promise.resolve(true);
    if (current.listedWait) return Promise.resolve(false);
    return new Promise(resolve => {
      let timer;
      const settle = value => {
        if (current.listedWait !== settle) return;
        current.listedWait = undefined;
        clearTimeout(timer);
        resolve(value);
      };
      current.listedWait = settle;
      timer = setTimeout(() => settle(false), timeoutMs);
      timer.unref?.();
    });
  }

  function available(current, name, registry = ctx.get?.('tools'), view, definitions) {
    if (!current.tools.has(name)) return false;
    if (isDeclaredNow(registry, current.context, name, view, definitions)) return true;
    // An observed withdrawal never regains authority within this lease.
    current.tools.delete(name);
    current.withdrawn = true;
    current.listedWait?.(false);
    for (const pending of current.seen.values()) if (pending.tool.name === name) {
      pending.grant = undefined;
      pending.inflight?.abort();
    }
    return false;
  }

  function listedTools(current) {
    if (!live(current)) return [];
    // Batch only this synchronous projection; separate lists and calls recheck live authority.
    const registry = ctx.get?.('tools');
    const definitions = scopedDefinitions(registry, current.context, current.tools.size);
    const view = declaredView(current.context);
    const listed = [];
    for (const [wireName, tool] of current.wireTools) {
      if (!available(current, tool.name, registry, view, definitions)) continue;
      const name = wireName.slice(wirePrefix.length);
      listed.push(name === tool.name ? tool : { ...tool, name });
    }
    return listed;
  }

  function observe(params) {
    const current = lease;
    if (!live(current) || !current.acpSessionId || params?.sessionId !== current.acpSessionId) return false;
    const update = params.update;
    if (!string(update?.toolCallId) ||
        (update.status !== undefined && !TOOL_STATES.has(update.status))) return false;
    const id = update.toolCallId;
    const previous = current.seen.get(id);
    if (update.sessionUpdate === 'tool_call_update') {
      // ACP updates are patches: name and status need not be repeated. A
      // supplied name still has to match the witnessed, scoped tool.
      if (!previous) return false;
      const args = acpArguments(update, previous.tool);
      if ((update.name !== undefined && update.name !== previous.wireName) || args === null ||
          (args !== undefined && previous.args !== undefined && !isDeepStrictEqual(args, previous.args))) {
        previous.finished = true;
        previous.grant = undefined;
        previous.inflight?.abort();
        return false;
      }
      if (previous.args === undefined && args !== undefined) previous.args = structuredClone(args);
      if (update.status === 'completed' || update.status === 'failed') {
        previous.finished = true;
        previous.grant = undefined;
        previous.inflight?.abort();
      }
      return true;
    }
    if (update.sessionUpdate !== 'tool_call' || previous || current.seen.size >= MAX_TOOL_CALLS ||
        (update.status !== undefined && update.status !== 'pending' && update.status !== 'in_progress')) return false;
    const tool = current.wireTools.get(update.name);
    if (!tool || !available(current, tool.name)) return false;
    const args = acpArguments(update, tool);
    if (args === null) return false;
    current.seen.set(id, { tool, wireName: update.name, args: args && structuredClone(args) });
    return true;
  }

  function permission(params) {
    const current = lease;
    if (!live(current) || !current.acpSessionId || params?.sessionId !== current.acpSessionId) return;
    const call = params.toolCall;
    if (!string(call?.toolCallId) ||
        (call.sessionUpdate !== undefined && call.sessionUpdate !== 'tool_call') ||
        (call.status !== undefined && call.status !== 'pending')) return;
    const pending = current.seen.get(call.toolCallId);
    if (!pending) return; // Permission alone is not a witnessed tool call.
    const args = acpArguments(call, pending.tool);
    if (pending.finished || pending.asked || pending.args === undefined ||
        (call.name !== undefined && call.name !== pending.wireName) || args === null ||
        (args !== undefined && !isDeepStrictEqual(args, pending.args)) ||
        !available(current, pending.tool.name)) return;
    pending.asked = true;
    if (!Array.isArray(params.options)) return;
    const candidates = params.options.filter(option => option?.kind === 'allow_once');
    if (candidates.length !== 1) return;
    const [{ optionId }] = candidates;
    if (string(optionId) && params.options.filter(option => option?.optionId === optionId).length === 1) {
      pending.grant = ++current.grantSequence;
      return { outcome: { outcome: 'selected', optionId } };
    }
  }

  async function call(current, grantSequence, requestId, params, requestSignal) {
    if (!record(params) || !string(params.name) ||
        (own(params, 'arguments') && !record(params.arguments))) return error(-32602, 'Invalid tool call');
    const tool = current?.wireTools.get(wirePrefix + params.name);
    if (!live(current) || !current.acpSessionId || !tool || !available(current, tool.name)) {
      return { result: failure('This tool is not available for the current host request.') };
    }
    const { agent, toolSet, toolStep } = current.context;
    const agents = ctx.get?.('agents');
    if (typeof agents?.withInitiator !== 'function' ||
        agents.get?.(current.request.sessionId) !== agent) return { result: failure() };
    // HTTP does not carry the ACP ID on the observed wire. Match exact tool +
    // arguments, refuse ambiguity, and consume before yielding to other calls.
    const args = params.arguments ?? {};
    const grants = [...current.seen.values()].filter(pending => pending.grant && pending.grant <= grantSequence &&
      pending.tool === tool && isDeepStrictEqual(pending.args, args));
    if (grants.length !== 1) return { result: failure('This tool call was not authorized by ACP.') };
    const [pending] = grants;
    pending.grant = undefined;
    pending.inflight = new AbortController();
    const signal = AbortSignal.any([current.signal, current.revocation.signal, requestSignal, pending.inflight.signal]);
    const active = registry => !signal.aborted && !pending.finished && live(current) &&
      available(current, tool.name, registry);
    const id = randomUUID();
    pending.requestKey = requestKey(requestId);
    for (const other of current.seen.values()) {
      if (other !== pending && other.requestKey === pending.requestKey && other.inflight) {
        other.cancelAmbiguous = true;
        pending.cancelAmbiguous = true;
      }
    }
    let release;
    try {
      const batch = await agents.withInitiator(agent, async () => {
        const tools = ctx.get?.('tools');
        if (typeof tools?.execute !== 'function' || !active(tools)) return;
        release = typeof current.holdPromptIdle === 'function'
          ? current.holdPromptIdle(current.acpSessionId, signal) : undefined;
        // Do not pass `log`: MCP calls execute while the assistant response is
        // still streaming, and ToolBatchInput.log is for committed model calls.
        executed = true;
        return await tools.execute({
          calls: [{ type: 'tool-call', id, name: tool.name, arguments: JSON.stringify(args) }],
          agent, signal, ...(toolSet === undefined ? {} : { toolSet }), ...(toolStep === undefined ? {} : { toolStep }),
        });
      });
      if (!active()) return { result: failure('The host request ended.') };
      const goalTag = tool.name !== 'update_goal' ? undefined :
        args.action === 'complete' ? 'goal_complete' :
        args.action === 'blocked' ? 'goal_blocked' : undefined;
      const result = await modelContent(batch?.results?.find(item => item.callId === id)?.result,
        ctx, signal, goalTag, tool.name, requestId);
      return { result: active() ? result : failure('The host request ended.') };
    } finally {
      if (typeof release === 'function') release();
      pending.inflight = undefined;
      delete pending.requestKey;
      delete pending.cancelAmbiguous;
    }
  }

  async function handle(req, res) {
    // Capture the lease at arrival, not after body parsing: a pending request
    // must never inherit authorization from a replacement lease.
    const current = lease;
    const grantSequence = current?.grantSequence;
    const preload = !!current && current.acpSessionId === undefined;
    const requestSignal = abortsFor(req, res);
    const reject = status => send(res, status, undefined, true);
    const supplied = req.headers[TOKEN];
    const unique = req.headersDistinct;
    if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== authority || unique.host?.length !== 1 ||
        (req.headers.origin !== undefined && (req.headers.origin !== origin || unique.origin?.length !== 1)) ||
        req.headers.forwarded !== undefined || Object.keys(req.headers).some(key => key.startsWith('x-forwarded-'))) return reject(403);
    if (req.url !== path) return reject(404);
    if (unique[TOKEN]?.length !== 1 || typeof supplied !== 'string' || !/^[0-9a-f]{64}$/.test(supplied) ||
        !timingSafeEqual(expected, Buffer.from(supplied))) return reject(403);
    if (req.method !== 'POST') return reject(405);
    if (unique['content-type']?.length !== 1 || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(req.headers['content-type']) ||
        req.headers['content-encoding'] !== undefined || req.headers['mcp-session-id'] !== undefined) return reject(415);
    const version = req.headers['mcp-protocol-version'];
    if (version !== undefined && (unique['mcp-protocol-version']?.length !== 1 || !VERSIONS.has(version))) return reject(400);
    if (req.headers['content-length'] !== undefined && Number(req.headers['content-length']) > BODY_LIMIT) return reject(413);
    const bytes = await readBody(req);
    if (!bytes) return reject(413);
    if (requestSignal.aborted) return;
    let message;
    try { message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { return send(res, 400, { jsonrpc: '2.0', id: null, ...error(-32700, 'Invalid JSON') }); }
    const id = record(message) && own(message, 'id') ? message.id : undefined;
    const validId = id === undefined || typeof id === 'string' || Number.isSafeInteger(id);
    if (!record(message) || message.jsonrpc !== '2.0' || !string(message.method) || !validId) {
      return send(res, 400, { jsonrpc: '2.0', id: validId ? id ?? null : null, ...error(-32600, 'Invalid request') });
    }
    if (id === undefined) {
      if (message.method === 'notifications/initialized' || message.method === 'notifications/roots/list_changed') return send(res, 202);
      if (message.method === 'notifications/cancelled' && record(message.params) &&
          (typeof message.params.requestId === 'string' || Number.isSafeInteger(message.params.requestId))) {
        cancelPreload(current, message.params.requestId, preload);
        if (!preload) cancelCall(current, message.params.requestId);
        return send(res, 202);
      }
      return reject(400);
    }
    const { method, params } = message;
    let reply;
    let listed = false;
    let listedKey;
    try {
      switch (method) {
        case 'initialize':
          reply = !record(params) || !string(params.protocolVersion) ? error(-32602, 'Invalid initialization') : {
            result: {
              protocolVersion: VERSIONS.has(params.protocolVersion) ? params.protocolVersion : '2025-03-26',
              capabilities: { tools: {} }, serverInfo: { name: serverName, version: '1.0.0' },
            },
          };
          break;
        case 'ping': reply = { result: {} }; break;
        case 'tools/list': {
          const tools = listedTools(current);
          listed = tools.length > 0;
          if (preload && live(current)) {
            listedKey = requestKey(id);
            if (current.cancelled.has(listedKey)) {
              listed = false;
              if (current.acpSessionId === undefined && current.confirmed.size === 0) current.listed = false;
            }
          }
          reply = { result: { tools } };
          break;
        }
        case 'tools/call': reply = await call(current, grantSequence, id, params, requestSignal); break;
        default: reply = error(-32601, 'Method not found');
      }
    } catch {
      reply = method === 'tools/call' ? { result: failure() } : error(-32603, 'Host bridge failed');
    }
    if (!requestSignal.aborted) {
      const delivered = send(res, 200, { jsonrpc: '2.0', id, ...reply });
      if (method === 'tools/call' && delivered && live(current) && reply.result && reply.result.isError !== true &&
          reply.result.content?.some(part => part?.type === 'image')) binarySent = true;
      if (listed && delivered && live(current) && !current.withdrawn) {
        current.listed = true;
        if (preload) remember(current.confirmed, listedKey);
        current.listedWait?.(true);
      }
    }
  }

  const http = createServer({ maxHeaderSize: 16 * 1024, headersTimeout: 5_000, requestTimeout: 10_000,
    connectionsCheckingInterval: 1_000, keepAliveTimeout: 2_000 }, (req, res) => {
    void handle(req, res).catch(() => send(res, 500, undefined, true));
  });
  http.on('checkContinue', (_req, res) => send(res, 417, undefined, true));
  http.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  http.maxConnections = 16;
  await new Promise((resolve, reject) => {
    http.once('error', reject);
    http.listen(0, '127.0.0.1', () => {
      http.off('error', reject);
      authority = `127.0.0.1:${http.address().port}`;
      origin = `http://${authority}`;
      resolve();
    });
  });
  http.unref();
  function close() {
    if (!closing) {
      closing = new Promise(resolve => http.close(resolve));
      unbind();
      hostAgent = undefined;
      for (const socket of sockets) socket.destroy();
      expected.fill(0);
    }
    return closing;
  }
  const server = Object.freeze({ type: 'http', name: serverName, url: origin + path,
    headers: Object.freeze([Object.freeze({ name: TOKEN, value: token })]) });
  return { server, bind, attach, unbind, close, observe, permission, waitListed,
    get settled() {
      const current = lease;
      return !!current?.acpSessionId && !closing && live(current) && !current.withdrawn &&
        [...current.seen.values()].every(pending => pending.finished && !pending.grant && !pending.inflight);
    },
    get withdrawn() { return !!(!closing && live(lease) && lease.withdrawn); },
    get listed() { return !!(!closing && live(lease) && !lease.withdrawn && lease.listed); },
    get imageSearch() {
      const current = lease;
      if (!current || closing || !live(current) || current.withdrawn) return false;
      const image = current.tools.get('web_search')?.inputSchema?.properties?.image;
      if (image?.type !== 'object' || image?.properties?.source?.type !== 'string') return false;
      return isDeclaredNow(ctx.get?.('tools'), current.context, 'web_search');
    },
    get executed() { return executed; },
    get binarySent() { return binarySent; },
  };
}
