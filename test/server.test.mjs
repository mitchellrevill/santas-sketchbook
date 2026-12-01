import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { createApp } from '../server.mjs';
import { createOpenAI } from '../lib/openai.mjs';
import { canvasLayout } from '../lib/canvas-layout.mjs';
import { validateDrawingPlan } from '../lib/drawing-agent.mjs';

const config = { apiKey: 'sk-test-not-a-real-key', liveModel: 'gpt-live-1.1', imageModel: 'gpt-image-2' };
// Boundary fixture: a PNG header with the canvas dimensions. Browser tests use decoded images.
const bytes = Buffer.alloc(25); Buffer.from([137,80,78,71,13,10,26,10]).copy(bytes);
bytes.write('IHDR', 12); bytes.writeUInt32BE(1536, 16); bytes.writeUInt32BE(1024, 20);
const image = `data:image/png;base64,${bytes.toString('base64')}`;
const payload = { adultTest: true, image, notes: 'Golden runners', conversation: 'You: A red sleigh please.' };
const drawPayload = { adultTest: true, image, conversation: 'You: Draw a little man.', viewport: { width: 1440, height: 1000 }, pointer: { x: 500, y: 400 } };
const drawingPlan = { action: 'draw', message: 'A little man', strokes: [{ colour: '#353c3b', width: 4, points: [{ x: 500, y: 300 }, { x: 500, y: 450 }] }] };
const helperResponse = plan => Response.json({ status: 'completed', output: [{ type: 'function_call', name: 'draw_on_canvas', arguments: JSON.stringify(plan) }] });

test('Foundry voice and drawing use Azure deployment names and Entra authentication', async () => {
  const foundryEndpoint = 'https://sketchbook.openai.azure.com';
  const requests = [];
  const provider = createOpenAI({
    backend: 'foundry', foundryEndpoint, liveModel: 'voice-deployment',
    drawingModel: 'terra-deployment', imageModel: 'gpt-image-2',
  }, async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer mock-entra-token');
    requests.push([url, JSON.parse(options.body)]);
    return requests.length === 1
      ? Response.json({ session: { id: 'voice' }, transport: { sdp: 'answer' } })
      : helperResponse(drawingPlan);
  }, async () => 'mock-entra-token');
  assert.equal((await provider.session('v=0\r\n')).transport.sdp, 'answer');
  assert.deepEqual(await provider.draw(drawPayload), drawingPlan);
  const [[liveUrl, voice], [drawingUrl, drawing]] = requests;
  assert.equal(liveUrl, foundryEndpoint + '/openai/v1/live/sessions');
  assert.equal(voice.session.model, 'voice-deployment');
  assert.deepEqual(voice.session.delegation, { type: 'client' });
  assert.equal(voice.session.client, undefined);
  assert.equal(voice.transport.type, 'webrtc');
  assert.equal(drawingUrl, foundryEndpoint + '/openai/v1/responses');
  assert.equal(drawing.model, 'terra-deployment');
  assert.equal(drawing.store, false);
  assert.equal(drawing.prompt_cache_options, undefined);
  await assert.rejects(provider.convert(image, '', ''), { code: 'key_missing' });
  assert.equal(requests.length, 2);
});

test('Foundry image edits use the configured GPT Image deployment and Entra token', async () => {
  const imageDeployment = 'gpt-image-2.5-flare';
  const provider = createOpenAI({
    backend: 'foundry', foundryEndpoint: 'https://sketchbook.openai.azure.com',
    imageDeployment, imageModel: imageDeployment,
  }, async (url, options) => {
    assert.equal(url, 'https://sketchbook.openai.azure.com/openai/v1/images/edits');
    assert.equal(options.headers.Authorization, 'Bearer mock-entra-token');
    const request = JSON.parse(options.body);
    assert.equal(request.model, imageDeployment);
    assert.deepEqual(request.images, [{ image_url: image }]);
    assert.equal(request.size, '1536x1024');
    assert.equal(request.output_format, 'png');
    return Response.json({ data: [{ b64_json: image.slice(22) }] });
  }, async () => 'mock-entra-token');
  assert.deepEqual(await provider.convert(image, '', ''), { image });
});

test('site passcode protects both the page and API and throttles failed attempts', async t => {
  const server = createApp({ getConfig: () => config, sitePasscode: 'test-code' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const basic = password => ({ Authorization: 'Basic ' + Buffer.from(`santa:${password}`).toString('base64') });
  const challenge = await fetch(origin);
  assert.equal(challenge.status, 401);
  assert.match(challenge.headers.get('www-authenticate'), /^Basic /);
  assert.equal((await fetch(origin + '/api/config')).status, 401);
  assert.equal((await fetch(origin, { headers: basic('test-code') })).status, 200);
  for (let attempt = 0; attempt < 10; attempt++) {
    assert.equal((await fetch(origin, { headers: basic('wrong') })).status, 401);
  }
  const limited = await fetch(origin + '/api/config', { headers: basic('test-code') });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
});

test('gallery reads are public and saves require the existing write credentials', async t => {
  const galleryDirectory = await mkdtemp(join(tmpdir(), 'sketchbook-gallery-'));
  const options = { getConfig: () => config, sitePasscode: 'test-code', csrfToken: 'test-token', galleryDirectory };
  async function startServer() {
    const server = createApp(options);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return { origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) };
  }
  let server = await startServer();
  t.after(async () => { await server.close(); await rm(galleryDirectory, { recursive: true, force: true }); });
  const chunk = (type, data) => {
    const result = Buffer.alloc(12 + data.length);
    result.writeUInt32BE(data.length);
    result.write(type, 4);
    data.copy(result, 8);
    result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
    return result;
  };
  const header = Buffer.alloc(13);
  bytes.copy(header, 0, 16, 24);
  header[8] = 8; header[9] = 2;
  const base = [bytes.subarray(0, 8), chunk('IHDR', header)];
  const raster = [chunk('IDAT', deflateSync(Buffer.alloc((1536 * 3 + 1) * 1024))), chunk('IEND', Buffer.alloc(0))];
  const legacy = Buffer.concat([...base, ...raster]);
  const legacyId = createHash('sha256').update(legacy).digest('hex');
  await writeFile(join(galleryDirectory, legacyId + '.png'), legacy);
  const png = Buffer.concat([...base, chunk('tEXt', Buffer.from('test\0private metadata')), ...raster]);
  const headers = { Origin: server.origin, 'Content-Type': 'application/json', 'X-Sketchbook-Token': 'test-token' };
  const name = 'Étoile ☃';
  const save = (headers, image, name, fields) => fetch(server.origin + '/api/pictures', {
    method: 'POST', headers, body: JSON.stringify({ image, name, ...fields }),
  });
  const data = `data:image/png;base64,${png.toString('base64')}`;
  assert.equal((await save(headers, data)).status, 401);
  headers.Authorization = 'Basic ' + Buffer.from('santa:test-code').toString('base64');
  assert.equal((await save({ ...headers, Origin: 'https://example.com' }, data)).status, 403);
  for (const invalid of [undefined, '   ', 'x'.repeat(61), 'two\nlines']) {
    const rejected = await save(headers, data, invalid);
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).code, 'picture_name_invalid');
  }
  assert.equal((await save(headers, image, name)).status, 400);
  assert.equal((await save(headers, data, name, { age: -1 })).status, 400);
  assert.equal((await save(headers, data, name, { emailRequested: true, email: 'not an address' })).status, 400);
  const email = 'grownup@example.test';
  const first = await save(headers, data, ' ' + name + ' ', { age: 8, emailRequested: true, email });
  assert.equal(first.status, 200);
  const { url } = await first.json();
  const savedOrigin = server.origin;
  assert.equal((await (await save(headers, data, name, { email: 'no-opt-in@example.test' })).json()).url, url);
  await server.close();
  server = await startServer();
  const id = url.split('/').at(-1);
  const get = path => fetch(server.origin + path);
  assert.equal((await get('/')).status, 401);
  for (const path of ['/gallery', url, '/app.css', '/gallery.js']) assert.equal((await get(path)).status, 200);
  assert.deepEqual(await (await get('/api/pictures')).json(), {
    pictures: [id, legacyId].sort(), names: { [id]: name, [legacyId]: 'Untitled picture' }, next: null,
  });
  assert.deepEqual(await (await get(`/api/pictures/${id}`)).json(), { name });
  const privateFolder = join(galleryDirectory, '.submissions');
  const files = await readdir(privateFolder);
  assert.equal(files.length, 1);
  const { savedAt, ...details } = JSON.parse(await readFile(join(privateFolder, files[0]), 'utf8'));
  assert.ok(Date.parse(savedAt));
  assert.deepEqual(details, { pictureId: id, pictureUrl: savedOrigin + url, age: 8, email });
  assert.equal((await get('/.submissions/' + files[0])).status, 401);
  assert.equal((await get('/api/pictures/' + files[0])).status, 401);
  assert.deepEqual(await (await get(`/api/pictures/${legacyId}`)).json(), { name: 'Untitled picture' });
  assert.deepEqual(Buffer.from(await (await get(`/api/pictures/${legacyId}.png`)).arrayBuffer()), legacy);
  const stored = await get(`/api/pictures/${id}.png`);
  assert.equal(stored.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await stored.arrayBuffer()), Buffer.concat([
    ...base, chunk('iTXt', Buffer.from('Title\0\0\0\0\0' + name)), ...raster,
  ]));
});

test('hosted mode accepts only the configured HTTPS host and origin', async t => {
  const publicOrigin = 'https://sketchbook.example';
  const csrfToken = 'test-token';
  const server = createApp({ publicOrigin, csrfToken, getConfig: () => config });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const local = `http://127.0.0.1:${server.address().port}`;
  const send = (path, headers, method = 'GET') => new Promise((resolve, reject) => {
    const request = httpRequest(local + path, { method, headers }, async response => {
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) });
    });
    request.on('error', reject);
    request.end(method === 'POST' ? '{}' : undefined);
  });
  const host = 'sketchbook.example';
  assert.equal((await send('/api/config', { Host: 'elsewhere.example', 'X-Forwarded-Host': host })).status, 403);
  assert.equal((await send('/api/config', { Host: host })).body.csrfToken, csrfToken);
  const headers = { Host: host, 'Content-Type': 'application/json', 'Content-Length': 2, 'X-Sketchbook-Token': csrfToken };
  assert.equal((await send('/api/session', { ...headers, Origin: 'http://sketchbook.example' }, 'POST')).status, 403);
  assert.equal((await send('/api/session', { ...headers, Origin: publicOrigin }, 'POST')).status, 400);
});

test('Codex demo routes drawing and images to Codex while voice retains the OpenAI API', async t => {
  const calls = [];
  let closed = false;
  const codex = {
    status: async () => ({ connected: true }),
    draw: async () => { calls.push('codex-draw'); return drawingPlan; },
    convert: async () => { calls.push('codex-image'); return { image }; },
    checkImage: async candidate => { assert.equal(candidate, image); calls.push('codex-image-check'); return { verdict: 'safe' }; },
    close: () => { closed = true; },
  };
  const server = createApp({ getConfig: () => ({ ...config, backend: 'codex' }), codexFactory: () => codex,
    fetchImpl: async (url, options) => {
      calls.push(url);
      assert.equal(options.headers.Authorization, `Bearer ${config.apiKey}`);
      return Response.json({ session: { id: 'voice' }, transport: { sdp: 'answer' } });
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const local = await fetch(origin + '/api/config').then(response => response.json());
  assert.equal(local.backend, 'codex'); assert.equal(local.voiceConfigured, true);
  const post = (path, body, token = local.csrfToken) => fetch(origin + path, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Sketchbook-Token': token }, body: JSON.stringify(body) });
  assert.equal((await post('/api/draw', drawPayload, 'bad')).status, 403);
  assert.equal(calls.length, 0);
  assert.equal((await post('/api/draw', drawPayload)).status, 200);
  assert.equal((await post('/api/convert', payload)).status, 200);
  assert.equal((await post('/api/session', { adultTest: true, sdp: 'v=0\r\n' })).status, 201);
  assert.deepEqual(calls, ['codex-draw', 'codex-image', 'codex-image-check', 'https://api.openai.com/v1/live/sessions']);
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  assert.equal(closed, true);
});
const snapshotBytes = Buffer.from(bytes);
snapshotBytes.writeUInt32BE(1024, 16); snapshotBytes.writeUInt32BE(640, 20);
const snapshotImage = `data:image/png;base64,${snapshotBytes.toString('base64')}`;
const canvasContext = { adultTest: true, image: snapshotImage, viewport: { width: 1600, height: 1000 }, revision: 7,
  exclusions: [{ x: 400, y: 800, width: 200, height: 150 }], conversation: 'You: A green dragon.', scene: null };
const scene = { observation: 'Green marks on the left.', uncertainty: 'They may be a dragon.', plan: ['Leave room for its wings.'], suggestion: '' };
const visualResponse = (name, result) => Response.json({ status: 'completed', output: [{ type: 'function_call', name, arguments: JSON.stringify(result) }] });

test('canvas assessment is read-only, revisioned and includes actual canvas geometry', async t => {
  let received;
  const { post } = await app(t, async (url, options) => {
    received = JSON.parse(options.body);
    return visualResponse('describe_canvas', scene);
  });
  const response = await post('/api/assess', canvasContext);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ...scene, revision: 7 });
  const context = JSON.parse(received.input.find(item => item.role === 'user').content[0].text);
  assert.deepEqual(context.viewport, canvasContext.viewport);
  assert.deepEqual(context.exclusions, canvasContext.exclusions);
  assert.equal(received.input.find(item => item.role === 'user').content[1].image_url, snapshotImage);
  assert.equal(received.store, false);
  assert.equal(received.tool_choice.name, 'describe_canvas');
  assert.equal((await post('/api/assess', canvasContext)).status, 429);
});

test('visual context rejects mismatched geometry and invalid scene data before paid calls', async t => {
  let calls = 0;
  const { post } = await app(t, async () => { calls++; });
  for (const changes of [
    { viewport: { width: 1000, height: 1600 } }, { revision: -1 },
    { exclusions: [{ x: 990, y: 0, width: 20, height: 30 }] },
    { scene: { ...scene, plan: ['a', 'b', 'c', 'd'] } },
  ]) assert.equal((await post('/api/assess', { ...canvasContext, ...changes })).status, 400);
  assert.equal((await post('/api/review', { ...canvasContext, candidate: image })).status, 400);
  assert.equal((await post('/api/assess', canvasContext, { 'X-Sketchbook-Token': 'bad' })).status, 403);
  assert.equal(calls, 0);
});

test('offscreen review compares both snapshots and returns a bounded verdict without drawing', async t => {
  let received;
  const { post } = await app(t, async (url, options) => {
    received = JSON.parse(options.body);
    return visualResponse('review_drawing', { approved: false, reason: 'overlap', message: 'The star covers the dragon.' });
  });
  const latestRequest = 'Draw it beside the dragon instead.';
  const response = await post('/api/review', { ...canvasContext, candidate: snapshotImage, latestRequest });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { approved: false, reason: 'overlap', message: 'The star covers the dragon.', revision: 7 });
  const { content } = received.input.find(item => item.role === 'user');
  assert.equal(content.filter(item => item.type === 'input_image').length, 2);
  const context = JSON.parse(content[0].text);
  assert.equal(context.latestRequest, latestRequest);
  assert.equal(context.conversation, canvasContext.conversation);
  assert.equal(received.tool_choice.name, 'review_drawing');
});

test('malformed visual reports and unexpected tool calls cannot become scene context', async t => {
  for (const responder of [
    () => visualResponse('describe_canvas', { ...scene, observation: 'x'.repeat(601) }),
    () => visualResponse('draw_on_canvas', scene),
    () => Response.json({ status: 'incomplete', output: [] }),
  ]) {
    const { post } = await app(t, responder);
    assert.equal((await post('/api/assess', canvasContext)).status, 502);
  }
});

test('pen planning receives an unletterboxed snapshot, scene and normalized control regions', async t => {
  let received;
  const { post } = await app(t, async (url, options) => {
    received = JSON.parse(options.body);
    return helperResponse(drawingPlan);
  });
  const response = await post('/api/draw', { ...canvasContext, snapshot: true, pointer: { x: 700, y: 300 }, scene });
  assert.equal(response.status, 200);
  const context = JSON.parse(received.input.find(item => item.role === 'user').content[0].text);
  assert.deepEqual(context.scene, scene);
  assert.deepEqual(context.lastPointer, { x: 700, y: 300 });
  assert.deepEqual(context.exclusions, canvasContext.exclusions);
});

test('delegated helper receives the canvas and conversation and returns only validated strokes', async t => {
  let received;
  const { post } = await app(t, async (url, options) => { received = { url, ...JSON.parse(options.body) }; return helperResponse(drawingPlan); });
  const response = await post('/api/draw', drawPayload);
  assert.equal(response.status, 200); assert.deepEqual(await response.json(), drawingPlan);
  assert.equal(received.url, 'https://api.openai.com/v1/responses'); assert.equal(received.model, 'gpt-6.1-terra');
  assert.equal(received.reasoning.effort, 'medium');
  assert.equal(received.prompt_cache_options.mode, 'explicit');
  assert.equal(received.input[0].role, 'developer');
  assert.equal(received.store, false); assert.equal(received.tools[0].strict, true);
  assert.equal(received.input.find(item => item.role === 'user').content[1].image_url, image);
  assert.match(received.input.find(item => item.role === 'user').content[0].text, /Draw a little man/);
  assert.deepEqual(received.tool_choice, { type: 'function', name: 'draw_on_canvas' });
});

test('measured layout reserves hollow objects and controls and accounts for page aspect ratio', () => {
  const inkMap = Array(20).fill('.'.repeat(20));
  for (let row = 5; row <= 9; row++) inkMap[row] = '....' + (row === 5 || row === 9 ? '#####' : '#...#') + '.'.repeat(11);
  const layout = canvasLayout({ width: 400, height: 800 }, inkMap, [{ x: 0, y: 850, width: 1000, height: 150 }]);
  assert.deepEqual(layout.occupiedRegions, [{ x: 200, y: 250, width: 250, height: 250 }]);
  assert.equal(layout.coordinates.circleExample.radiusX, 100);
  assert.equal(layout.coordinates.circleExample.radiusY, 50);
  assert.ok(layout.freeRegions.length > 0);
  for (const rect of layout.freeRegions) {
    assert.ok(rect.y + rect.height <= 800, 'Leave breathing room above bottom controls.');
    assert.ok(rect.x + rect.width <= 150 || rect.x >= 500 || rect.y + rect.height <= 200 || rect.y >= 550,
      'Do not suggest drawing inside an existing hollow object.');
  }
});

test('drawing tool accepts its full advertised point budget', () => {
  const points = Array.from({ length: 64 }, (_, index) => ({ x: index * 10, y: index * 10 }));
  const plan = { ...drawingPlan, strokes: Array.from({ length: 32 }, () => ({ colour: '#353c3b', width: 3, points })) };
  assert.equal(validateDrawingPlan(plan).strokes.length, 32);
});

test('filled polygons retain their palette colour and reject invalid or degenerate fills', () => {
  const stroke = { colour: '#353c3b', fill: '#be4147', width: 4,
    points: [{ x: 200, y: 200 }, { x: 400, y: 200 }, { x: 300, y: 400 }] };
  assert.equal(validateDrawingPlan({ ...drawingPlan, strokes: [stroke] }).strokes[0].fill, '#be4147');
  assert.throws(() => validateDrawingPlan({ ...drawingPlan, strokes: [{ ...stroke, fill: 'red' }] }));
  assert.throws(() => validateDrawingPlan({ ...drawingPlan, strokes: [{ ...stroke, points: [stroke.points[0], stroke.points[0], stroke.points[1]] }] }));
  assert.equal(validateDrawingPlan({ ...drawingPlan, strokes: [{ ...stroke, fill: null }] }).strokes[0].fill, undefined);
});

test('targeted removal accepts only white strokes and undo cannot contain drawing commands', () => {
  const stroke = { colour: '#ffffff', fill: '#ffffff', width: 2,
    points: [{ x: 100, y: 100 }, { x: 300, y: 100 }, { x: 300, y: 300 }] };
  assert.equal(validateDrawingPlan({ action: 'erase', message: 'Remove the star.', strokes: [stroke] }).action, 'erase');
  assert.throws(() => validateDrawingPlan({ action: 'erase', message: '', strokes: [{ ...stroke, colour: '#be4147' }] }));
  assert.throws(() => validateDrawingPlan({ action: 'undo', message: '', strokes: [stroke] }));
});

test('drawing plans accept bounded lettering with or without strokes', () => {
  const label = { text: 'Report a bug', colour: '#353c3b', x: 200, y: 100, width: 250, height: 100 };
  const plan = { ...drawingPlan, lettering: [label] };
  assert.deepEqual(validateDrawingPlan(plan), plan);
  assert.deepEqual(validateDrawingPlan({ ...plan, strokes: [] }).lettering, [label]);
  for (const badLabel of [{ ...label, x: 800 }, { ...label, height: 0 }, { ...label, text: ' ' },
    { ...label, text: 'x'.repeat(161) }, { ...label, colour: 'red' }]) {
    assert.throws(() => validateDrawingPlan({ ...plan, lettering: [badLabel] }), { code: 'drawing_lettering_invalid' });
  }
  assert.throws(() => validateDrawingPlan({ ...plan, action: 'undo', strokes: [] }), { code: 'drawing_lettering_invalid' });
});

test('planner receives measured layout and bounded repair feedback; invalid maps never reach the API', async t => {
  let received, calls = 0;
  const { post } = await app(t, async (url, options) => {
    calls++; received = JSON.parse(options.body); return helperResponse(drawingPlan);
  });
  const inkMap = Array(20).fill('.'.repeat(20)); inkMap[5] = '.....###............';
  const feedback = { previousPlan: drawingPlan, reason: 'overlap', feedback: 'The runners overlap the body; separate them vertically.' };
  const repair = { ...feedback, candidate: snapshotImage };
  const latestRequest = 'Put it under the tree.';
  assert.equal((await post('/api/draw', { ...canvasContext, snapshot: true, pointer: null, inkMap, repair, latestRequest })).status, 200);
  const { content } = received.input.find(item => item.role === 'user');
  const context = JSON.parse(content[0].text);
  assert.equal(context.layout.measured, true);
  assert.deepEqual(context.layout.occupiedRegions, [{ x: 250, y: 250, width: 150, height: 50 }]);
  assert.deepEqual(context.repair, feedback);
  assert.equal(context.latestRequest, latestRequest);
  assert.equal(context.conversation, canvasContext.conversation);
  assert.deepEqual(content.filter(item => item.type === 'input_image').map(item => item.image_url), [canvasContext.image, snapshotImage]);
  for (const changes of [{ inkMap: ['bad'] }, { latestRequest: 'x'.repeat(1001) }, { repair: { ...repair, feedback: 'x'.repeat(501) } },
    { repair: { ...repair, reason: 'approved' } }, { repair: { ...repair, candidate: 'invalid' } },
    { repair: { ...repair, previousPlan: { ...drawingPlan, action: 'convert' } } }]) {
    assert.equal((await post('/api/draw', { ...drawPayload, ...changes })).status, 400);
  }
  assert.equal(calls, 1);
});

test('truncated drawing output has a specific diagnosis and is not executed', async t => {
  const { post } = await app(t, async () => Response.json({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] }));
  const response = await post('/api/draw', drawPayload);
  assert.equal(response.status, 502);
  assert.equal((await response.json()).code, 'drawing_incomplete');
});

test('helper can request a photo or decline an unclear request without returning strokes', async t => {
  for (const action of ['convert', 'none', 'cancel', 'undo']) {
    const plan = { action, message: 'The latest request', strokes: [] };
    const { post } = await app(t, async () => helperResponse(plan));
    const response = await post('/api/draw', drawPayload); assert.equal(response.status, 200); assert.deepEqual(await response.json(), plan);
  }
});

test('invalid delegated actions and coordinates are rejected before any drawing can execute', async t => {
  const invalid = [
    { ...drawingPlan, action: 'execute_code' }, { ...drawingPlan, action: 'convert' },
    { ...drawingPlan, strokes: [null] },
    { ...drawingPlan, strokes: [{ ...drawingPlan.strokes[0], points: [{ x: -1, y: 5 }, { x: 1, y: 5 }] }] },
    { ...drawingPlan, strokes: Array(33).fill(drawingPlan.strokes[0]) },
  ];
  for (const plan of invalid) {
    const { post } = await app(t, async () => helperResponse(plan));
    assert.equal((await post('/api/draw', drawPayload)).status, 502);
  }
});

test('drawing endpoint checks input and rejects overlapping paid requests', async t => {
  let complete, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const { post } = await app(t, async () => { entered(); return new Promise(resolve => { complete = () => resolve(helperResponse(drawingPlan)); }); });
  assert.equal((await post('/api/draw', drawPayload, { 'X-Sketchbook-Token': 'bad' })).status, 403);
  assert.equal((await post('/api/draw', { ...drawPayload, pointer: {x: 1001, y: 5} })).status, 400);
  const first = post('/api/draw', drawPayload); await started;
  assert.equal((await post('/api/draw', drawPayload)).status, 429);
  assert.equal((await post('/api/convert', payload)).status, 429);
  complete(); assert.equal((await first).status, 200);
});

async function app(t, fetchImpl, overrides = {}) {
  const server = createApp({ getConfig: () => ({ ...config, ...overrides }), fetchImpl });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const setup = await fetch(`${origin}/api/config`).then(r => r.json());
  const post = (path, body, headers = {}) => fetch(`${origin}${path}`, { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Sketchbook-Token': setup.csrfToken, ...headers }, body: JSON.stringify(body) });
  return { origin, setup, post };
}

test('local config and static routes cannot expose the API key or .env', async t => {
  const { origin, setup } = await app(t, () => { throw Error('unexpected call'); });
  assert.equal(setup.configured, true); assert.ok(!JSON.stringify(setup).includes(config.apiKey));
  for (const path of ['/.env', '/lib/config.mjs', '/%2e%2e/.env']) assert.equal((await fetch(origin + path)).status, 404);
  const response = await fetch(origin); assert.equal(response.status, 200);
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('cross-origin, forged host and missing anti-forgery token are rejected before paid calls', async t => {
  let calls = 0; const { origin, post } = await app(t, () => { calls++; });
  assert.equal((await post('/api/convert', payload, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await post('/api/convert', payload, { 'X-Sketchbook-Token': 'bad' })).status, 403);
  const hostileHostStatus = await new Promise((resolve, reject) => {
    const request = httpRequest(origin + '/api/config', { headers: { Host: 'evil.example' } }, response => { response.resume(); resolve(response.statusCode); });
    request.on('error', reject); request.end();
  });
  assert.equal(hostileHostStatus, 403);
  assert.equal(calls, 0);
});

test('canvas limits prevent invalid submissions', async t => {
  let calls = 0; const { post } = await app(t, () => { calls++; });
  assert.equal((await post('/api/convert', { ...payload, image: 'https://example.com/image.png' })).status, 400);
  assert.equal((await post('/api/convert', { ...payload, notes: 'x'.repeat(2001) })).status, 400);
  assert.equal((await post('/api/session', { adultTest: true, sdp: 'invalid' })).status, 400);
  assert.equal(calls, 0);
});

test('missing credentials return actionable setup information without contacting OpenAI', async t => {
  let calls = 0; const { post } = await app(t, () => { calls++; }, { apiKey: '' });
  const response = await post('/api/convert', payload); assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'key_missing'); assert.equal(calls, 0);
});

test('conversion checks the generated image before returning it', async t => {
  let received, checked;
  const { post } = await app(t, async (url, options) => {
    if (url.endsWith('/responses')) {
      checked = JSON.parse(options.body);
      return visualResponse('judge_child_safe_picture', { verdict: 'safe' });
    }
    received = { url, ...JSON.parse(options.body), authorization: options.headers.Authorization };
    return Response.json({ data: [{ b64_json: snapshotImage.slice(22) }] });
  });
  const response = await post('/api/convert', payload); assert.equal(response.status, 200);
  assert.equal(received.url, 'https://api.openai.com/v1/images/edits');
  assert.equal(received.model, 'gpt-image-2'); assert.equal(received.images[0].image_url, image);
  assert.match(received.prompt, /Golden runners/); assert.match(received.prompt, /A red sleigh please/);
  assert.match(received.prompt, /Interpret ambiguous marks in the friendliest plausible way/);
  assert.equal(received.moderation, 'auto'); assert.equal(received.n, 1);
  assert.equal(received.input_fidelity, undefined);
  assert.equal(checked.store, false);
  const submitted = checked.input.find(item => item.role === 'user').content;
  assert.equal(submitted[1].image_url, snapshotImage);
  assert.ok(!submitted[0].text.includes(payload.conversation));
  assert.equal((await response.json()).image, snapshotImage);
});

test('conversion withholds unsuitable, uncertain and unavailable results', async t => {
  for (const [check, status, code] of [
    [() => visualResponse('judge_child_safe_picture', { verdict: 'unsuitable' }), 422, 'moderation_blocked'],
    [() => visualResponse('judge_child_safe_picture', { verdict: 'unsure' }), 503, 'picture_safety_unavailable'],
    [() => visualResponse('judge_child_safe_picture', { verdict: true }), 503, 'picture_safety_unavailable'],
    [() => { throw new Error('checker offline'); }, 503, 'picture_safety_unavailable'],
    [() => Response.json({ error: { code: 'content_policy_violation' } }, { status: 400 }), 422, 'moderation_blocked'],
  ]) {
    const { post } = await app(t, async url => url.endsWith('/responses') ? check() : Response.json({ data: [{ b64_json: snapshotImage.slice(22) }] }));
    const response = await post('/api/convert', payload);
    assert.equal(response.status, status);
    const body = await response.json();
    assert.equal(body.code, code);
    assert.match(body.error, /Your drawing is still here/);
    assert.equal(body.image, undefined);
  }
});

test('live setup uses GPT-Live WebRTC and returns only connection information', async t => {
  let received;
  const { post } = await app(t, async (url, options) => {
    received = { url, ...JSON.parse(options.body) };
    return Response.json({ session: { id: 'live_test', secret: 'never-return' }, transport: { sdp: 'answer' }, extra: 'private' });
  });
  const response = await post('/api/session', { adultTest: true, sdp: 'v=0\r\n' });
  assert.equal(response.status, 201); assert.equal(received.url, 'https://api.openai.com/v1/live/sessions');
  assert.equal(received.session.model, 'gpt-live-1.1'); assert.equal(received.session.store, false);
  assert.equal(received.transport.type, 'webrtc'); assert.equal(received.session.audio.format, undefined);
  assert.match(received.session.instructions, /You cannot directly see the canvas/);
  assert.match(received.session.instructions, /press Generate image again/);
  assert.equal(received.session.delegation.type, 'client');
  assert.deepEqual(await response.json(), { session: { id: 'live_test' }, transport: { type: 'webrtc', sdp: 'answer' } });
});

test('provider errors are sanitised, including moderation, model access and credit failures', async t => {
  for (const [upstream, code, expected, appCode] of [[401, 'invalid_api_key', 503, 'key_invalid'], [404, 'model_not_found', 503, 'model_access'], [429, 'insufficient_quota', 429, 'usage_limit'], [400, 'moderation_blocked', 422, 'moderation_blocked']]) {
    const { post } = await app(t, async () => Response.json({ error: { code, message: config.apiKey } }, { status: upstream }));
    const response = await post('/api/convert', payload); assert.equal(response.status, expected);
    const body = await response.json(); assert.equal(body.code, appCode); assert.ok(!JSON.stringify(body).includes(config.apiKey));
  }
});

test('credit exhaustion, spending limits and temporary rate limits retain distinct diagnostic codes with child-facing messages', async t => {
  for (const [code, type, expectedCode, message] of [
    ['credit_balance_exhausted', 'insufficient_quota', 'credit_balance_exhausted', /needs a break/],
    ['project_spend_limit_exceeded', 'insufficient_quota', 'spend_limit', /needs a break/],
    ['organization_spend_limit_exceeded', 'insufficient_quota', 'spend_limit', /needs a break/],
    ['organization_usage_limit_exceeded', 'insufficient_quota', 'usage_limit', /needs a break/],
    ['rate_limit_exceeded', 'rate_limit_error', 'rate_limit', /wait a little/],
    ['slow_down', 'rate_limit_error', 'rate_limit', /wait a little/],
    [null, 'insufficient_quota', 'usage_limit', /needs a break/],
    [null, null, 'usage_limit', /needs a break/],
  ]) {
    const { post } = await app(t, async () => Response.json({ error: { code, type, message: config.apiKey } }, { status: 429 }));
    const response = await post('/api/convert', payload);
    assert.equal(response.status, 429);
    const body = await response.json();
    assert.equal(body.code, expectedCode);
    assert.match(body.error, message);
    assert.ok(!JSON.stringify(body).includes(config.apiKey));
  }
});

test('a second conversion is refused while the first is in progress', async t => {
  let complete, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const { post } = await app(t, async url => {
    if (url.endsWith('/images/edits')) return Response.json({ data: [{ b64_json: snapshotImage.slice(22) }] });
    entered();
    return new Promise(resolve => { complete = () => resolve(visualResponse('judge_child_safe_picture', { verdict: 'safe' })); });
  });
  const first = post('/api/convert', payload); await started;
  assert.equal((await post('/api/convert', payload)).status, 429);
  complete(); assert.equal((await first).status, 200);
});

test('network failures and malformed provider results do not report success', async t => {
  for (const responder of [async () => { throw Error('network'); }, async () => Response.json({ data: [] })]) {
    const { post } = await app(t, responder); const response = await post('/api/convert', payload);
    assert.equal(response.status, 502); assert.match((await response.json()).error, /drawing is safe/i);
  }
});
