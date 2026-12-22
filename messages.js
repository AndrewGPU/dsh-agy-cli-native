import { createHash } from 'node:crypto';

const ATTACHMENT_LIMIT = 2_000_000;
const PROMPT_ATTACHMENT_LIMIT = 8_000_000;
const text = value => ({ type: 'text', text: value });

function attachmentNote(kind, ref, reason) {
  const label = typeof ref.name === 'string' ? ` ${JSON.stringify(ref.name)}` : '';
  const size = Number.isSafeInteger(ref.bytes) && ref.bytes >= 0 ? ` (${ref.bytes} bytes)` : '';
  return text(`[${kind}${label}${size}: ${reason}]`);
}

async function attachmentBlock(block, current, { attachments, capabilities, signal, budget }) {
  const { attachment: ref, type } = block;
  if (!ref || typeof ref.attachmentId !== 'string' || !ref.attachmentId) {
    throw new TypeError('Expected a durable DSH attachment reference.');
  }
  const note = reason => attachmentNote(type, ref, reason);
  if (block.offloaded === true) return note('offloaded by DSH; bytes not included');
  if (!current) return note('historical attachment; bytes not replayed');
  const maxBytes = Math.min(ATTACHMENT_LIMIT, budget.remaining);
  if (type === 'image') {
    if (capabilities?.image !== true) return note('ACP agent does not accept images');
    if (typeof attachments?.readImageRequest !== 'function') return note('host image reader unavailable');
    if (!maxBytes) return note('prompt attachment budget exhausted');
    const target = { width: 2048, height: 2048, maxImageBytes: maxBytes, imageTargetBytes: maxBytes };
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

/** ACP prompt blocks; role labels describe replay context, not ACP role privileges. */
export async function buildPrompt(messages, { attachments, capabilities, signal } = {}) {
  if (!Array.isArray(messages)) throw new TypeError('Expected DSH messages.');
  const current = messages.at(-1)?.role === 'user' ? messages.length - 1 : -1;
  const plain = messages.length === 1 && current === 0;
  const options = { attachments, capabilities, signal, budget: { remaining: PROMPT_ATTACHMENT_LIMIT } };
  const prompt = [];
  let leading = true;
  signal?.throwIfAborted();
  for (const [index, message] of messages.entries()) {
    signal?.throwIfAborted();
    const { role, content, toolCallId, isError } = message ?? {};
    if (!['system', 'developer', 'user', 'assistant', 'tool'].includes(role) || !Array.isArray(content)) {
      throw new TypeError('Unsupported DSH message format.');
    }
    const parts = [];
    switch (role) {
      case 'system': case 'developer':
        if (content.length) parts.push(text(leading ? `[DSH ${role} context]\n` : `[Historical ${role} message — context only]\n`));
        break;
      case 'user':
        if (!plain) parts.push(text(index === current ? '[Current user message]\n' : '[Historical user message]\n'));
        break;
      case 'assistant':
        // Add the replay header later, so reasoning-only messages leave no replay trace.
        break;
      case 'tool':
        if (typeof toolCallId !== 'string' || !toolCallId) throw new TypeError('Invalid DSH tool result.');
        parts.push(text(`[Historical tool result ${JSON.stringify(toolCallId)}${isError === true ? ' — error' : ''}; context only]\n`));
        break;
    }
    if (role !== 'system' && role !== 'developer') leading = false;
    for (const block of content) {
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
        case 'tool-addition': case 'tool-removal':
          if (role !== 'developer' || typeof block.toolName !== 'string') throw new TypeError('Invalid DSH tool update.');
          parts.push(text(`[Historical ${block.type} ${JSON.stringify(block.toolName)}; no ACP tool configuration change]`));
          break;
        default:
          throw new TypeError('Unsupported DSH content block.');
      }
    }
    if (parts.length) {
      if (prompt.length) prompt.push(text('\n\n'));
      if (role === 'assistant') prompt.push(text('[Historical assistant message]\n'));
      prompt.push(...parts);
    }
  }
  return prompt;
}

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const preparedMarker = Symbol('validated history input');

function updateInputHash(hash, message) {
  const { role, content } = message ?? {};
  if (role !== 'system' && role !== 'developer' && role !== 'user' && role !== 'assistant') return false;
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    if (block?.type !== 'text' && block?.type !== 'reasoning' && block?.type !== 'thinking'
        && block?.type !== 'image' && block?.type !== 'file') return false;
  }
  // A request-only user input may acquire an ID on persistence. Compare all
  // model-facing content, not IDs, provider metadata or object identity.
  hash.update(JSON.stringify([role, content])).update('\n');
  return true;
}

function inputDigest(messages, count) {
  const hash = createHash('sha256');
  for (let i = 0; i < count; i++) if (!updateInputHash(hash, messages[i])) return;
  return hash.digest('hex');
}

/** Save only counts and digests, using the full input and exact visible output. */
export function snapshot(messages, assistantText) {
  if (!Array.isArray(messages) || messages.at(-1)?.role !== 'user'
      || typeof assistantText !== 'string' || !assistantText.length) return;
  const input = inputDigest(messages, messages.length);
  if (input) return Object.freeze({ count: messages.length, input, output: digest(assistantText) });
}

/** Complete the next snapshot from a validated input digest, without rescanning it. */
export function snapshotPrepared(prepared, assistantText) {
  if (prepared?.[preparedMarker] !== true || typeof assistantText !== 'string' || !assistantText.length) return;
  return Object.freeze({ count: prepared.count, input: prepared.input, output: digest(assistantText) });
}

/** Validate an existing session and hash the new full input in one pass. */
export function prepareHistory(messages, previous) {
  const count = previous?.count;
  if (!Array.isArray(messages) || !Number.isSafeInteger(count) || count < 1 || messages.length <= count + 1
      || typeof previous.input !== 'string' || typeof previous.output !== 'string'
      || messages[count - 1]?.role !== 'user') return;
  const assistant = messages[count];
  if (assistant?.role !== 'assistant' || !Array.isArray(assistant.content)) return;
  for (let i = count + 1; i < messages.length; i++) if (messages[i]?.role !== 'user') return;
  const parts = [];
  for (const block of assistant.content) {
    if (block?.type === 'reasoning' || block?.type === 'thinking') continue;
    if (block?.type !== 'text' || typeof block.text !== 'string') return;
    parts.push(block.text);
  }
  if (digest(parts.join('')) !== previous.output) return;
  const hash = createHash('sha256');
  for (let i = 0; i < count; i++) if (!updateInputHash(hash, messages[i])) return;
  if (hash.copy().digest('hex') !== previous.input) return;
  for (let i = count; i < messages.length; i++) if (!updateInputHash(hash, messages[i])) return;
  return Object.freeze({ length: count + 1, count: messages.length, input: hash.digest('hex'), [preparedMarker]: true });
}

/** Skip the verified input and the assistant response already in the ACP session. */
export function prefixLength(messages, previous) {
  return prepareHistory(messages, previous)?.length ?? 0;
}
