import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPrompt, prefixLength, prepareHistory, snapshot, snapshotPrepared } from '../messages.js';

const text = text => ({ type: 'text', text });
const user = (...content) => ({ role: 'user', content });
const dev = (...content) => ({ role: 'developer', content });
const image = {
  type: 'image',
  attachment: { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', bytes: 3, width: 1, height: 1 },
};
const resizeNotice = '<image_resize_notice>Coordinate space 1440x900. Convert preview pixels once using '
  + 'x = imageX * 1440 / 960, y = imageY * 900 / 600.</image_resize_notice>';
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

test('adds a resize notice only for known differing pixels and remaining bytes', async () => {
  const scaled = { ...image, attachment: { ...image.attachment, coordinateSpace: { width: 1440, height: 900 } } };
  const shown = { type: 'image', mimeType: 'image/png', data: 'AQ==' };
  let pixels = { width: 960, height: 600 };
  const options = { capabilities: { image: true }, attachments: { async readImageRequest() {
    return { data: Uint8Array.of(1), mediaType: 'image/png', ...pixels };
  } } };
  assert.deepEqual(await buildPrompt([user(scaled)], options), [text(resizeNotice), shown]);
  pixels = { width: 1440, height: 900 };
  assert.deepEqual(await buildPrompt([user(scaled)], options), [shown]);
  pixels = { width: 960, height: 600 };
  const invalid = { ...scaled, attachment: { ...scaled.attachment, coordinateSpace: { width: 0, height: 900 } } };
  assert.deepEqual(await buildPrompt([user(invalid)], options), [shown]);
  const blank = { ...shown, data: '' };
  const base = Buffer.byteLength(JSON.stringify([text(''), blank, blank]), 'utf8') + 512;
  const noticeCost = 1 + Buffer.byteLength(JSON.stringify(text(resizeNotice)), 'utf8');
  const fill = remaining => 'x'.repeat(140_000 - base - remaining);
  const budget = { ...options, outboundBudget: true };
  assert.deepEqual(await buildPrompt([user(text(fill(noticeCost)), scaled, scaled)], budget),
    [text(fill(noticeCost)), text(resizeNotice), shown, shown]);
  assert.deepEqual(await buildPrompt([user(text(fill(0)), scaled, scaled)], budget),
    [text(fill(0)), shown, shown]);
});

test('does not cache an image whose reference changes during the read', async () => {
  const ref = { ...image.attachment, coordinateSpace: { width: 1440, height: 900 } };
  const other = structuredClone(ref);
  let reads = 0;
  const prompt = await buildPrompt([user({ ...image, attachment: ref }, { ...image, attachment: other })], {
    capabilities: { image: true }, attachments: { async readImageRequest(current) {
      if (++reads === 1) current.coordinateSpace.width = 1200;
      return { data: Uint8Array.of(reads), mediaType: 'image/png', width: 960, height: 600 };
    } },
  });
  assert.equal(reads, 2);
  assert.deepEqual(prompt.filter(b => b.type === 'image').map(b => b.data), ['AQ==', 'Ag==']);
  const notices = prompt.filter(b => b.type === 'text' && b.text.startsWith('<image_resize_notice>'));
  assert.equal(notices.length, 2);
  assert.ok(notices.every(b => b.text.includes('Coordinate space 1440x900')));
});

test('reuses bounded image variants only within one prompt and for the same full reference', async () => {
  const aRef = { ...image.attachment, name: 'a.png', coordinateSpace: { width: 1440, height: 900 } };
  const bRef = { ...aRef, name: 'b.png', coordinateSpace: { width: 1200, height: 800 } };
  const a = { ...image, attachment: aRef };
  const b = { ...image, attachment: bRef };
  let reads = 0;
  const options = { capabilities: { image: true }, attachments: { async readImageRequest(ref) {
    reads += 1;
    return { data: Uint8Array.of(ref.name === 'a.png' ? 1 : 2), mediaType: 'image/png', width: 960, height: 600 };
  } } };
  const prompt = await buildPrompt([user(a, b, structuredClone(a))], options);
  assert.equal(reads, 2);
  assert.deepEqual(prompt, [
    text(resizeNotice), { type: 'image', mimeType: 'image/png', data: 'AQ==' },
    text('<image_resize_notice>Coordinate space 1200x800. Convert preview pixels once using x = imageX * 1200 / 960, y = imageY * 800 / 600.</image_resize_notice>'),
    { type: 'image', mimeType: 'image/png', data: 'Ag==' },
    text(resizeNotice), { type: 'image', mimeType: 'image/png', data: 'AQ==' },
  ]);
  assert.notEqual(prompt[1], prompt[5]);
  await buildPrompt([user(a, b, structuredClone(a))], options);
  assert.equal(reads, 4, 'cache must not cross requests');
});

test('reuses complete file refs only within one prompt and preserves resource blocks', async () => {
  const aRef = { ...file.attachment, name: 'a.bin', metadata: { source: 'first' } };
  const bRef = { ...aRef, name: 'b.bin', metadata: { source: 'second' } };
  const a = { ...file, attachment: aRef };
  const b = { ...file, attachment: bRef };
  let reads = 0;
  const options = { capabilities: { embeddedContext: true }, attachments: {
    async *readFileStream(ref) {
      reads += 1;
      yield new Uint8Array(ref.bytes).fill(ref.name === 'a.bin' ? 1 : 2);
    },
  } };
  const prompt = await buildPrompt([user(a, b, structuredClone(a))], options);
  assert.equal(reads, 2, 'same full file ref should read once; changed ref reads separately');
  assert.equal(prompt.filter(block => block.type === 'resource').length, 3);
  assert.notEqual(prompt[0], prompt[2], 'each occurrence keeps an independent resource block');
  assert.deepEqual(prompt[0], prompt[2]);
  assert.notEqual(prompt[0].resource, prompt[2].resource);
  assert.deepEqual(prompt.map(block => block.resource.blob), ['AQEB', 'AgIC', 'AQEB']);
  await buildPrompt([user(a)], options);
  assert.equal(reads, 3, 'file cache must not cross requests');
  const c = { ...a, attachment: { ...aRef, metadata: { source: 'third' } } };
  await buildPrompt([user(a, b, c, b, a)], options);
  assert.equal(reads, 7, 'only two full references per ID are retained');
});

test('file cache cannot bypass the per-prompt attachment budget', async () => {
  const large = { type: 'file', attachment: { ...file.attachment, bytes: 2_000_000 } };
  let reads = 0;
  const prompt = await buildPrompt([user(...Array(5).fill(large))], {
    capabilities: { embeddedContext: true },
    attachments: { async *readFileStream(ref) {
      reads += 1;
      yield new Uint8Array(ref.bytes);
    } },
  });
  assert.equal(reads, 1);
  assert.equal(prompt.filter(block => block.type === 'resource').length, 4);
  assert.match(prompt.at(-1).text, /file exceeds the prompt attachment budget/);
});

test('copies reused chunks and enforces initial and live file lengths', async () => {
  const ref = { ...file.attachment };
  const options = { capabilities: { embeddedContext: true }, attachments: {} };
  options.attachments.readFileStream = async function* () {
    const chunk = Uint8Array.of(0);
    for (const n of [1, 2, 3]) { chunk[0] = n; yield chunk; }
  };
  const render = () => buildPrompt([user({ type: 'file', attachment: ref })], options);
  assert.equal((await render())[0].resource.blob, 'AQID');
  for (const [live, lengths, error] of [
    [4, [4], /invalid file data/], [4, [3], /incomplete file data/],
    [2, [2], /incomplete file data/], [2, [3], /invalid file data/],
    [1, [2, 1], /invalid file data/],
  ]) {
    ref.bytes = 3;
    options.attachments.readFileStream = async function* () {
      ref.bytes = live;
      for (const length of lengths) { yield new Uint8Array(length); ref.bytes = 3; }
      ref.bytes = live;
    };
    await assert.rejects(render(), error);
  }
  ref.bytes = 0;
  options.attachments.readFileStream = async function* () {};
  assert.equal((await render())[0].resource.blob, '');
});

test('charges every occurrence and revalidates when the budget target shrinks', async () => {
  const large = { ...image, attachment: { ...image.attachment, bytes: 1_600_000 } };
  const targets = [];
  const attachments = { async readImageRequest(ref, target) { targets.push(target.maxImageBytes);
    return { data: new Uint8Array(large.attachment.bytes), mediaType: 'image/png' }; } };
  const prompt = await buildPrompt([user(...Array(6).fill(large), text('continue'))], { capabilities: { image: true }, attachments });
  assert.deepEqual(targets, [2_000_000, 1_600_000]);
  assert.equal(prompt.filter(block => block.type === 'image').length, 5);
  assert.deepEqual(prompt.slice(-2), [text('[image (1600000 bytes): prompt attachment budget exhausted]'), text('continue')]);
});

test('unsentFrom activates only real users in a verified tail, budgeting the last request first', async () => {
  const realUser = (...content) => ({ ...user(...content), source: { kind: 'user' } });
  const photo = attachmentId => ({ ...image, attachment: { ...image.attachment, attachmentId } });
  const tailFile = { ...file, attachment: { ...file.attachment, attachmentId: 'tail-file' } };
  const messages = [realUser(photo('answered'), text('answered')), { role: 'assistant', content: [text('answer')] },
    realUser(photo('earlier'), tailFile, text('earlier')), realUser(photo('current'), text('current'))];
  const reads = [];
  const attachments = {
    async readImageRequest(ref) { reads.push(ref.attachmentId); return { data: Uint8Array.of(1), mediaType: 'image/png' }; },
    async *readFileStream(ref) { reads.push(ref.attachmentId); yield new Uint8Array(ref.bytes); },
  };
  const options = { attachments, capabilities: { image: true, embeddedContext: true }, unsentFrom: 2 };
  const prompt = await buildPrompt(messages, options);
  assert.deepEqual(reads, ['current', 'earlier', 'tail-file']);
  assert.equal(prompt.filter(block => block.type === 'image').length, 2);
  assert.equal(prompt.map(block => block.text ?? '').join('').match(/historical attachment; bytes not replayed/g)?.length, 1);
  for (const unsentFrom of [0, undefined]) {
    reads.length = 0;
    await buildPrompt(messages, { ...options, unsentFrom });
    assert.deepEqual(reads, ['current'], `boundary ${unsentFrom} must not cross the answered turn`);
  }
  reads.length = 0;
  await buildPrompt(messages.slice(2), { ...options, unsentFrom: 0 });
  assert.deepEqual(reads, ['current', 'earlier', 'tail-file']);
  reads.length = 0;
  await buildPrompt([...messages, { role: 'user', content: [], source: { kind: 'retry', rpcId: 'r1' } }], options);
  assert.deepEqual(reads, ['current', 'earlier', 'tail-file']);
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
  const earlier = user({ ...image, attachment: { ...image.attachment, coordinateSpace: { width: 2, height: 2 } } }, text(handle));
  const assistant = { role: 'assistant', content: [{ type: 'reasoning', text: 'synthetic private reasoning' }, text('Done')] };
  const previous = snapshot([earlier], 'Done');
  assert.equal(prefixLength([{ ...earlier, id: 'persisted' }, assistant, user(text('Next'))], previous), 2);
  assert.equal(prefixLength([checkpoint, assistant, user(text('Next'))], previous), 0);
  const toolCall = { role: 'assistant', content: [{ type: 'tool-call', id: 'call', name: 'synthetic', arguments: '{}' }] };
  const toolResult = { role: 'tool', toolCallId: 'call', isError: true, content: [text('tool output')] };
  const prompt = await buildPrompt([checkpoint, earlier, assistant, toolCall, toolResult,
    user({ ...image, attachment: { ...image.attachment, coordinateSpace: { width: 2, height: 2 } }, offloaded: true })], {
    capabilities: { image: true, embeddedContext: true },
    attachments: { readImageRequest: noRead, readFileStream: noRead },
  });
  const replay = prompt.map(block => block.text).join('');
  for (const expected of [handle, '<summary>context</summary>', 'historical attachment; bytes not replayed',
    'offloaded by host; bytes not included', 'Historical tool call "synthetic"', 'Historical tool result "call" — error']) {
    assert.ok(replay.includes(expected), expected);
  }
  assert.ok(!replay.includes('synthetic private reasoning'));
  assert.ok(!replay.includes('image_resize_notice'));
});

test('uses optional offloaded-image text without changing canonical history', async () => {
  const offloaded = { ...image, offloaded: true };
  const official = '[image omitted to fit request image limits; "chart.png". '
    + 'Normalized copy (read-only): "/workspace/.attachments/chart.png".]';
  const offloadedText = (block, role) => role === 'user' && block === offloaded ? official : undefined;
  const prompt = await buildPrompt([user(offloaded)], {
    attachments: { imageHostPath() { throw new Error('must not be called by messages'); } },
    offloadedText,
    capabilities: { image: true },
  });
  assert.deepEqual(prompt, [text(official)]);
  const assistant = { role: 'assistant', content: [text('answer')] };
  const previous = snapshot([user(offloaded)], 'answer');
  assert.equal(prefixLength([user(offloaded), assistant, user(text('next'))], previous), 2);
  assert.equal(prefixLength([user({ ...offloaded, offloaded: false }), assistant, user(text('next'))], previous), 0);
  const nonUser = await buildPrompt([{ role: 'assistant', content: [offloaded] }], { offloadedText });
  assert.match(nonUser.at(-1).text, /offloaded by host; bytes not included/);
  assert.doesNotMatch(nonUser.at(-1).text, /Normalized copy/);
  const near = [dev(text('x'.repeat(139_000))), user(offloaded)];
  const fallback = await buildPrompt(near, { outboundBudget: true });
  const sent = [];
  const recovered = await buildPrompt(near, {
    outboundBudget: true, offloadedText: () => 'y'.repeat(2_000), onOffloaded: hint => sent.push(hint),
  });
  assert.deepEqual(recovered, fallback, 'optional first-block text must not overflow the legacy budget');
  assert.deepEqual(sent, [], 'a discarded hint must not be tracked');
});

test('cold replay coalesces only message prefixes, preserving text and image boundaries', async () => {
  const messages = [
    user(text('u1'), text('u2')),
    { role: 'assistant', content: [text('a1')] },
    { role: 'assistant', content: [{ type: 'thinking', text: 'hidden' }] },
    user(image, text('caption')),
    { role: 'assistant', content: [image, text('a2')] },
    user(),
  ];
  assert.deepEqual(await buildPrompt(messages), [
    text('[Past user]\nu1'), text('u2'), text('\n\n[Past assistant]\na1'),
    text('\n\n[Past user]\n[image (3 bytes): historical attachment; bytes not replayed]'), text('caption'),
    text('\n\n[Past assistant]\n[image (3 bytes): historical attachment; bytes not replayed]'), text('a2'),
    text('\n\n[Current user]\n'),
  ]);
  assert.deepEqual(messages[0].content, [text('u1'), text('u2')]);
  assert.deepEqual(await buildPrompt([user(text('solo'))]), [text('solo')]);
  assert.deepEqual(await buildPrompt([user(text('before')), user(image)], {
    capabilities: { image: true },
    attachments: { readImageRequest: async () => ({ data: Uint8Array.of(1), mediaType: 'image/png' }) },
  }), [text('[Past user]\nbefore'), text('\n\n[Current user]\n'), { type: 'image', mimeType: 'image/png', data: 'AQ==' }]);
});

test('cold replay omits only superseded pure-text runtime-context snapshots when enabled', async () => {
  const snap = (kind, body, form = 'snapshot') => ({ role: 'user', content: [text(body)], source: { kind, form } });
  const old = snap('runtime-context', '<system-reminder>\nold runtime\n</system-reminder>');
  const cleared = snap('runtime-context', '<system-reminder>\nCurrent runtime context: none. Earlier runtime-context snapshots no longer apply.\n</system-reminder>');
  const messages = [user(text('one')), old, snap('time-context', 'time snapshot'),
    snap('model-selection', 'notice snapshot', 'notice'), { role: 'assistant', content: [text('reply')] },
    user(text('two')), cleared];
  const enabled = { omitSupersededRuntimeContext: true };
  const full = await buildPrompt(messages);
  assert.ok(full.some(block => block.text?.includes('old runtime')));
  assert.deepEqual(await buildPrompt(messages, enabled),
    full.filter(block => !block.text?.includes('old runtime')));
  // A skipped snapshot still ends leading context for later system/developer messages.
  const later = await buildPrompt([old, { role: 'system', content: [text('system')] },
    { role: 'developer', content: [text('developer')] }, user(text('three')), snap('runtime-context', 'new')], enabled);
  assert.deepEqual(later.map(block => block.text), [
    '[Historical system message — context only]\nsystem',
    '\n\n[Historical developer message — context only]\ndeveloper',
    '\n\n[Current user]\nthree', '\n\n[Host context]\nnew',
  ]);
  // Blank or mixed runtime snapshots do not supersede an earlier valid one.
  const mixed = { role: 'user', content: [text('mixed runtime'), { type: 'reasoning', text: 'hidden' }],
    source: { kind: 'runtime-context', form: 'snapshot' } };
  const unproven = [user(text('q')), old, snap('runtime-context', ' \n\t '), mixed];
  assert.deepEqual(await buildPrompt(unproven, enabled), await buildPrompt(unproven));
  // The omitted snapshot still belongs to the full history validated for reuse.
  const first = [user(text('one')), old], prior = snapshot(first, 'reply');
  const next = [...first, { role: 'assistant', content: [text('reply')] }, user(text('two')), cleared];
  assert.equal(prefixLength(next, prior), 3);
  const changed = structuredClone(next); changed[1].content[0].text += ' changed';
  assert.equal(prefixLength(changed, prior), 0);
});

test('cold replay omits only superseded complete replacement catalogs when enabled', async () => {
  const catalog = (body, complete = false) => ({ role: 'user', content: [text(body)],
    source: { kind: 'skill-catalog', form: 'catalog', ...(complete ? { complete: true } : {}) } });
  const initial = catalog('initial\n- a');
  const first = catalog('catalog\n- a\n- b', true);
  const second = catalog('catalog\n- a\n- b\n- c', true);
  const enabled = { omitSupersededRuntimeContext: true };
  const messages = [user(text('one')), initial, first, user(text('two')), second];
  const full = await buildPrompt(messages);
  const optimized = await buildPrompt(messages, enabled);
  assert.notDeepEqual(optimized, full);
  assert.deepEqual(optimized, await buildPrompt(messages.filter(message => message !== first), enabled));
  // A skipped replacement still ends leading context for later system/developer messages.
  const leading = [first, { role: 'system', content: [text('system')] }, user(text('three')), second];
  assert.equal((await buildPrompt(leading, enabled))[0].text, '[Historical system message — context only]\nsystem');
  // Duplicate/extra line, changed line, attachment, non-complete flag and other sources stay.
  for (const earlier of [
    catalog('catalog\n- a\n- a', true),
    catalog('catalog\n- a\n- x', true),
    { ...catalog('catalog\n- a\n- b', true), content: [text('catalog\n- a\n- b'), { type: 'image', attachment: { attachmentId: 'x' } }] },
    catalog('catalog\n- a\n- b'),
    { role: 'user', content: [text('catalog\n- a\n- b')], source: { kind: 'skill-invocation', form: 'instructions' } },
  ]) {
    const rows = [user(text('one')), initial, earlier, user(text('two')), second];
    assert.deepEqual(await buildPrompt(rows, enabled), await buildPrompt(rows));
  }
  // An invalid or incomplete last catalog disables the optimization entirely.
  for (const last of [
    initial,
    catalog('catalog\n- a\n- b\n- c'),
    { ...second, content: [text('catalog\n- a\n- b\n- c'), { type: 'image', attachment: { attachmentId: 'x' } }] },
    { ...second, source: { kind: 'skill-catalog', form: 'instructions', complete: true } },
  ]) {
    const rows = [user(text('one')), initial, first, user(text('two')), last];
    assert.deepEqual(await buildPrompt(rows, enabled), await buildPrompt(rows));
  }
  // Missing incomplete (complete bit) and explicit null incomplete never share a reuse fingerprint.
  const missing = catalog('catalog\n- a', true);
  const prior = snapshot([user(text('one')), missing], 'reply');
  const explicitNull = { ...missing, source: { kind: 'skill-catalog', form: 'catalog', incomplete: null } };
  const replay = (catalogMessage) => [user(text('one')), catalogMessage,
    { role: 'assistant', content: [text('reply')] }, user(text('two'))];
  assert.equal(prefixLength(replay(explicitNull), prior), 0);
  assert.equal(prefixLength(replay(missing), prior), 3);
  const mixed = structuredClone(missing);
  mixed.content.push({ type: 'reasoning', text: 'hidden' });
  assert.equal(prefixLength(replay(mixed), prior), 0);
  const changed = structuredClone(missing);
  changed.content[0].text += ' changed';
  assert.equal(prefixLength(replay(changed), prior), 0);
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

test('only one pure developer tool update may follow the verified previous user', async () => {
  const first = user(image, text('question'));
  const add = { type: 'tool-addition', toolName: 'lookup' };
  const remove = { type: 'tool-removal', toolName: 'old' };
  const updates = dev(add, remove);
  const answer = { role: 'assistant', content: [text('answer')] };
  const next = user(text('next'));
  const previous = snapshot([first, updates], 'answer');
  const replay = [first, updates, answer, next];
  const prepared = prepareHistory(replay, previous);
  assert.equal(prepared?.length, 3);
  assert.deepEqual(snapshotPrepared(prepared, 'done'), snapshot(replay, 'done'));
  assert.equal(prefixLength([...replay, updates], previous), 0);
  assert.equal(prefixLength([first, updates, answer, updates, next], previous), 0);
  assert.equal(prefixLength([first, updates, { ...answer, content: [text('changed')] }, next], previous), 0);
  assert.equal(prefixLength([first, dev(remove, add), answer, next], previous), 0);
  let reads = 0;
  const options = { capabilities: { image: true }, attachments: { readImageRequest() {
    reads++;
    return { data: Uint8Array.of(1), mediaType: 'image/png' };
  } } };
  const prompt = await buildPrompt([first, updates], options);
  assert.deepEqual(prompt.slice(0, 2), [text('[Current user]\n'), { type: 'image', mimeType: 'image/png', data: 'AQ==' }]);
  assert.match((await buildPrompt(replay, options))[0].text, /Past user.*historical attachment/s);
  for (const invalid of [[updates], [first, updates, updates], [first, dev()],
    [first, dev(add, text('mixed'))], [first, dev(add, remove, { type: 'thinking' })]]) {
    assert.equal(snapshot(invalid, 'answer'), undefined);
    assert.equal(prefixLength([...invalid, answer, next], previous), 0);
    await buildPrompt(invalid, options);
  }
  for (const invalid of [{ ...updates, role: 'system' }, dev(add, { ...add, toolName: '' }),
    dev({ ...remove, toolName: 1 }), dev({ type: 'unknown' }), { ...updates, content: [, add] }]) {
    assert.equal(snapshot([first, invalid], 'answer'), undefined);
    await assert.rejects(buildPrompt([first, invalid], options), TypeError);
  }
  assert.equal(reads, 1);
  reads = 0;
  const runtime = { role: 'user', content: [text('runtime')], source: { kind: 'runtime-context', form: 'snapshot' } };
  const retried = await buildPrompt([first, updates, runtime, structuredClone(runtime)], options);
  assert.equal(reads, 1);
  assert.equal(retried.filter(block => block.type === 'image').length, 1);
  assert.match(retried.map(block => block.text ?? '').join(''), /runtime/);
  reads = 0;
  await buildPrompt([first, runtime], options);
  assert.equal(reads, 1);
  reads = 0;
  await buildPrompt([first, updates, runtime, updates], options);
  assert.equal(reads, 0);
  assert.equal(prefixLength([first, updates, runtime, updates, next], previous), 0);
});

test('historical tool lists preserve order, escaping, duplicates and run boundaries', async () => {
  const add = toolName => ({ type: 'tool-addition', toolName });
  const remove = toolName => ({ type: 'tool-removal', toolName });
  const names = ['b', 'a"\n', 'b'];
  const note = (type, names) => `[Historical tool-${type} ${JSON.stringify(names)}; no ACP tool configuration change]`;
  assert.deepEqual(await buildPrompt([
    dev(...names.map(add), remove('x'), remove('y'), text('middle'), remove('z')), dev(remove('w')),
  ]), [
    text('[developer context]\n' + note('addition', names)), text(note('removal', ['x', 'y'])), text('middle'),
    text(note('removal', 'z')), text('\n\n[developer context]\n' + note('removal', 'w')),
  ]);
  await assert.rejects(buildPrompt([dev(add('valid'), add(null))]), /Invalid DSH tool update/);
});

test('three-round reuse treats assistant text resegmentation like cold replay', async () => {
  const assistant = (...content) => ({ role: 'assistant', content });
  const first = [user(text('one'))];
  const firstSnapshot = snapshot(first, 'hello');
  const split = assistant(text('he'), { type: 'reasoning', text: 'private' }, text('llo'));
  const merged = assistant(text('hello'));
  const second = [...first, split, user(text('two'))];
  const secondPrepared = prepareHistory(second, firstSnapshot);
  assert.equal(secondPrepared?.length, 2);
  const secondSnapshot = snapshotPrepared(secondPrepared, 'world');
  const third = [first[0], merged, second[2], assistant(text('wo'), { type: 'thinking' }, text('rld')), user(text('three'))];
  assert.equal(prefixLength(third, secondSnapshot), 4);
  const thirdSnapshot = snapshotPrepared(prepareHistory(third, secondSnapshot), 'done');
  const fourth = [first[0], split, second[2], assistant(text('world')), third[4], assistant(text('done')), user(text('four'))];
  assert.equal(prefixLength(fourth, thirdSnapshot), 6);
  assert.deepEqual(snapshotPrepared(prepareHistory(third, secondSnapshot), 'done'), snapshot(third, 'done'));
  assert.deepEqual(await buildPrompt(second), await buildPrompt([first[0], merged, second[2]]));
  assert.deepEqual(await buildPrompt(third), await buildPrompt([first[0], merged, second[2], assistant(text('world')), third[4]]));

  const changed = structuredClone(third);
  changed[1].content[0].text = 'hellO';
  assert.equal(prefixLength(changed, secondSnapshot), 0);
  for (const boundary of [
    { type: 'tool-call', id: 'c', name: 'lookup', arguments: '{}' }, image,
  ]) {
    const withBoundary = [first[0], assistant(text('he'), boundary, text('llo')), second[2]];
    const baseline = snapshot(withBoundary, 'world');
    const crossed = [first[0], assistant(text('hello'), boundary, text('')), second[2], assistant(text('world')), third[4]];
    assert.equal(prefixLength(crossed, baseline), 0);
  }
  const empty = snapshot([first[0], assistant(text('')), second[2]], 'world');
  assert.equal(prefixLength([first[0], assistant({ type: 'thinking' }), second[2], assistant(text('world')), third[4]], empty), 0);
  const splitUser = snapshot([user(text('o'), text('ne'))], 'hello');
  assert.equal(prefixLength([user(text('one')), assistant(text('hello')), second[2]], splitUser), 0);
  const malformed = [first[0], assistant(text('he'), { type: 'thinking' }, { type: 'text', text: 42 }, text('llo')), second[2]];
  assert.equal(snapshot(malformed, 'world'), undefined);
  await assert.rejects(buildPrompt(malformed), /Invalid DSH text block/);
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

test('prepareHistory skips hidden assistant messages around the previous answer', () => {
  const assistant = (...content) => ({ role: 'assistant', content });
  const hidden = [assistant(), assistant({ type: 'reasoning', text: 'r' }, { type: 'thinking' })];
  const first = [user(text('one')), dev({ type: 'tool-addition', toolName: 'lookup' })];
  const s1 = snapshot(first, 'a1');
  const prev = [...first, ...hidden, assistant(text('a1')), ...hidden];
  const second = [...prev, user(text('two')), user(text('two-b'))];
  const p2 = prepareHistory(second, s1);
  assert.equal(p2?.length, prev.length);
  const s2 = snapshotPrepared(p2, 'a2');
  assert.deepEqual(s2, snapshot(second, 'a2'));
  const prev3 = [...second, assistant({ type: 'thinking' }), assistant(text('a2')), assistant()];
  const third = [...prev3, user(text('three'))];
  const p3 = prepareHistory(third, s2);
  assert.equal(p3?.length, prev3.length);
  assert.deepEqual(snapshotPrepared(p3, 'a3'), snapshot(third, 'a3'));
  const sparse = { role: 'assistant', content: [,] };
  for (const extra of [assistant(text('')), assistant(image), sparse]) {
    assert.equal(prefixLength([...first, extra, assistant(text('a1')), user(text('two'))], s1), 0);
    assert.equal(prefixLength([...first, assistant(text('a1')), extra, user(text('two'))], s1), 0);
  }
});

test('host context tail keeps the adjacent user current without reviving older attachments', async () => {
  const snap = (kind, body) => ({
    role: 'user', content: [text(body)],
    source: { kind, form: 'snapshot', sections: [{ name: kind, text: 'section-secret' }] },
  });
  const noticeFor = (kind, body) => ({
    role: 'user', content: [text(body)],
    source: { kind, form: 'notice', summary: 'synthetic summary' },
  });
  const notice = noticeFor('model-selection', '[model changed: a to b]');
  const planNotice = noticeFor('plan-mode', '[plan mode: review plan]');
  const actionNotice = noticeFor('action-cards', '[action card: approve]');
  const cuaNotice = noticeFor('cua-activity', '[computer use activity update]');
  const dispatched = ['tool-jobs', 'subagent-settled', 'cua-inputs-released'].map(kind => noticeFor(kind, `[${kind}]`));
  dispatched.push(
    { role: 'user', content: [text('relayed task')], source: { kind: 'agent-message', form: 'relay', senderSessionId: 'child' } },
    { role: 'user', content: [text('answered question')], source: { kind: 'user-question-reply', callId: 'q1', outcome: 'answered' } },
    { role: 'user', content: [text('Cordis host runner update')], source: { kind: 'cordis-host-runner' } },
    { role: 'user', content: [text('Claude hook context')], source: { kind: 'hooks-claude-code' } },
    { role: 'user', content: [text('Codex hook context')], source: { kind: 'hooks-codex' } },
  );
  const optional = ['repeat-tool-reminder', 'timeline-priority', 'cua-held-inputs', 'tool-goal']
    .map(kind => noticeFor(kind, `[${kind}]`));
  const formless = ['working-directory', 'user-approval', 'ptc-mode'].map(kind => ({ ...user(text(`[${kind}]`)), source: { kind } }));
  const runtime = snap('runtime-context', '<system-reminder>runtime</system-reminder>');
  const context = (kind, form, body) => ({ role: 'user', content: [text(body)], source: { kind, form } });
  const instructions = context('agent-instructions', 'instructions', '<system-reminder>agent instructions</system-reminder>');
  const invocation = context('skill-invocation', 'instructions', '<skill_content>invoked skill</skill_content>');
  const catalog = context('skill-catalog', 'catalog', '<available_skills>catalog</available_skills>');
  const recall = context('session-reference', 'recall', '## Referenced sessions\nrecalled');
  const pluginRecall = context('plugin-reference', 'recall', '## Referenced plugins\nrecalled');
  const tail = [notice, instructions, runtime, invocation, catalog, snap('time-context', '<system-reminder>time</system-reminder>'),
    recall, pluginRecall, snap('tmux', '<system-reminder>tmux</system-reminder>'), planNotice, actionNotice, cuaNotice,
    ...optional, ...formless, ...dispatched];
  const updates = dev({ type: 'tool-addition', toolName: 'lookup' });
  const current = user(image, text('see this'));
  const other = { ...image, attachment: { ...image.attachment, attachmentId: `sha256:${'c'.repeat(64)}` } };
  const assistant = { role: 'assistant', content: [text('answer')] };
  const reads = [];
  const options = { capabilities: { image: true }, attachments: { async readImageRequest(ref) {
    reads.push(ref.attachmentId);
    return { data: Uint8Array.of(9), mediaType: 'image/png' };
  } } };
  const prompt = await buildPrompt([current, ...tail, updates], options);
  assert.deepEqual(reads, [image.attachment.attachmentId]);
  assert.equal(prompt.filter(block => block.type === 'image').length, 1);
  const joined = prompt.map(block => block.text ?? '').join('\n');
  const markers = ['[Current user]\n', 'see this', '[Host context]\n[model changed: a to b]',
    '<system-reminder>agent instructions</system-reminder>', '<system-reminder>runtime</system-reminder>',
    '<skill_content>invoked skill</skill_content>', '<available_skills>catalog</available_skills>',
    'time</system-reminder>', '## Referenced sessions\nrecalled', '## Referenced plugins\nrecalled',
    'tmux</system-reminder>', '[plan mode: review plan]', '[action card: approve]',
    '[computer use activity update]', ...[...optional, ...formless, ...dispatched].map(message => message.content[0].text)];
  let cursor = -1;
  for (const marker of markers) {
    const index = joined.indexOf(marker, cursor + 1);
    assert.ok(index > cursor, marker);
    cursor = index;
  }
  assert.equal(joined.split('[Host context]').length - 1, tail.length);
  assert.equal(joined.includes('[Past user]'), false);
  assert.equal(joined.includes('section-secret'), false);

  const request = [current, ...tail, updates];
  const saved = snapshot(request, 'answer');
  const replay = [...request, assistant, user(text('next'))];
  assert.equal(prefixLength(replay, saved), request.length + 1);
  const untagged = replay.map(message => message.source ? { ...message, source: undefined } : message);
  assert.equal(prefixLength(untagged, saved), 0);
  const remeta = replay.map(message => message.source
    ? { ...message, source: { kind: message.source.kind, form: message.source.form, sections: [{ name: 'changed' }] } }
    : message);
  assert.equal(prefixLength(remeta, saved), request.length + 1);
  const tailSnapshot = snapshot(tail, 'answer');
  assert.equal(prefixLength([...tail, assistant, user(text('next'))], tailSnapshot), tail.length + 1);
  for (const message of dispatched) {
    assert.equal(prefixLength([user(text('q')), assistant, message], snapshot([user(text('q'))], 'answer')), 2);
    assert.deepEqual(await buildPrompt([message], options), [text(`[Host context]\n${message.content[0].text}`)]);
    reads.length = 0;
    assert.match((await buildPrompt([current, assistant, message], options)).map(block => block.text ?? '').join(''), /historical attachment/);
    assert.equal(reads.length, 0);
  }
  const prior = snapshot([user(text('q'))], 'answer');
  const answered = [user(text('q')), assistant];
  assert.equal(snapshot([...answered, ...tail], 'more') === undefined, false);
  for (const pure of tail) {
    assert.equal((await buildPrompt([current, pure], options)).filter(block => block.type === 'image').length, 1);
    assert.equal(snapshot([pure], 'answer') === undefined, !dispatched.includes(pure));
    assert.equal(snapshot([...answered, pure], 'more') === undefined, !dispatched.includes(pure));
    assert.equal(prefixLength([...answered, pure], prior), dispatched.includes(pure) ? answered.length : 0);
    assert.equal(prefixLength([...answered, user(text('next')), pure], prior), answered.length);
  }
  for (const kind of ['agent-message', 'user-question-reply']) {
    assert.equal(snapshot([context(kind, 'snapshot', '<system-reminder>snapshot</system-reminder>')], 'answer'), undefined);
  }
  assert.equal(prefixLength([...answered, user(text('next')), updates], prior), 0);

  for (const blocker of [
    user(text('<system-reminder>runtime</system-reminder>')),
    { role: 'user', content: [text('plain notice')], source: { kind: 'agent-message', form: 'notice' } },
    { role: 'user', content: [text('relay without form')], source: { kind: 'agent-message' } },
    { role: 'user', content: [text('reply notice')], source: { kind: 'user-question-reply', form: 'notice' } },
    { role: 'user', content: [text('reply relay')], source: { kind: 'user-question-reply', form: 'relay' } },
    { role: 'user', content: [text('hook notice')], source: { kind: 'webhook', form: 'notice' } },
    { role: 'user', content: [text('Claude hook notice')], source: { kind: 'hooks-claude-code', form: 'notice' } },
    { role: 'user', content: [text('real user')], source: { kind: 'user' } },
    { role: 'user', content: [text('unknown')], source: { kind: 'unknown' } },
    { role: 'user', content: [text('wrong form')], source: { kind: 'working-directory', form: null } },
    { role: 'user', content: [text('missing form')], source: { kind: 'tool-jobs' } },
    { role: 'user', content: [text('goal without form')], source: { kind: 'tool-goal' } },
    ...[['skill-catalog', 'instructions'], ['agent-instructions', 'catalog'], ['skill-invocation', 'recall'], ['session-reference', 'notice'], ['plan-mode', 'summary'], ['cua-activity', 'instructions'], ['cordis-host-runner', 'notice'], ['tool-goal', 'relay']]
      .map(([kind, form]) => ({ ...user(text('wrong pair')), source: { kind, form } })),
    { role: 'user', content: [text('mixed'), other], source: { kind: 'session-reference', form: 'recall' } },
    { role: 'user', content: [text('mixed'), other], source: { kind: 'action-cards', form: 'notice' } },
    { role: 'user', content: [text('mixed'), other], source: { kind: 'cua-activity', form: 'notice' } },
    { role: 'user', content: [text('mixed'), other], source: { kind: 'user-approval' } },
    { role: 'user', content: [text('mixed'), other], source: { kind: 'ptc-mode' } },
    { role: 'user', content: [text('mixed'), other], source: { kind: 'agent-message', form: 'relay' } },
    { role: 'user', content: [text('mixed'), other], source: { kind: 'user-question-reply' } },
    { role: 'user', content: [text('mixed'), other], source: { kind: 'cordis-host-runner' } },
    { role: 'user', content: [text('mixed'), other], source: { kind: 'tool-goal', form: 'notice' } },
    { role: 'user', content: [text('user snapshot')], source: { kind: 'user', form: 'snapshot' } },
    { role: 'user', content: [text('blank source')], source: { kind: '   ', form: 'snapshot' } },
    { role: 'user', content: [text('')], source: { kind: 'runtime-context', form: 'snapshot' } },
    { role: 'user', content: [text('impure'), other], source: { kind: 'runtime-context', form: 'snapshot' } },
    assistant,
    { role: 'tool', toolCallId: 'call-1', content: [text('tool')] },
    { role: 'system', content: [text('system')] },
    user(text('later real user')),
  ]) {
    reads.length = 0;
    await buildPrompt([current, blocker], options);
    assert.deepEqual(reads, blocker.content.some(block => block === other) ? [other.attachment.attachmentId] : []);
  }
});

test('empty retry markers keep the attached user current, render nothing, and stay in the fingerprint', async () => {
  const realUser = (...content) => ({ role: 'user', content, source: { kind: 'user' } });
  const retry = { role: 'user', content: [], source: { kind: 'retry', rpcId: 'continue-1' } };
  const approval = { role: 'user', content: [text('[approval context]')], source: { kind: 'user-approval' } };
  const current = realUser(image, text('see this'));
  const assistant = { role: 'assistant', content: [text('answer')] };
  const tool = { role: 'tool', toolCallId: 'call-1', content: [text('tool result')] };
  const reads = [];
  const options = { capabilities: { image: true }, attachments: { async readImageRequest(ref) {
    reads.push(ref.attachmentId); return { data: Uint8Array.of(9), mediaType: 'image/png' };
  } } };
  const render = async messages => {
    reads.length = 0;
    return (await buildPrompt(messages, options)).map(block => block.text ?? '').join('\n');
  };
  for (const messages of [[current, retry], [current, retry, retry], [current, retry, approval, retry]]) {
    const joined = await render(messages);
    assert.deepEqual(reads, [image.attachment.attachmentId]);
    assert.equal(joined.split('[Current user]').length - 1, 1);
    assert.equal(joined.split('[Host context]').length - 1, messages.filter(message => message === approval).length);
    assert.equal(/\[Past user\]|historical attachment/.test(joined), false);
  }
  for (const messages of [[current, assistant, retry], [current, tool, retry]]) {
    const joined = await render(messages);
    assert.deepEqual(reads, []);
    assert.match(joined, /historical attachment; bytes not replayed/);
    assert.equal(snapshot(messages, 'next'), undefined);
  }
  assert.deepEqual(await buildPrompt([retry], options), []); assert.equal(snapshot([retry], 'answer'), undefined);
  const wrongForm = { role: 'user', content: [], source: { kind: 'retry', form: 'notice' } };
  assert.match(await render([current, wrongForm, retry]), /\[Past user\][\s\S]*historical attachment/);
  assert.deepEqual(reads, []);
  assert.match(await render([current, { role: 'user', content: [text('retry body')], source: { kind: 'retry' } }]), /\[Current user\]\nretry body/);
  assert.deepEqual(reads, []);
  assert.equal(snapshot([current, { role: 'assistant', content: [], source: { kind: 'retry' } }], 'next'), undefined);
  const withRetry = snapshot([current, retry], 'answer');
  assert.ok(withRetry);
  assert.notEqual(withRetry.input, snapshot([current], 'answer').input);
  assert.equal(prefixLength([current, retry, assistant, user(text('next'))], withRetry), 3);
  assert.equal(prefixLength([current, wrongForm, assistant, user(text('next'))], withRetry), 0);
  assert.equal(prefixLength([current, assistant, user(text('next'))], withRetry), 0);
  assert.equal(snapshot([current, { ...retry, source: { ...retry.source, rpcId: 'other' } }], 'answer').input, withRetry.input);
});

test('preserves the middle of a long historical tool result when the prompt fits the budget', async () => {
  const body = 'HEAD-' + '中'.repeat(1000) + 'MIDDLE_SENTINEL' + '文'.repeat(1000) + '-TAIL';
  const toolResult = { role: 'tool', toolCallId: 'call-1', content: [text(body)] };
  const messages = [
    user(text('old request')),
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call-1', name: 'lookup', arguments: '{}' }] },
    toolResult,
    user(text('current request that must remain complete')),
  ];
  const before = structuredClone(messages);
  const prompt = await buildPrompt(messages, { outboundBudget: true });
  const replay = prompt.map(block => block.text).join('');
  assert.ok(replay.includes(body));
  assert.ok(replay.includes('HEAD-'));
  assert.ok(replay.includes('MIDDLE_SENTINEL'));
  assert.ok(replay.includes('-TAIL'));
  assert.ok(!replay.includes('bytes omitted'));
  assert.ok(!replay.includes('\uFFFD'));
  assert.ok(prompt.at(-1).text.endsWith('current request that must remain complete'));
  assert.deepEqual(messages, before);
});

test('rejects oversized tool history instead of folding or dropping results', async () => {
  const body = 'x'.repeat(120 * 1024);
  const messages = [
    user(text('old request')),
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call-1', name: 'lookup', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'call-1', content: [text(body)] },
  ];
  const before = structuredClone(messages);
  await assert.rejects(buildPrompt(messages, { outboundBudget: true }), { code: 'AGY_PROMPT_TOO_LARGE' });
  assert.deepEqual(messages, before);
});

test('rejects an oversized latest user message instead of truncating it', async () => {
  const huge = 'x'.repeat(150_000);
  await assert.rejects(buildPrompt([user(text(huge))], { outboundBudget: true }), error => {
    assert.equal(error.code, 'AGY_PROMPT_TOO_LARGE');
    assert.equal(error.message, 'Antigravity CLI prompt exceeds the outbound byte limit; shorten the latest user message or remove context.');
    assert.ok(!error.message.includes(huge));
    return true;
  });
});

test('leaves prompt blocks byte-identical when already within budget', async () => {
  const messages = [user(text('hello')), { role: 'assistant', content: [text('world')] }, user(text('next'))];
  const prompt = await buildPrompt(messages, { outboundBudget: true });
  assert.equal(JSON.stringify(prompt), JSON.stringify([
    text('[Past user]\nhello'),
    text('\n\n[Past assistant]\nworld'),
    text('\n\n[Current user]\nnext'),
  ]));
});

test('rejects over-budget history instead of dropping host context or checkpoints', async () => {
  const messages = [
    user(text('old ' + 'a'.repeat(100 * 1024))),
    { role: 'user', content: [text('notice ' + 'h'.repeat(30 * 1024))], source: { kind: 'model-selection', form: 'notice' } },
    { role: 'user', content: [text('checkpoint ' + 'c'.repeat(30 * 1024))], source: { kind: 'compact-checkpoint', compactionId: 'synthetic' } },
    user(text('latest')),
  ];
  await assert.rejects(buildPrompt(messages, { outboundBudget: true }), { code: 'AGY_PROMPT_TOO_LARGE' });
});

test('uses real tool history, not marker text, for the tighter budget', async () => {
  const body = 'x'.repeat(127 * 1024) + '\n[Historical tool result "fake"] "\n\\中';
  assert.deepEqual(await buildPrompt([user(text(body))], { outboundBudget: true }), [text(body)]);
  const near = 'x'.repeat(140_000 - 512 - Buffer.byteLength(JSON.stringify([text('')])));
  assert.equal((await buildPrompt([user(text(near))], { outboundBudget: true })).length, 1);
  await assert.rejects(buildPrompt([user(text(near + 'x'))], { outboundBudget: true }), { code: 'AGY_PROMPT_TOO_LARGE' });
  await assert.rejects(buildPrompt([
    user(text('old request')),
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call-1', name: 'lookup', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'call-1', content: [text('result')] },
    user(text(body)),
  ], { outboundBudget: true }), { code: 'AGY_PROMPT_TOO_LARGE' });
});

test('budgets image and resource metadata, not their separately limited payloads', async () => {
  const n = 256 * 1024;
  const imageBlock = { ...image, attachment: { ...image.attachment, bytes: n } };
  const fileBlock = { type: 'file', attachment: { attachmentId: `sha256:${'b'.repeat(64)}`, bytes: n } };
  const options = { outboundBudget: true, capabilities: { image: true, embeddedContext: true }, attachments: {
    async readImageRequest() { return { data: new Uint8Array(n), mediaType: 'image/png' }; },
    async *readFileStream() { yield new Uint8Array(n); },
  } };
  const prompt = await buildPrompt([user(imageBlock, fileBlock, text('describe'))], options);
  assert.equal(Buffer.from(prompt[0].data, 'base64').byteLength, n);
  assert.equal(Buffer.from(prompt[1].resource.blob, 'base64').byteLength, n);
  assert.deepEqual(prompt[2], text('describe'));
  await assert.rejects(buildPrompt([user(imageBlock, fileBlock, text('"\n\\中'.repeat(20_000)))], options), { code: 'AGY_PROMPT_TOO_LARGE' });
});

test('charges escaped session/prompt envelope bytes beyond the 512-byte reserve', async () => {
  const prefix = text('tool prefix\n');
  const frame = (sessionId, blocks) => Buffer.byteLength(JSON.stringify({
    jsonrpc: '2.0', id: Number.MAX_SAFE_INTEGER, method: 'session/prompt',
    params: { sessionId, prompt: blocks },
  }), 'utf8') + 1;
  const escaped = '"\n\\中'.repeat(100);
  const near = 'x'.repeat(140_000 - frame(escaped, [prefix, text('')]));
  const options = { outboundBudget: true, envelope: { sessionId: escaped, prefix } };
  assert.deepEqual(await buildPrompt([user(text(near))], options), [text(near)]);
  await assert.rejects(buildPrompt([user(text(near + 'x'))], options), { code: 'AGY_PROMPT_TOO_LARGE' });
  const plain = 'x'.repeat(140_000 - 512 - Buffer.byteLength(JSON.stringify([text('')])));
  assert.deepEqual(await buildPrompt([user(text(plain))], { outboundBudget: true, envelope: { sessionId: 'normal', prefix } }), [text(plain)]);
});

test('attachment ref reuse ignores only object key order', () => {
  const imageRef = { ...image.attachment, width: 2, height: 2, originalDimensions: { width: 4, height: 4 } };
  const fileRef = { attachmentId: `sha256:${'d'.repeat(64)}`, name: 'synthetic.bin', bytes: 3 };
  const first = user({ ...image, attachment: imageRef }, { type: 'file', attachment: fileRef });
  const previous = snapshot([first], 'answer');
  const reverse = value => Object.fromEntries(Object.entries(value).reverse()
    .map(([key, item]) => [key, item?.constructor === Object ? reverse(item) : item]));
  const reply = blocks => [user(...blocks), { role: 'assistant', content: [text('answer')] }, user(text('next'))];
  assert.equal(prefixLength(reply(first.content), previous), 2);
  assert.equal(prefixLength(reply([{ ...image, attachment: reverse(imageRef) }, { type: 'file', attachment: reverse(fileRef) }]), previous), 2);
  for (const blocks of [
    first.content.toReversed(),
    [{ ...image, attachment: { ...imageRef, attachmentId: `sha256:${'e'.repeat(64)}` } }, first.content[1]],
    [{ ...image, attachment: { ...imageRef, originalDimensions: { width: 5, height: 4 } } }, first.content[1]],
    [{ ...image, attachment: imageRef, offloaded: true }, first.content[1]],
    [first.content[0], { type: 'file', attachment: { ...fileRef, name: 'other.bin' } }],
  ]) assert.equal(prefixLength(reply(blocks), previous), 0);
});

test('protects the last real user message when the history ends with a tool result', async () => {
  const toolCall = { role: 'assistant', content: [{ type: 'tool-call', id: 'call-1', name: 'lookup', arguments: '{}' }] };
  const body = 'USER-BODY-' + '中'.repeat(20_000) + '-USER-END';
  const kept = await buildPrompt([
    user(text(body)),
    toolCall,
    { role: 'tool', toolCallId: 'call-1', content: [text('result ' + 'r'.repeat(50_000))] },
  ], { outboundBudget: true });
  const replay = kept.map(block => block.text).join('');
  assert.ok(replay.includes('USER-BODY-'));
  assert.ok(replay.includes('-USER-END'));
  assert.ok(replay.includes('result ' + 'r'.repeat(50_000)));

  const huge = 'x'.repeat(180 * 1024);
  await assert.rejects(buildPrompt([
    user(text(huge)),
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call-2', name: 'lookup', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'call-2', content: [text('result')] },
  ], { outboundBudget: true }), { code: 'AGY_PROMPT_TOO_LARGE' });
});

test('adds image search identifiers only to delivered current real-user images within optional budgets', async () => {
  const realUser = (...content) => ({ role: 'user', source: { kind: 'user' }, content });
  const hint = `[Image ${image.attachment.attachmentId}]`;
  const shown = { type: 'image', mimeType: 'image/png', data: 'AQ==' }, blank = { ...shown, data: '' };
  const hintCost = 1 + Buffer.byteLength(JSON.stringify(text(hint)), 'utf8');
  let reads = 0;
  const options = { capabilities: { image: true }, imageSearch: () => true, attachments: { async readImageRequest(ref) {
    reads += 1;
    return { data: Uint8Array.of(1), mediaType: 'image/png',
      ...(ref.coordinateSpace ? { width: 960, height: 600 } : {}) };
  } } };
  const expect = async (messages, overrides, expected) => assert.deepEqual(
    await buildPrompt(messages, { ...options, ...overrides }), expected);
  await expect([realUser(image)], {}, [text(hint), shown]);
  await expect([realUser(image)], { imageSearch: () => false }, [shown]);
  const invalid = { ...image, attachment: { ...image.attachment, attachmentId: `sha256:${'A'.repeat(64)}` } };
  await expect([realUser(invalid)], {}, [shown]);
  const history = await buildPrompt([realUser(image), { role: 'assistant', content: [text('answer')] },
    realUser(text('next'))], options);
  assert.ok(!history.some(block => block.type === 'text' && block.text.includes('[Image ')));
  await expect([realUser(image, structuredClone(image))], {}, [text(hint), shown, text(hint), shown]);
  assert.equal(reads, 4);
  const base = Buffer.byteLength(JSON.stringify([text(''), blank]), 'utf8') + 512;
  const fill = remaining => 'x'.repeat(140_000 - base - remaining);
  const budget = { outboundBudget: true }, imageBlock = { ...image, attachment: { ...image.attachment } };
  await expect([realUser(text(fill(hintCost)), imageBlock)], budget, [text(fill(hintCost)), text(hint), shown]);
  await expect([realUser(text(fill(hintCost - 1)), imageBlock)], budget, [text(fill(hintCost - 1)), shown]);
  const scaled = { ...imageBlock, attachment: { ...imageBlock.attachment, coordinateSpace: { width: 1440, height: 900 } } };
  const noticeCost = 1 + Buffer.byteLength(JSON.stringify(text(resizeNotice)), 'utf8');
  await expect([realUser(text(fill(noticeCost)), scaled)], budget, [text(fill(noticeCost)), text(resizeNotice), shown]);
  await expect([realUser(text(fill(noticeCost + hintCost)), scaled)], budget,
    [text(fill(noticeCost + hintCost)), text(resizeNotice), text(hint), shown]);
  const offloaded = { ...image, offloaded: true }, fallback = text('[image (3 bytes): offloaded by host; bytes not included]');
  const official = 'y'.repeat(400);
  const offloadedBase = Buffer.byteLength(JSON.stringify([text(''), fallback, blank]), 'utf8') + 512;
  const offloadedCost = Buffer.byteLength(JSON.stringify(text(official)), 'utf8')
    - Buffer.byteLength(JSON.stringify(fallback), 'utf8');
  const offloadedFill = remaining => 'x'.repeat(140_000 - offloadedBase - remaining);
  const offloadedOptions = { ...budget, offloadedText: block => block === offloaded ? official : undefined };
  await expect([realUser(text(offloadedFill(offloadedCost)), offloaded, imageBlock)], offloadedOptions,
    [text(offloadedFill(offloadedCost)), text(official), shown]);
  await expect([realUser(text(offloadedFill(offloadedCost + hintCost)), offloaded, imageBlock)], offloadedOptions,
    [text(offloadedFill(offloadedCost + hintCost)), text(official), text(hint), shown]);
});
