import { createHash } from 'node:crypto';

const ATTACHMENT_LIMIT = 2_000_000;
const PROMPT_ATTACHMENT_LIMIT = 8_000_000;
const text = value => ({ type: 'text', text: value });

function attachmentNote(kind, ref, reason) {
  const label = typeof ref.name === 'string' ? ` ${JSON.stringify(ref.name)}` : '';
  const size = Number.isSafeInteger(ref.bytes) && ref.bytes >= 0 ? ` (${ref.bytes} bytes)` : '';
  return text(`[${kind}${label}${size}: ${reason}]`);
}

export function promptImageTarget(maxBytes = ATTACHMENT_LIMIT) {
  return { width: 2048, height: 2048, maxImageBytes: maxBytes, imageTargetBytes: maxBytes };
}

async function attachmentBlock(block, current, { attachments, capabilities, signal, budget }) {
  const { attachment: ref, type } = block;
  if (!ref || typeof ref.attachmentId !== 'string' || !ref.attachmentId) {
    throw new TypeError('Expected a durable DSH attachment reference.');
  }
  const note = reason => attachmentNote(type, ref, reason);
  if (block.offloaded === true) return note('offloaded by host; bytes not included');
  if (!current) return note('historical attachment; bytes not replayed');
  const maxBytes = Math.min(ATTACHMENT_LIMIT, budget.remaining);
  if (type === 'image') {
    if (capabilities?.image !== true) return note('ACP agent does not accept images');
    if (typeof attachments?.readImageRequest !== 'function') return note('host image reader unavailable');
    if (!maxBytes) return note('prompt attachment budget exhausted');
    const target = promptImageTarget(maxBytes);
    let image;
    try {
      image = await attachments.readImageRequest(ref, target, signal);
    } catch (error) {
      signal?.throwIfAborted();
      // The host rejects when even a 1×1 encoding exceeds this hard limit.
      if (error?.code === 'IMAGE_REQUEST_TOO_LARGE') return note('image exceeds the prompt attachment budget');
      throw error;
    }
    signal?.throwIfAborted();
    if (!(image?.data instanceof Uint8Array) || !image.data.byteLength
        || typeof image.mediaType !== 'string' || !/^image\/[a-z0-9.+-]+$/i.test(image.mediaType)) {
      throw new TypeError('Host returned invalid image data.');
    }
    if (image.data.byteLength > maxBytes) return note('image exceeds the prompt attachment budget');
    budget.remaining -= image.data.byteLength;
    return { type: 'image', mimeType: image.mediaType, data: Buffer.from(image.data).toString('base64') };
  }

  if (capabilities?.embeddedContext !== true) return note('ACP agent does not accept embedded resources');
  if (typeof attachments?.readFileStream !== 'function') return note('host file reader unavailable');
  if (!Number.isSafeInteger(ref.bytes) || ref.bytes < 0) throw new TypeError('Invalid DSH file size.');
  if (ref.bytes > maxBytes) return note('file exceeds the prompt attachment budget');
  const chunks = [];
  let size = 0;
  for await (const chunk of attachments.readFileStream(ref, signal)) {
    signal?.throwIfAborted();
    if (!(chunk instanceof Uint8Array) || (size += chunk.byteLength) > ref.bytes) {
      throw new TypeError('Host returned invalid file data.');
    }
    if (chunk.byteLength) chunks.push(Buffer.from(chunk));
  }
  signal?.throwIfAborted();
  if (size !== ref.bytes) throw new TypeError('Host returned incomplete file data.');
  budget.remaining -= size;
  return {
    type: 'resource',
    resource: {
      uri: `dsh-attachment:${encodeURIComponent(ref.attachmentId)}`,
      mimeType: 'application/octet-stream',
      blob: Buffer.concat(chunks, size).toString('base64'),
    },
  };
}

// Hidden thought does not separate assistant text; other blocks do. Keep the
// original array unless there is valid text to coalesce.
function normalizeAssistantContent(role, content) {
  if (role !== 'assistant' || content.length < 2) return content;
  let previousText = false;
  let merge = false;
  for (const block of content) {
    if (block?.type === 'text') {
      if (typeof block.text !== 'string') return content; // The callers reject it.
      if (previousText) merge = true;
      previousText = true;
    } else if (block?.type !== 'reasoning' && block?.type !== 'thinking') {
      previousText = false;
    }
  }
  if (!merge) return content;
  const normalized = [];
  const parts = [];
  for (const block of content) {
    if (block?.type === 'text') parts.push(block.text);
    else if (block?.type !== 'reasoning' && block?.type !== 'thinking') {
      if (parts.length) normalized.push(text(parts.join('')));
      parts.length = 0;
      normalized.push(block);
    }
  }
  if (parts.length) normalized.push(text(parts.join('')));
  return normalized;
}

const PROMPT_PLAIN_LIMIT = 160 * 1024;
const PROMPT_TOOL_LIMIT = 120 * 1024;
const PROMPT_ENVELOPE_BYTES = 512;
const TOOL_RESULT_FOLD_BYTES = 2048;
const TOOL_RESULT_HARD_BYTES = 32 * 1024;
const HISTORY_OMITTED = '[Earlier history omitted to fit the Antigravity CLI prompt budget.]';
const PROMPT_TOO_LARGE_MESSAGE = 'Antigravity CLI prompt exceeds the outbound byte limit; shorten the latest user message or remove context.';

function utf8Head(value, maxBytes) {
  if (maxBytes <= 0) return '';
  const buffer = Buffer.from(value, 'utf8');
  if (buffer.length <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString('utf8');
}

function utf8Tail(value, maxBytes) {
  if (maxBytes <= 0) return '';
  const buffer = Buffer.from(value, 'utf8');
  if (buffer.length <= maxBytes) return value;
  let start = buffer.length - maxBytes;
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start++;
  return buffer.subarray(start).toString('utf8');
}

// Fold in the middle, accounting for the marker inside the byte budget.
function foldText(value, maxBytes) {
  const total = Buffer.byteLength(value, 'utf8');
  if (total <= maxBytes) return value;
  const marker = `\n[... ${total} bytes omitted ...]\n`;
  const available = Math.max(0, maxBytes - Buffer.byteLength(marker, 'utf8'));
  const headBudget = Math.ceil(available / 2);
  return utf8Head(value, headBudget) + marker + utf8Tail(value, available - headBudget);
}

function promptTooLarge() {
  return Object.assign(new Error(PROMPT_TOO_LARGE_MESSAGE), { code: 'AGY_PROMPT_TOO_LARGE' });
}

// Budget the already-rendered ACP blocks, never the caller's DSH message input.
function budgetPrompt(prompt, groups) {
  if (!groups.length) return prompt;
  const hasTools = prompt.some(block => block?.type === 'text' && typeof block.text === 'string'
    && /\[Historical tool (?:call|result) /.test(block.text));
  const limit = hasTools ? PROMPT_TOOL_LIMIT : PROMPT_PLAIN_LIMIT;
  const fits = blocks => Buffer.byteLength(JSON.stringify(blocks), 'utf8') + PROMPT_ENVELOPE_BYTES <= limit;
  const items = groups.map(group => ({ ...group, blocks: group.blocks.slice(), dropped: false }));
  const render = () => {
    const rendered = [];
    let omittedRun = false;
    for (const group of items) {
      if (group.dropped) {
        if (!omittedRun) rendered.push({ type: 'text', text: HISTORY_OMITTED });
        omittedRun = true;
        continue;
      }
      omittedRun = false;
      rendered.push(...group.blocks);
    }
    return rendered;
  };
  let rendered = render();
  if (fits(rendered)) return rendered;
  for (const group of items) {
    if (group.role !== 'tool' || group.protected) continue;
    if (!group.blocks.every(block => block?.type === 'text' && typeof block.text === 'string')) continue;
    const joined = group.blocks.map(block => block.text).join('');
    const bytes = Buffer.byteLength(joined, 'utf8');
    if (bytes <= TOOL_RESULT_FOLD_BYTES) continue;
    let folded = foldText(joined, TOOL_RESULT_FOLD_BYTES);
    if (Buffer.byteLength(folded, 'utf8') > TOOL_RESULT_HARD_BYTES) folded = foldText(folded, TOOL_RESULT_HARD_BYTES);
    group.blocks = [{ type: 'text', text: folded }];
    rendered = render();
    if (fits(rendered)) return rendered;
  }
  for (const group of items) {
    if (group.protected) continue;
    group.dropped = true;
    rendered = render();
    if (!fits(rendered)) continue;
    // Never return a placeholder that silently dropped the whole request.
    if (rendered.some(block => !(block?.type === 'text' && block.text === HISTORY_OMITTED))) return rendered;
  }
  throw promptTooLarge();
}

const validToolName = name => typeof name === 'string' && name.trim().length > 0;
const markedSource = value => typeof value === 'string' && value.trim() !== '';

// One pure-text check, only after kind/form name host context; snapshots take the form branch.
const hostContextForms = new Map([
  ['model-selection', 'notice'], ['cua-activity', 'notice'], ['plan-mode', 'notice'], ['action-cards', 'notice'],
  ['agent-instructions', 'instructions'], ['skill-invocation', 'instructions'],
  ['skill-catalog', 'catalog'], ['session-reference', 'recall'], ['plugin-reference', 'recall'],
]);
function isHostContext(message) {
  if (message?.role !== 'user') return false;
  const kind = message.source?.kind;
  const form = message.source?.form;
  if (!markedSource(kind) || !markedSource(form)) return false;
  if (!((form === 'snapshot' && kind !== 'user') || hostContextForms.get(kind) === form)) return false;
  const content = message.content;
  if (!Array.isArray(content) || content.length === 0) return false;
  for (const block of content) {
    if (block?.type !== 'text' || typeof block.text !== 'string' || block.text.length === 0) return false;
  }
  return true;
}

// Only a complete, non-blank pure-text runtime snapshot can supersede an earlier one.
const isRuntimeContextSnapshot = message => message?.source?.kind === 'runtime-context'
  && message.source.form === 'snapshot' && isHostContext(message)
  && message.content.every(block => block.text.trim() !== '');

// Host context may follow the current user, then one pure developer tool update.
// Stop there. Do not walk past any other role.
function requestUserIndex(messages, end = messages.length) {
  let index = end - 1;
  if (index < 0) return -1;
  const last = messages[index];
  if (last?.role === 'developer') {
    if (!Array.isArray(last.content) || last.content.length === 0) return -1;
    for (const block of last.content) {
      if ((block?.type !== 'tool-addition' && block?.type !== 'tool-removal') || !validToolName(block.toolName)) return -1;
    }
    index--;
  } else if (last?.role !== 'user') return -1;
  while (index >= 0 && isHostContext(messages[index])) index--;
  return index >= 0 && messages[index]?.role === 'user' ? index : -1;
}

// Keep the same run boundaries for replay and history verification.
function toolUpdateNames(role, blocks, start) {
  if (role !== 'developer') return;
  const names = [];
  const type = blocks[start].type;
  for (let i = start; i < blocks.length && blocks[i]?.type === type; i++) {
    const name = blocks[i].toolName;
    if (!validToolName(name)) return;
    names.push(name);
  }
  return names;
}

/** ACP prompt blocks; role labels describe replay context, not ACP role privileges. */
export async function buildPrompt(messages, {
  attachments, capabilities, signal, omitSupersededRuntimeContext = false, outboundBudget = false,
} = {}) {
  if (!Array.isArray(messages)) throw new TypeError('Expected DSH messages.');
  const current = requestUserIndex(messages);
  const protectedUser = current >= 0 ? current
    : messages.findLastIndex(message => message?.role === 'user' && !isHostContext(message));
  const plain = messages.length === 1 && current === 0;
  // Prompt-only rendering choice: the caller's full history still supplies the reuse fingerprint.
  const latestRuntimeContext = omitSupersededRuntimeContext === true ? messages.findLastIndex(isRuntimeContextSnapshot) : -1;
  const options = { attachments, capabilities, signal, budget: { remaining: PROMPT_ATTACHMENT_LIMIT } };
  const prompt = [];
  const groups = [];
  let leading = true;
  signal?.throwIfAborted();
  for (const [index, message] of messages.entries()) {
    signal?.throwIfAborted();
    if (index < latestRuntimeContext && isRuntimeContextSnapshot(message)) {
      leading = false; // The skipped user snapshot still ended leading context in the full transcript.
      continue;
    }
    const { role, content, toolCallId, isError } = message ?? {};
    if (!['system', 'developer', 'user', 'assistant', 'tool'].includes(role) || !Array.isArray(content)) {
      throw new TypeError('Unsupported DSH message format.');
    }
    const parts = [];
    let label = '';
    switch (role) {
      case 'system': case 'developer':
        if (content.length) label = leading ? `[${role} context]\n` : `[Historical ${role} message — context only]\n`;
        break;
      case 'user':
        if (isHostContext(message)) label = '[Host context]\n';
        else if (!plain) label = index === current ? '[Current user]\n' : '[Past user]\n';
        break;
      case 'assistant':
        // Add the replay header later, so reasoning-only messages leave no replay trace.
        break;
      case 'tool':
        if (typeof toolCallId !== 'string' || !toolCallId) throw new TypeError('Invalid DSH tool result.');
        label = `[Historical tool result ${JSON.stringify(toolCallId)}${isError === true ? ' — error' : ''}; context only]\n`;
        break;
    }
    if (role !== 'system' && role !== 'developer') leading = false;
    const blocks = normalizeAssistantContent(role, content);
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      switch (block?.type) {
        case 'text':
          if (typeof block.text !== 'string') throw new TypeError('Invalid DSH text block.');
          parts.push(text(block.text));
          break;
        case 'reasoning': case 'thinking':
          break;
        case 'image': case 'file':
          parts.push(await attachmentBlock(block, index === current, options));
          break;
        case 'tool-call':
          if (role !== 'assistant' || ![block.id, block.name, block.arguments].every(v => typeof v === 'string')) {
            throw new TypeError('Invalid DSH tool call.');
          }
          parts.push(text(`[Historical tool call ${JSON.stringify(block.name)} (id ${JSON.stringify(block.id)}); context only]\n${block.arguments}`));
          break;
        case 'tool-addition': case 'tool-removal': {
          const names = toolUpdateNames(role, blocks, i);
          if (!names) throw new TypeError('Invalid DSH tool update.');
          const encoded = JSON.stringify(names.length === 1 ? names[0] : names);
          parts.push(text(`[Historical ${block.type} ${encoded}; no ACP tool configuration change]`));
          i += names.length - 1;
          break;
        }
        default:
          throw new TypeError('Unsupported DSH content block.');
      }
    }
    const start = prompt.length;
    if (parts.length || label) {
      const prefix = (prompt.length ? '\n\n' : '') + (role === 'assistant' ? '[Past assistant]\n' : label);
      if (prefix) {
        if (parts[0]?.type === 'text') parts[0] = text(prefix + parts[0].text);
        else prompt.push(text(prefix));
      }
      prompt.push(...parts);
    }
    if (outboundBudget && prompt.length > start) {
      groups.push({
        role, blocks: prompt.slice(start),
        protected: role === 'system' || role === 'developer' || (role === 'user' && index === protectedUser && !isHostContext(message)),
      });
    }
  }
  return outboundBudget ? budgetPrompt(prompt, groups) : prompt;
}

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const preparedMarker = Symbol('validated history input');

function updateInputHash(hash, message, leading) {
  const { role, content, toolCallId, isError } = message ?? {};
  if (!['system', 'developer', 'user', 'assistant', 'tool'].includes(role) || !Array.isArray(content)) return false;
  if (role === 'tool' && (typeof toolCallId !== 'string' || !toolCallId)) return false;
  const visible = [];
  const blocks = normalizeAssistantContent(role, content);
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    switch (block?.type) {
      case 'text':
        if (typeof block.text !== 'string') return false;
        visible.push(['text', block.text]);
        break;
      case 'reasoning': case 'thinking':
        break;
      case 'image': case 'file': {
        const ref = block.attachment;
        if (!ref || typeof ref.attachmentId !== 'string' || !ref.attachmentId) return false;
        visible.push([block.type, block.offloaded === true, ref]);
        break;
      }
      case 'tool-call':
        if (role !== 'assistant' || ![block.id, block.name, block.arguments].every(v => typeof v === 'string')) return false;
        visible.push(['tool-call', block.id, block.name, block.arguments]);
        break;
      case 'tool-addition': case 'tool-removal': {
        const names = toolUpdateNames(role, blocks, i);
        if (!names) return false;
        visible.push([block.type, names]);
        i += names.length - 1;
        break;
      }
      default:
        return false;
    }
  }
  // Once leading context has ended, an assistant without visible blocks leaves no replay trace or header.
  if (role === 'assistant' && !leading && !visible.length) return true;
  // A request-only user input may acquire an ID on persistence. Compare all
  // model-facing content, not IDs, provider metadata, hidden reasoning or object identity.
  const entry = role === 'tool' ? [role, toolCallId, isError === true, visible]
    : role === 'system' || role === 'developer' ? [role, content.length > 0, visible]
    : isHostContext(message) ? [role, message.source.kind, message.source.form, visible]
    : [role, visible];
  hash.update(JSON.stringify(entry)).update('\n');
  return true;
}

function inputHash(messages, end, start = 0, hash = createHash('sha256'), leading = true) {
  for (let i = start; i < end; i++) {
    const message = messages[i];
    if (!updateInputHash(hash, message, leading)) return;
    if (message.role !== 'system' && message.role !== 'developer') leading = false;
  }
  return hash;
}

/** Save only counts and digests, using the full input and exact visible output. */
export function snapshot(messages, assistantText) {
  if (!Array.isArray(messages) || requestUserIndex(messages) < 0
      || typeof assistantText !== 'string' || !assistantText.length) return;
  const input = inputHash(messages, messages.length)?.digest('hex');
  if (input) return Object.freeze({ count: messages.length, input, output: digest(assistantText) });
}

/** Complete the next snapshot from a validated input digest, without rescanning it. */
export function snapshotPrepared(prepared, assistantText) {
  if (prepared?.[preparedMarker] !== true || typeof assistantText !== 'string' || !assistantText.length) return;
  return Object.freeze({ count: prepared.count, input: prepared.input, output: digest(assistantText) });
}

function isHiddenAssistant(message) {
  if (message?.role !== 'assistant' || !Array.isArray(message.content)) return false;
  for (const block of message.content) {
    if (block?.type !== 'reasoning' && block?.type !== 'thinking') return false;
  }
  return true;
}

/** Validate an existing session and hash the new full input in one pass. */
export function prepareHistory(messages, previous) {
  const count = previous?.count;
  if (!Array.isArray(messages) || !Number.isSafeInteger(count) || count < 1 || messages.length < 3
      || typeof previous.input !== 'string' || typeof previous.output !== 'string') return;
  let firstNewUser = messages.length;
  while (firstNewUser > 0 && messages[firstNewUser - 1]?.role === 'user') firstNewUser--;
  if (firstNewUser === messages.length) return;
  // A tail of only host context is not a new user turn. A trailing
  // developer update still is not one either: the walk above never consumes it.
  if (requestUserIndex(messages) < firstNewUser) return;
  let assistantIndex = firstNewUser - 1;
  while (assistantIndex > 0 && isHiddenAssistant(messages[assistantIndex])) assistantIndex--;
  let prevEnd = assistantIndex;
  while (prevEnd > 0 && isHiddenAssistant(messages[prevEnd - 1])) prevEnd--;
  if (prevEnd < 1 || requestUserIndex(messages, prevEnd) < 0) return;
  const assistant = messages[assistantIndex];
  if (assistant?.role !== 'assistant' || !Array.isArray(assistant.content)) return;
  const parts = [];
  for (const block of assistant.content) {
    if (block?.type === 'reasoning' || block?.type === 'thinking') continue;
    if (block?.type !== 'text' || typeof block.text !== 'string') return;
    parts.push(block.text);
  }
  if (digest(parts.join('')) !== previous.output) return;
  const hash = inputHash(messages, prevEnd);
  if (!hash || hash.copy().digest('hex') !== previous.input) return;
  // prevEnd follows a verified user message, so leading context has already ended.
  if (!inputHash(messages, messages.length, prevEnd, hash, false)) return;
  return Object.freeze({ length: firstNewUser, count: messages.length, input: hash.digest('hex'), [preparedMarker]: true });
}

/** Skip the verified input and the assistant response already in the ACP session. */
export function prefixLength(messages, previous) {
  return prepareHistory(messages, previous)?.length ?? 0;
}
