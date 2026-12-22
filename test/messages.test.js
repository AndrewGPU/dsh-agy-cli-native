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
    'offloaded by host; bytes not included', 'Historical tool call "synthetic"', 'Historical tool result "call" — error']) {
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

test('prefix reuse accepts projected tool and developer history but checks every effective field', () => {
  const history = [
    { role: 'developer', content: [{ type: 'tool-addition', toolName: 'lookup' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'lookup', arguments: '{"q":1}' }] },
    { role: 'tool', toolCallId: 'c1', isError: false, content: [text('result'), text('tail')] },
    user(text('question')),
  ];
  const previous = snapshot(history, 'answer');
  const replay = [...history, { role: 'assistant', content: [text('answer')] }, user(text('next'))];
  assert.equal(prefixLength(replay, previous), 5);
  const next = snapshotPrepared(prepareHistory(replay, previous), 'next answer');
  assert.equal(prefixLength([...replay, { role: 'assistant', content: [text('next answer')] }, user(text('third'))], next), 7);
  assert.equal(prefixLength([...replay.slice(0, 5), { role: 'tool', toolCallId: 'c1', content: [text('new')] }, replay[5]], previous), 0);
  assert.equal(prefixLength([replay[0], replay[1], replay[2], replay[3], { role: 'assistant', content: [text('different')] }, replay[5]], previous), 0);
  assert.equal(snapshot([user({ type: 'tool-call', id: 'c1', name: 'lookup', arguments: '{}' })], 'answer'), undefined);
  assert.equal(snapshot([user({ type: 'unknown' })], 'answer'), undefined);
  assert.equal(snapshot([{ role: 'tool', content: [text('missing id')] }, user(text('x'))], 'answer'), undefined);
  for (const change of [
    rows => { rows[0].content[0].toolName = 'other'; },
    rows => { rows[1].content[0].id = 'c2'; },
    rows => { rows[1].content[0].arguments = '{"q":2}'; },
    rows => { rows[2].toolCallId = 'c2'; },
    rows => { rows[2].isError = true; },
    rows => { rows[2].content[0].text = 'changed'; },
    rows => { rows[2].content.reverse(); },
    rows => { [rows[1], rows[2]] = [rows[2], rows[1]]; },
  ]) {
    const changed = structuredClone(replay);
    change(changed);
    assert.equal(prefixLength(changed, previous), 0);
  }
});

test('leading context labels are neutral without weakening their role', async () => {
  const labels = (await buildPrompt([
    { role: 'system', content: [text('S')] }, { role: 'developer', content: [text('D')] }, user(text('x')),
  ])).map(block => block.text).filter(Boolean).join('');
  assert.match(labels, /\[system context\].*\[developer context\]/s);
});

test('prefix reuse skips hidden reasoning and metadata without weakening header or block checks', () => {
  const history = [
    { role: 'system', content: [{ type: 'reasoning', text: 'sys-r1' }] },
    { role: 'user', content: [{ type: 'text', text: 'u1', providerMetadata: { tag: 'v1' } }] },
    { role: 'assistant', content: [{ type: 'reasoning', text: 'r1' }, { type: 'text', text: 'a1', providerMetadata: { tag: 'v1' } }] },
    { role: 'assistant', content: [{ type: 'thinking', text: 'only-thinking' }] },
    user({ ...file, offloaded: false }),
  ];
  const previous = snapshot(history, 'answer');
  const nextBase = [
    { role: 'system', content: [{ type: 'thinking', text: 'sys-r2' }] },
    { role: 'user', id: 'persisted', content: [{ type: 'text', text: 'u1', providerMetadata: { tag: 'v2' } }] },
    { role: 'assistant', content: [{ type: 'text', text: 'a1', providerMetadata: { tag: 'v2' } }] },
    user(file),
  ];
  const replay = [...nextBase, { role: 'assistant', content: [{ type: 'reasoning', text: 'r-ans' }, text('answer')] }, user(text('next'))];
  const prepared = prepareHistory(replay, previous);
  assert.equal(prepared?.length, nextBase.length + 1);
  assert.deepEqual(snapshotPrepared(prepared, 'next answer'), snapshot(replay, 'next answer'));
  const inserted = structuredClone(replay);
  inserted.splice(2, 0, { role: 'assistant', content: [{ type: 'thinking', text: 'added' }] });
  assert.equal(prefixLength(inserted, previous), nextBase.length + 2);
  for (const mutate of [
    rows => { rows[0].content = []; },
    rows => { rows[2].content.push({ type: 'unknown' }); },
    rows => { rows[3].content[0].offloaded = true; },
    rows => { rows.unshift({ role: 'assistant', content: [{ type: 'thinking', text: 'leading' }] }); },
  ]) {
    const changed = structuredClone(replay);
    mutate(changed);
    assert.equal(prefixLength(changed, previous), 0);
  }
});
