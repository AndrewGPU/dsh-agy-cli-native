import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPrompt, prefixLength, prepareHistory, snapshot, snapshotPrepared } from '../messages.js';

const text = text => ({ type: 'text', text });
const user = (...content) => ({ role: 'user', content });
const image = {
  type: 'image',
  attachment: { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', bytes: 3, width: 1, height: 1 },
};
const file = {
  type: 'file',
  attachment: { attachmentId: `sha256:${'b'.repeat(64)}`, name: 'synthetic.bin', bytes: 3 },
};

test('forwards current durable image and file refs via the host attachment methods', async () => {
  const signal = new AbortController().signal;
  const attachments = {
    async readImageRequest(ref, target, readSignal) {
      assert.equal(ref, image.attachment);
      assert.equal(readSignal, signal);
      assert.deepEqual(target, { width: 2048, height: 2048, maxImageBytes: 2_000_000, imageTargetBytes: 2_000_000 });
      return { data: Uint8Array.of(1, 2, 3), mediaType: 'image/jpeg' };
    },
    async *readFileStream(ref, readSignal) {
      assert.equal(ref, file.attachment);
      assert.equal(readSignal, signal);
      yield Uint8Array.of(4);
      yield Uint8Array.of(5, 6);
    },
  };
  assert.deepEqual(await buildPrompt([user(image, file)], {
    attachments, signal, capabilities: { image: true, embeddedContext: true },
  }), [
    { type: 'image', mimeType: 'image/jpeg', data: 'AQID' },
    { type: 'resource', resource: {
      uri: `dsh-attachment:${encodeURIComponent(file.attachment.attachmentId)}`,
      mimeType: 'application/octet-stream', blob: 'BAUG',
    } },
  ]);
});

test('retains prompt text when the host cannot fit an image into the remaining byte budget', async () => {
  const earlierImages = [2_000_000, 2_000_000, 2_000_000, 1_999_999]
    .map((bytes, index) => ({ ...image, attachment: { ...image.attachment, bytes, attachmentId: `sha256:${String(index).repeat(64)}` } }));
  const attachments = {
    async readImageRequest(ref, target) {
      if (ref !== image.attachment) {
        assert.ok(ref.bytes <= target.maxImageBytes);
        return { data: new Uint8Array(ref.bytes), mediaType: 'image/png' };
      }
      assert.equal(target.maxImageBytes, 1);
      throw Object.assign(new Error('Even the 1x1 request image is too large'), { code: 'IMAGE_REQUEST_TOO_LARGE' });
    },
  };
  const prompt = await buildPrompt([user(...earlierImages, image, text('continue'))], {
    attachments, capabilities: { image: true },
  });
  assert.deepEqual(prompt.slice(-2), [text('[image (3 bytes): image exceeds the prompt attachment budget]'), text('continue')]);
});

test('propagates unexpected image read failures and cancellation', async () => {
  const failure = new Error('synthetic read failure');
  const signal = new AbortController();
  const options = { capabilities: { image: true }, signal: signal.signal, attachments: {
    async readImageRequest() { throw failure; },
  } };
  await assert.rejects(buildPrompt([user(image)], options), err => err === failure);
  options.attachments.readImageRequest = async () => {
    signal.abort(failure);
    throw Object.assign(new Error('oversize'), { code: 'IMAGE_REQUEST_TOO_LARGE' });
  };
  await assert.rejects(buildPrompt([user(image)], options), err => err === failure);
});

test('replays projected file handles, tool history and checkpoint text without reading historical/offloaded bytes', async () => {
  const noRead = () => assert.fail('attachment reader called');
  const handle = '[File "synthetic.bin" (3 bytes, sha256:bbbbbbbb): verbatim read-only copy saved at "/synthetic/file".]';
  const checkpoint = {
    ...user(text('Generated checkpoint'), text('<summary>context</summary>')),
    source: { kind: 'compact-checkpoint', compactionId: 'synthetic' },
  };
  const earlier = user(image, text(handle));
  const assistant = { role: 'assistant', content: [{ type: 'reasoning', text: 'synthetic private reasoning' }, text('Done')] };
  const previous = snapshot([earlier], 'Done');
  assert.equal(prefixLength([{ ...earlier, id: 'persisted' }, assistant, user(text('Next'))], previous), 2);
  assert.equal(prefixLength([checkpoint, assistant, user(text('Next'))], previous), 0);
  const toolCall = { role: 'assistant', content: [{ type: 'tool-call', id: 'call', name: 'synthetic', arguments: '{}' }] };
  const toolResult = { role: 'tool', toolCallId: 'call', isError: true, content: [text('tool output')] };
  const prompt = await buildPrompt([checkpoint, earlier, assistant, toolCall, toolResult, user({ ...image, offloaded: true })], {
    capabilities: { image: true, embeddedContext: true },
    attachments: { readImageRequest: noRead, readFileStream: noRead },
  });
  const replay = prompt.map(block => block.text).join('');
  for (const expected of [handle, '<summary>context</summary>', 'historical attachment; bytes not replayed',
    'offloaded by DSH; bytes not included', 'Historical tool call "synthetic"', 'Historical tool result "call" — error']) {
    assert.ok(replay.includes(expected), expected);
  }
  assert.ok(!replay.includes('synthetic private reasoning'));
});

test('prefix reuse checks every input and trailing role without caching mutable messages', () => {
  const first = user(text('before'));
  const last = user(text('request'));
  const messages = [first, last];
  const previous = snapshot(messages, 'answer');
  const replay = [...messages, { role: 'assistant', content: [text('answer')] }, user(text('next'))];
  assert.equal(prefixLength(replay, previous), 3);
  const prepared = prepareHistory(replay, previous);
  assert.equal(prepared.length, 3);
  assert.deepEqual(snapshotPrepared(prepared, 'next answer'), snapshot(replay, 'next answer'));
  assert.equal(snapshotPrepared({}, 'next answer'), undefined);
  first.content[0].text = 'changed';
  assert.equal(prefixLength(replay, previous), 0);
  first.content[0].text = 'before';
  replay[2].content[0].text = 'different';
  assert.equal(prefixLength(replay, previous), 0);
  replay[2].content[0].text = 'answer';
  replay[3].role = 'tool';
  assert.equal(prefixLength(replay, previous), 0);
  replay[3].role = 'user';
  first.content.push({ type: 'tool-call', id: 'bad' });
  assert.equal(prefixLength(replay, previous), 0);
});
