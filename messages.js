import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const ATTACHMENT_LIMIT = 2_000_000;
const PROMPT_ATTACHMENT_LIMIT = 8_000_000;
const MAX_IMAGE_VARIANTS_PER_ID = 2;
const MAX_FILE_VARIANTS_PER_ID = 2;
const text = value => ({ type: 'text', text: value });
const IMAGE_SEARCH_ID = /^sha256:[0-9a-f]{64}$/;

function setImageSearchHint(hints, block, ref) {
  const id = ref?.attachmentId;
  if (hints && typeof id === 'string' && IMAGE_SEARCH_ID.test(id)) hints.set(block, `[Image ${id}]`);
}

function attachmentNote(kind, ref, reason) {
  const label = typeof ref.name === 'string' ? ` ${JSON.stringify(ref.name)}` : '';
  const size = Number.isSafeInteger(ref.bytes) && ref.bytes >= 0 ? ` (${ref.bytes} bytes)` : '';
  return text(`[${kind}${label}${size}: ${reason}]`);
}

export function promptImageTarget(maxBytes = ATTACHMENT_LIMIT) {
  return { width: 2048, height: 2048, maxImageBytes: maxBytes, imageTargetBytes: maxBytes };
}

const positiveSafeInteger = value => Number.isSafeInteger(value) && value > 0;

// DSH adds this only in its own model serializers; ACP sends image blocks
// directly. Map a known logical space to actual preview pixels, never infer.
function imageResizeNotice(ref, image) {
  const space = ref?.coordinateSpace;
  if (!positiveSafeInteger(space?.width) || !positiveSafeInteger(space?.height) ||
      !positiveSafeInteger(image?.width) || !positiveSafeInteger(image?.height) ||
      (space.width === image.width && space.height === image.height)) return undefined;
  return `<image_resize_notice>Coordinate space ${space.width}x${space.height}. `
    + `Convert preview pixels once using x = imageX * ${space.width} / ${image.width}, `
    + `y = imageY * ${space.height} / ${image.height}.</image_resize_notice>`;
}

export function setImageResizeNotice(notices, block, ref, image) {
  const notice = imageResizeNotice(ref, image);
  if (notice !== undefined) notices?.set(block, notice);
}

async function attachmentBlock(block, current, {
  attachments, capabilities, signal, budget, notices, images, files, offloadedText, optionalOffloaded, imageHints,
}, role, hintable = false) {
  const { attachment: ref, type } = block;
  if (!ref || typeof ref.attachmentId !== 'string' || !ref.attachmentId) {
    throw new TypeError('Expected a durable DSH attachment reference.');
  }
  const note = reason => attachmentNote(type, ref, reason);
  if (block.offloaded === true) {
    if (current && role === 'user' && type === 'image' && typeof offloadedText === 'function') {
      try {
        const recovered = offloadedText(block, role);
        if (typeof recovered === 'string' && recovered.length > 0) {
          const fallback = note('offloaded by host; bytes not included');
          optionalOffloaded?.set(fallback, { projected: text(recovered), hint: recovered });
          return fallback;
        }
      } catch { /* Preserve the legacy placeholder when the optional bridge fails. */ }
    }
    return note('offloaded by host; bytes not included');
  }
  if (!current) return note('historical attachment; bytes not replayed');
  const maxBytes = Math.min(ATTACHMENT_LIMIT, budget.remaining);
  if (type === 'image') {
    if (capabilities?.image !== true) return note('ACP agent does not accept images');
    if (typeof attachments?.readImageRequest !== 'function') return note('host image reader unavailable');
    if (!maxBytes) return note('prompt attachment budget exhausted');
    const target = promptImageTarget(maxBytes);
    const cached = images.get(ref.attachmentId)?.find(entry =>
      entry.maxBytes === maxBytes && isDeepStrictEqual(entry.ref, ref));
    if (cached) {
      signal?.throwIfAborted();
      budget.remaining -= cached.bytes;
      const projected = { type: 'image', mimeType: cached.mimeType, data: cached.data };
      if (cached.notice !== undefined) notices?.set(projected, cached.notice);
      if (hintable) setImageSearchHint(imageHints, projected, cached.ref);
      return projected;
    }
    const cachedRef = structuredClone(ref);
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
    const data = Buffer.from(image.data).toString('base64');
    const projected = { type: 'image', mimeType: image.mediaType, data };
    setImageResizeNotice(notices, projected, cachedRef, image);
    if (isDeepStrictEqual(cachedRef, ref)) {
      if (hintable) setImageSearchHint(imageHints, projected, cachedRef);
      const variants = images.get(ref.attachmentId) ?? [];
      if (variants.length >= MAX_IMAGE_VARIANTS_PER_ID) variants.shift();
      variants.push({ ref: cachedRef, maxBytes, bytes: image.data.byteLength,
        mimeType: image.mediaType, data, notice: notices?.get(projected) });
      images.set(ref.attachmentId, variants);
    }
    return projected;
  }

  if (capabilities?.embeddedContext !== true) return note('ACP agent does not accept embedded resources');
  if (typeof attachments?.readFileStream !== 'function') return note('host file reader unavailable');
  const expectedBytes = ref.bytes;
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0) throw new TypeError('Invalid DSH file size.');
  if (expectedBytes > maxBytes) return note('file exceeds the prompt attachment budget');
  const cached = files.get(ref.attachmentId)?.find(entry => isDeepStrictEqual(entry.ref, ref));
  if (cached) {
    signal?.throwIfAborted();
    budget.remaining -= cached.ref.bytes;
    return {
      type: 'resource',
      resource: { ...cached.resource },
    };
  }
  let cachedRef;
  try {
    cachedRef = structuredClone(ref);
  } catch {
    // Uncloneable refs remain readable, but are not cached.
  }
  const data = Buffer.alloc(expectedBytes);
  let size = 0;
  for await (const chunk of attachments.readFileStream(ref, signal)) {
    signal?.throwIfAborted();
    if (!(chunk instanceof Uint8Array) || chunk.byteLength > expectedBytes - size || size + chunk.byteLength > ref.bytes) {
      throw new TypeError('Host returned invalid file data.');
    }
    data.set(chunk, size);
    size += chunk.byteLength;
  }
  signal?.throwIfAborted();
  if (size !== expectedBytes || size !== ref.bytes) throw new TypeError('Host returned incomplete file data.');
  const resource = {
    uri: `dsh-attachment:${encodeURIComponent(ref.attachmentId)}`,
    mimeType: 'application/octet-stream',
    blob: data.toString('base64'),
  };
  budget.remaining -= size;
  // A mutable or non-cloneable ref is still readable, but never gets cached.
  if (cachedRef && isDeepStrictEqual(cachedRef, ref)) {
    const variants = files.get(ref.attachmentId) ?? [];
    if (variants.length >= MAX_FILE_VARIANTS_PER_ID) variants.shift();
    variants.push({ ref: cachedRef, resource });
    files.set(ref.attachmentId, variants);
  }
  return {
    type: 'resource',
    resource,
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

// Compatibility margin, not an official token limit.
export const PROMPT_PLAIN_LIMIT = 140_000;
const PROMPT_TOOL_LIMIT = 120 * 1024;
const PROMPT_ENVELOPE_BYTES = 512;
const PROMPT_TOO_LARGE_MESSAGE = 'Antigravity CLI prompt exceeds the outbound byte limit; shorten the latest user message or remove context.';

function promptTooLarge() {
  return Object.assign(new Error(PROMPT_TOO_LARGE_MESSAGE), { code: 'AGY_PROMPT_TOO_LARGE' });
}

// Charge the real session/prompt JSON-RPC envelope when it exceeds the normal
// 512-byte reserve; attachment payloads stay out of this text budget.
function promptEnvelopeBytes(prompt, { sessionId, prefix } = {}) {
  const frame = Buffer.byteLength(JSON.stringify({
    jsonrpc: '2.0', id: Number.MAX_SAFE_INTEGER, method: 'session/prompt',
    params: { sessionId: sessionId ?? '', prompt: [] },
  }), 'utf8') + 1 - 2; // + newline, - [] already counted by the prompt JSON
  const prefixBytes = prefix != null && prompt.length
    ? Buffer.byteLength(JSON.stringify(prefix), 'utf8') + 1 : 0;
  return Math.max(PROMPT_ENVELOPE_BYTES, frame + prefixBytes);
}

// Add only optional notices that still fit in the remaining measured budget.
// Also carries the lowest-priority image search identifiers.
// Each inserted text block adds one separator plus its own JSON encoding.
export function withImageResizeNotices(prompt, notices, remaining = Infinity) {
  if (!notices?.size) return prompt;
  const projected = [];
  for (const block of prompt) {
    const notice = block?.type === 'image' ? notices.get(block) : undefined;
    if (notice !== undefined) {
      const item = text(notice);
      const cost = 1 + Buffer.byteLength(JSON.stringify(item), 'utf8');
      if (cost <= remaining) {
        remaining -= cost;
        projected.push(item);
      }
    }
    projected.push(block);
  }
  return projected;
}

// Budget the already-rendered ACP blocks, never the caller's DSH message input.
function measurePrompt(prompt, envelope) {
  const measured = JSON.stringify(prompt.map(block => block.type === 'image' ? { ...block, data: '' }
    : block.type === 'resource' ? { ...block, resource: { ...block.resource, blob: '' } } : block));
  return Buffer.byteLength(measured, 'utf8') + promptEnvelopeBytes(prompt, envelope);
}

function budgetPrompt(prompt, hasToolHistory, notices, optionalOffloaded, envelope, onOffloaded, imageHints) {
  const limit = hasToolHistory ? PROMPT_TOOL_LIMIT : PROMPT_PLAIN_LIMIT;
  const bytes = measurePrompt(prompt, envelope);
  if (bytes > limit) throw promptTooLarge();
  // Reserve exactly the notices the legacy prompt would have included.
  const reserved = withImageResizeNotices(prompt, notices, limit - bytes);
  if (!optionalOffloaded?.size && !imageHints?.size) return reserved;
  let remaining = limit - bytes;
  if (reserved !== prompt) {
    let index = 0;
    for (const block of reserved) {
      if (block === prompt[index]) index++;
      else remaining -= 1 + Buffer.byteLength(JSON.stringify(block), 'utf8');
    }
  }
  const resolved = optionalOffloaded?.size ? reserved.map(block => {
    const info = optionalOffloaded.get(block);
    if (!info) return block;
    const { projected: replacement, hint } = info;
    const cost = Buffer.byteLength(JSON.stringify(replacement), 'utf8')
      - Buffer.byteLength(JSON.stringify(block), 'utf8');
    if (cost > remaining) return block;
    remaining -= cost;
    onOffloaded?.(hint);
    return replacement;
  }) : reserved;
  return withImageResizeNotices(resolved, imageHints, remaining);
}

const validToolName = name => typeof name === 'string' && name.trim().length > 0;
const markedSource = value => typeof value === 'string' && value.trim() !== '';

// Only these exact host-context pairs can stand alone as a host-dispatched request.
const dispatchedHostForms = new Map([
  ['tool-jobs', 'notice'], ['subagent-settled', 'notice'], ['cua-inputs-released', 'notice'],
  ['agent-message', 'relay'], ['user-question-reply', undefined],
  ['cordis-host-runner', undefined],
  ['hooks-claude-code', undefined], ['hooks-codex', undefined],
]);
// Exact host-context pairs; these active producers omit the optional form.
const hostContextForms = new Map([
  ...dispatchedHostForms,
  ['model-selection', 'notice'], ['cua-activity', 'notice'], ['plan-mode', 'notice'], ['action-cards', 'notice'],
  ['repeat-tool-reminder', 'notice'], ['timeline-priority', 'notice'], ['cua-held-inputs', 'notice'],
  ['tool-goal', 'notice'],
  ['working-directory', undefined], ['user-approval', undefined], ['ptc-mode', undefined],
  ['agent-instructions', 'instructions'], ['skill-invocation', 'instructions'],
  ['skill-catalog', 'catalog'], ['session-reference', 'recall'], ['plugin-reference', 'recall'],
]);
function isHostContext(message) {
  if (message?.role !== 'user') return false;
  const kind = message.source?.kind;
  const form = message.source?.form;
  if (!markedSource(kind)) return false;
  if (!((form === 'snapshot' && kind !== 'user')
      || (hostContextForms.has(kind) && hostContextForms.get(kind) === form))) return false;
  const content = message.content;
  if (!Array.isArray(content) || content.length === 0) return false;
  for (const block of content) {
    if (block?.type !== 'text' || typeof block.text !== 'string' || block.text.length === 0) return false;
  }
  return true;
}

const isRealUser = message => message?.role === 'user' && Array.isArray(message.content)
  && message.source?.kind === 'user' && message.source.form === undefined;

const isEmptyRetry = message => message?.role === 'user' && Array.isArray(message.content)
  && message.content.length === 0 && message.source?.kind === 'retry' && message.source.form === undefined;

// Only a complete, non-blank pure-text runtime snapshot can supersede an earlier one.
const isRuntimeContextSnapshot = message => message?.source?.kind === 'runtime-context'
  && message.source.form === 'snapshot' && isHostContext(message)
  && message.content.every(block => block.text.trim() !== '');

// A complete replacement catalog can only supersede earlier ones whose whole lines remain, in order.
const isCatalogUpdate = message => message?.role === 'user' && Array.isArray(message.content)
  && message.source?.kind === 'skill-catalog' && message.source.form === 'catalog'
  && message.source.complete === true
  && message.content.length === 1 && message.content[0]?.type === 'text'
  && typeof message.content[0].text === 'string' && message.content[0].text.trim() !== '';

function catalogSupersedes(laterLines, earlierText) {
  const lines = earlierText.split('\n');
  let at = 0;
  for (const line of laterLines) if (line === lines[at]) at++;
  return at === lines.length;
}

// Return only a strictly valid trailing tool update, optionally before snapshots.
export function trailingToolUpdateIndex(messages, end = messages.length) {
  let index = end - 1;
  while (index >= 0 && isRuntimeContextSnapshot(messages[index])) {
    index--;
  }
  if (messages[index]?.role !== 'developer') return -1;
  const content = messages[index].content;
  if (!Array.isArray(content) || content.length === 0) return -1;
  for (const block of content) {
    if ((block?.type !== 'tool-addition' && block?.type !== 'tool-removal') || !validToolName(block.toolName)) return -1;
  }
  return index;
}

// Host context may follow the current user, then one pure developer tool update.
// A standalone host-dispatched notice can be the request, but never resumes an
// earlier user's attachments.
function requestUserIndex(messages, end = messages.length) {
  const trailingUpdate = trailingToolUpdateIndex(messages, end);
  let index = (trailingUpdate >= 0 ? trailingUpdate : end) - 1;
  let dispatchedNotice;
  while (index >= 0) {
    const message = messages[index];
    if (isEmptyRetry(message)) { index--; continue; }
    if (!isHostContext(message)) break;
    const { kind, form } = message.source;
    if (dispatchedNotice === undefined && dispatchedHostForms.has(kind)
        && dispatchedHostForms.get(kind) === form) dispatchedNotice = index;
    index--;
  }
  if (index >= 0 && messages[index]?.role === 'user') return index;
  if (dispatchedNotice !== undefined) return dispatchedNotice;
  return -1;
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
  attachments, capabilities, signal, offloadedText, onOffloaded, omitSupersededRuntimeContext = false,
  outboundBudget = false, unsentFrom, envelope, onRuntimeContext, imageSearch = false,
} = {}) {
  if (!Array.isArray(messages)) throw new TypeError('Expected DSH messages.');
  const current = requestUserIndex(messages);
  const plain = messages.length === 1 && current === 0;
  // Prompt-only rendering choice: the caller's full history still supplies the reuse fingerprint.
  const latestRuntimeContext = omitSupersededRuntimeContext === true ? messages.findLastIndex(isRuntimeContextSnapshot) : -1;
  let latestCatalog, catalogLines;
  const trailingUpdate = trailingToolUpdateIndex(messages);
  const imageHints = typeof imageSearch === 'function' ? new Map() : undefined;
  const options = { attachments, capabilities, signal, offloadedText, budget: { remaining: PROMPT_ATTACHMENT_LIMIT },
    notices: new Map(), images: new Map(), files: new Map(), optionalOffloaded: new Map(), imageHints };
  // Only a validated, still-unsent tail can hold several current real user requests.
  // A positive boundary keeps prior answered history historical during a fallback replay.
  // A trailing developer tool update was already strictly validated by requestUserIndex;
  // it is allowed at its validated tail position before optional snapshots; holes in
  // the tail are not skipped.
  let tailValid = Number.isSafeInteger(unsentFrom) && unsentFrom >= 0 && current > unsentFrom;
  for (let index = unsentFrom; tailValid && index < messages.length; index++) {
    const message = messages[index];
    tailValid = isRealUser(message) || isHostContext(message) || isEmptyRetry(message)
      || (index === trailingUpdate && message?.role === 'developer');
  }
  const batch = tailValid;
  // Budget the newest request first; earlier new requests may only use what remains.
  const prepared = new Map();
  if (batch && Array.isArray(messages[current].content)) {
    const currentHints = imageHints !== undefined && isRealUser(messages[current]);
    for (const [index, block] of messages[current].content.entries()) {
      if (block?.type !== 'image' && block?.type !== 'file') continue;
      signal?.throwIfAborted();
      prepared.set(index, await attachmentBlock(block, true, options, 'user', currentHints));
    }
  }
  const prompt = [];
  let leading = true;
  let hasToolHistory = false;
  signal?.throwIfAborted();
  for (const [index, message] of messages.entries()) {
    signal?.throwIfAborted();
    if (index < latestRuntimeContext && isRuntimeContextSnapshot(message)) {
      leading = false; // The skipped user snapshot still ended leading context in the full transcript.
      continue;
    }
    if (omitSupersededRuntimeContext === true && isCatalogUpdate(message)) {
      if (latestCatalog === undefined) {
        latestCatalog = messages.findLastIndex(candidate => candidate?.role === 'user'
          && candidate.source?.kind === 'skill-catalog');
        const last = messages[latestCatalog];
        if (isCatalogUpdate(last)) catalogLines = last.content[0].text.split('\n');
      }
      if (catalogLines && index < latestCatalog
          && catalogSupersedes(catalogLines, message.content[0].text)) {
        leading = false; // The skipped replacement still ended leading context in the full transcript.
        continue;
      }
    }
    const { role, content, toolCallId, isError } = message ?? {};
    if (!['system', 'developer', 'user', 'assistant', 'tool'].includes(role) || !Array.isArray(content)) {
      throw new TypeError('Unsupported DSH message format.');
    }
    const parts = [];
    const active = index === current || (batch && index >= unsentFrom && isRealUser(message));
    const hintable = imageHints !== undefined && role === 'user' && active && isRealUser(message);
    let label = '';
    switch (role) {
      case 'system': case 'developer':
        if (content.length) label = leading ? `[${role} context]\n` : `[Historical ${role} message — context only]\n`;
        break;
      case 'user':
        if (isEmptyRetry(message)) break;
        if (isHostContext(message)) label = '[Host context]\n';
        else if (!plain) label = active ? '[Current user]\n' : '[Past user]\n';
        break;
      case 'assistant':
        // Add the replay header later, so reasoning-only messages leave no replay trace.
        break;
      case 'tool':
        if (typeof toolCallId !== 'string' || !toolCallId) throw new TypeError('Invalid DSH tool result.');
        hasToolHistory = true;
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
          parts.push(index === current && prepared.has(i)
            ? prepared.get(i) : await attachmentBlock(block, active, options, role, hintable));
          break;
        case 'tool-call':
          if (role !== 'assistant' || ![block.id, block.name, block.arguments].every(v => typeof v === 'string')) {
            throw new TypeError('Invalid DSH tool call.');
          }
          hasToolHistory = true;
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
    if (parts.length || label) {
      const prefix = (prompt.length ? '\n\n' : '') + (role === 'assistant' ? '[Past assistant]\n' : label);
      if (prefix) {
        if (parts[0]?.type === 'text') {
          const first = parts[0];
          parts[0] = text(prefix + first.text);
          const info = options.optionalOffloaded.get(first);
          if (info) options.optionalOffloaded.set(parts[0], { ...info, projected: text(prefix + info.projected.text) });
          options.optionalOffloaded.delete(first);
        }
        else prompt.push(text(prefix));
      }
      if (index === latestRuntimeContext) onRuntimeContext?.(parts);
      prompt.push(...parts);
    }
  }
  let hints;
  if (imageHints?.size) {
    try {
      if (imageSearch() === true) hints = imageHints;
    } catch { /* An optional hint never fails the prompt. */ }
  }
  if (outboundBudget) {
    return budgetPrompt(prompt, hasToolHistory, options.notices, options.optionalOffloaded, envelope, onOffloaded, hints);
  }
  const resolved = withImageResizeNotices(prompt.map(block => {
    const info = options.optionalOffloaded.get(block);
    if (info) onOffloaded?.(info.hint);
    return info?.projected ?? block;
  }), options.notices);
  return withImageResizeNotices(resolved, hints);
}

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const preparedMarker = Symbol('validated history input');

// Attachment refs are data, not ordered records. Sorting their object fields
// preserves every value and array order without changing any other history.
function orderedAttachmentRef(value) {
  if (Array.isArray(value)) return value.map(orderedAttachmentRef);
  if (value === null || typeof value !== 'object'
      || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, orderedAttachmentRef(value[key])]));
}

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
        visible.push([block.type, block.offloaded === true, orderedAttachmentRef(ref)]);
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
    : (isHostContext(message) || isEmptyRetry(message)) ? [role, message.source.kind, message.source.form, visible]
    : role === 'user' ? [role, isRealUser(message), visible]
    : [role, visible];
  if (role === 'user' && message?.source?.kind === 'skill-catalog') entry.push(isCatalogUpdate(message));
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
  if (typeof assistantText !== 'string' || !assistantText.length) return;
  return snapshotPrepared(prepareInput(messages), assistantText);
}

/** Capture input before prompt building can invoke a host attachment reader. */
export function prepareInput(messages) {
  if (!Array.isArray(messages) || requestUserIndex(messages) < 0) return;
  const input = inputHash(messages, messages.length)?.digest('hex');
  if (input) return Object.freeze({ count: messages.length, input, [preparedMarker]: true });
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
