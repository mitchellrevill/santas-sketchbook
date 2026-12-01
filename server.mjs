import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readConfig } from './lib/config.mjs';
import { AppError, createOpenAI } from './lib/openai.mjs';
import { reviewReasons, validateScene } from './lib/scene.mjs';
import { createCodex } from './lib/codex.mjs';
import { validateDrawingPlan } from './lib/drawing-agent.mjs';
import { createGallery, galleryPng, pictureIdPattern, pictureName } from './lib/gallery.mjs';
import { requireChildSafeImage } from './lib/image-safety.mjs';

const publicRoot = new URL('./public/', import.meta.url);
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
  ['/gallery.js', ['gallery.js', 'text/javascript; charset=utf-8']],
  ...['app', 'drawing', 'voice', 'snow'].map(name => [`/${name}.js`, [`${name}.js`, 'text/javascript; charset=utf-8']]),
]);

async function readJson(request, limit) {
  if (!request.headers['content-type']?.startsWith('application/json')) throw new AppError(415, 'Send JSON.');
  const chunks = []; let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > limit) throw new AppError(413, 'That picture is too large. Try a smaller one.');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  }
  catch { throw new AppError(400, 'The request could not be read.'); }
}

function validPng(image, snapshot = false) {
  if (typeof image !== 'string' || image.length > 9_000_000 || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(image)) return false;
  const bytes = Buffer.from(image.slice(22), 'base64');
  if (bytes.length <= 24 || !bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
    || bytes.toString('ascii',12,16) !== 'IHDR') return false;
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  return snapshot ? width >= 1 && height >= 1 && width <= 1024 && height <= 1024 : width === 1536 && height === 1024;
}

function validatePreview(image, preview) {
  if (!validPng(preview, true)) throw new AppError(400, 'Invalid drawing preview.');
  const original = Buffer.from(image.slice(22), 'base64');
  const candidate = Buffer.from(preview.slice(22), 'base64');
  if (!original.subarray(16, 24).equals(candidate.subarray(16, 24))) throw new AppError(400, 'The drawing preview dimensions do not match.');
}

function validateCanvasContext(body, requireRevision = false) {
  if (!body.viewport || !['width', 'height'].every(axis => Number.isInteger(body.viewport[axis]) && body.viewport[axis] > 0 && body.viewport[axis] <= 8192)) throw new AppError(400, 'Invalid drawing page dimensions.');
  const exclusions = body.exclusions ?? [];
  if (!Array.isArray(exclusions) || exclusions.length > 12 || exclusions.some(rect => !rect
    || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(rect[key]) && rect[key] >= 0 && rect[key] <= 1000)
    || rect.width === 0 || rect.height === 0 || rect.x + rect.width > 1000.01 || rect.y + rect.height > 1000.01)) throw new AppError(400, 'Invalid control locations.');
  if (typeof body.conversation !== 'string' || body.conversation.length > 12000) throw new AppError(400, 'The conversation is too long.');
  if (body.latestRequest !== undefined && (typeof body.latestRequest !== 'string' || !body.latestRequest.trim()
    || body.latestRequest.length > 1000)) throw new AppError(400, 'Invalid latest drawing request.');
  if (requireRevision && (!Number.isSafeInteger(body.revision) || body.revision < 0 || body.revision > 1_000_000_000)) throw new AppError(400, 'Invalid canvas revision.');
  if (body.suggestionAllowed !== undefined && typeof body.suggestionAllowed !== 'boolean') throw new AppError(400, 'Invalid suggestion preference.');
  if (body.inkMap !== undefined && (!Array.isArray(body.inkMap) || body.inkMap.length !== 20
    || body.inkMap.some(row => typeof row !== 'string' || !/^[.#]{20}$/.test(row)))) throw new AppError(400, 'Invalid canvas coordinate map.');
  if (body.repair != null) {
    const { feedback, reason, candidate } = body.repair;
    if (typeof feedback !== 'string' || !feedback.trim() || feedback.length > 500
      || (reason !== undefined && (!reviewReasons.includes(reason) || reason === 'approved'))) throw new AppError(400, 'Invalid drawing feedback.');
    try {
      const previousPlan = validateDrawingPlan(body.repair.previousPlan);
      if (!['draw', 'erase'].includes(previousPlan.action)) throw new Error('Expected a drawing.');
      body.repair = { previousPlan, feedback, reason, candidate };
    } catch { throw new AppError(400, 'Invalid previous drawing plan.'); }
  }
  if (body.scene != null) {
    try { body.scene = validateScene(body.scene); }
    catch { throw new AppError(400, 'Invalid scene observations.'); }
  }
  if (body.snapshot === true || requireRevision) {
    if (!validPng(body.image, true)) throw new AppError(400, 'Invalid canvas snapshot.');
    const bytes = Buffer.from(body.image.slice(22), 'base64');
    const scale = Math.min(1024 / body.viewport.width, 1024 / body.viewport.height, 1);
    if (Math.abs(bytes.readUInt32BE(16) - Math.round(body.viewport.width * scale)) > 1
      || Math.abs(bytes.readUInt32BE(20) - Math.round(body.viewport.height * scale)) > 1) throw new AppError(400, 'The snapshot does not match the drawing page.');
  }
}

export function createApp({ getConfig = readConfig, fetchImpl = fetch, codexFactory = createCodex,
  publicOrigin, csrfToken = randomBytes(32).toString('hex'), sitePasscode, galleryDirectory } = {}) {
  const hostedUrl = publicOrigin ? new URL(publicOrigin) : null;
  if (hostedUrl && (hostedUrl.protocol !== 'https:' || hostedUrl.origin !== publicOrigin)) {
    throw new Error('PUBLIC_ORIGIN must be an HTTPS origin without a trailing slash.');
  }
  const token = Buffer.from(csrfToken);
  const gallery = galleryDirectory ? createGallery(galleryDirectory) : null;
  const digest = value => createHash('sha256').update(value).digest();
  const siteCredential = sitePasscode ? digest(Buffer.from(`santa:${sitePasscode}`).toString('base64')) : null;
  const loginWindow = 5 * 60_000;
  const failedLoginLimit = 10;
  let loginWindowEnds = 0, failedLogins = 0;
  let codex;
  const codexProvider = config => codex ||= codexFactory(config);
  let conversionBusy = false, drawingBusy = false, sessionBusy = false, visionBusy = false;
  let lastConversion = 0, lastSession = 0, lastAssessment = 0;
  const server = createServer(async (request, response) => {
    let requestId;
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Permissions-Policy', 'camera=(), microphone=(self)');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    const json = (status, body) => {
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(body));
    };
    try {
      const port = server.address()?.port;
      const host = request.headers.host;
      const allowedHosts = hostedUrl ? [hostedUrl.host] : [`localhost:${port}`, `127.0.0.1:${port}`];
      if (!allowedHosts.includes(host)) throw new AppError(403, 'Unexpected request host.');
      const origin = hostedUrl?.origin ?? `http://${host}`;
      const url = new URL(request.url, origin);
      const { pathname } = url;
      const picturePage = /^\/pictures\/([a-f0-9]{64})$/.exec(pathname);
      const pictureAsset = /^\/api\/pictures\/([a-f0-9]{64})(\.png)?$/.exec(pathname);
      const publicRead = request.method === 'GET' && (picturePage || pictureAsset
        || ['/gallery', '/api/pictures', '/gallery.js', '/app.css'].includes(pathname));
      if (siteCredential && !publicRead) {
        const now = Date.now();
        if (now >= loginWindowEnds) { loginWindowEnds = now + loginWindow; failedLogins = 0; }
        if (failedLogins >= failedLoginLimit) {
          response.setHeader('Retry-After', Math.ceil((loginWindowEnds - now) / 1000));
          throw new AppError(429, 'Too many failed sign-in attempts. Try again shortly.');
        }
        const authorization = request.headers.authorization;
        const supplied = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(authorization ?? '')?.[1];
        if (!supplied || !timingSafeEqual(digest(supplied), siteCredential)) {
          if (authorization) failedLogins++;
          response.setHeader('WWW-Authenticate', 'Basic realm="Santa Sketchbook", charset="UTF-8"');
          throw new AppError(401, 'Enter the sketchbook username and passcode.');
        }
      }
      if (publicRead && (picturePage || pictureAsset || pathname === '/gallery' || pathname === '/api/pictures')) {
        if (!gallery) throw new AppError(404, 'The gallery is unavailable.');
        if (pathname === '/api/pictures') {
          const after = url.searchParams.get('after');
          if (after !== null && !pictureIdPattern.test(after)) throw new AppError(400, 'Invalid gallery page.');
          json(200, await gallery.list(after)); return;
        }
        if (pictureAsset) {
          const [, id, extension] = pictureAsset;
          if (!extension) { json(200, { name: await gallery.name(id) }); return; }
          const image = await gallery.read(id);
          response.writeHead(200, { 'Content-Type': 'image/png' }); response.end(image); return;
        }
        const page = await readFile(new URL('gallery.html', publicRoot));
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(page); return;
      }
      if (request.method === 'GET' && staticFiles.has(pathname)) {
        const [name, type] = staticFiles.get(pathname);
        const file = await readFile(new URL(name, publicRoot));
        response.writeHead(200, { 'Content-Type': type }); response.end(file); return;
      }
      if (request.method === 'GET' && pathname === '/api/config') {
        const config = getConfig();
        const demo = config.backend === 'codex';
        if (demo) await codexProvider(config).status();
        const voiceConfigured = config.backend === 'foundry'
          ? Boolean(config.foundryEndpoint && config.liveModel) : Boolean(config.apiKey);
        const configured = config.backend === 'foundry'
          ? Boolean(config.foundryEndpoint && (config.liveModel || config.drawingModel)) : demo || voiceConfigured;
        const imageConfigured = config.backend === 'foundry'
          ? Boolean(config.foundryEndpoint && config.imageDeployment && config.drawingModel) : demo || Boolean(config.apiKey);
        json(200, { configured, voiceConfigured, imageConfigured, galleryConfigured: Boolean(gallery), csrfToken,
          backend: config.backend ?? 'openai', liveModel: config.liveModel,
          imageModel: demo ? 'Codex native image generation' : config.imageModel,
          drawingModel: config.drawingModel ?? 'gpt-6.1-terra' }); return;
      }
      if (request.method !== 'POST' || !['/api/session', '/api/convert', '/api/draw', '/api/assess', '/api/review', '/api/pictures'].includes(pathname)) throw new AppError(404, 'Not found.');
      if (request.headers.origin !== origin) throw new AppError(403, 'Unexpected request origin.');
      const supplied = Buffer.from(request.headers['x-sketchbook-token'] || '');
      if (supplied.length !== token.length || !timingSafeEqual(supplied, token)) throw new AppError(403, 'Reload the page and try again.');
      requestId = randomUUID();
      const started = performance.now();
      response.setHeader('X-Sketchbook-Request-Id', requestId);
      const logRequest = (event, fields = {}) => console.info('Sketchbook:', JSON.stringify({
        event, requestId, route: pathname, ...fields,
      }));
      logRequest('request.started');
      response.once('finish', () => logRequest('request.finished', {
        status: response.statusCode, ms: Math.round(performance.now() - started),
      }));
      response.once('close', () => {
        if (!response.writableFinished) logRequest('request.disconnected', { ms: Math.round(performance.now() - started) });
      });
      const canvasPair = pathname === '/api/review' || pathname === '/api/draw';
      const body = await readJson(request, pathname === '/api/session' ? 70_000 : canvasPair ? 18_100_000 : 9_100_000);
      if (pathname === '/api/pictures') {
        if (!gallery) throw new AppError(404, 'The gallery is unavailable. You can still download your picture.');
        if (!validPng(body.image)) throw new AppError(400, 'Please submit a picture from the drawing canvas.');
        const name = pictureName(body.name);
        const { age } = body;
        if (age !== undefined && (!Number.isInteger(age) || age < 0 || age > 120)) {
          throw new AppError(400, 'Enter an age from 0 to 120.', 'picture_age_invalid');
        }
        const email = body.emailRequested === true && typeof body.email === 'string' ? body.email.trim() : undefined;
        if (body.emailRequested === true && (!email || email.length > 254 || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email))) {
          throw new AppError(400, 'Enter a valid email address.', 'picture_email_invalid');
        }
        const id = await gallery.save(galleryPng(Buffer.from(body.image.slice(22), 'base64'), name));
        const url = `/pictures/${id}`;
        if (age !== undefined || email) {
          try { await gallery.recordSubmission({ pictureId: id, pictureUrl: new URL(url, origin).href, age, email }); }
          catch { throw new AppError(503, 'Your picture is saved, but your details could not be saved. Try again.', 'picture_details_unavailable'); }
        }
        json(200, { url }); return;
      }
      const config = getConfig();
      const provider = config.backend === 'codex' && pathname !== '/api/session'
        ? codexProvider(config) : createOpenAI(config, fetchImpl, undefined, logRequest);
      if (pathname === '/api/session') {
        if (typeof body.sdp !== 'string' || body.sdp.length > 65_536 || !body.sdp.startsWith('v=0')) throw new AppError(400, 'A valid microphone connection offer is required.');
        if (sessionBusy || Date.now() - lastSession < 10_000) throw new AppError(429, 'Please wait a moment before starting another conversation.', 'voice_start_busy');
        sessionBusy = true;
        try {
          const result = await provider.session(body.sdp);
          if (!result.session?.id || !result.transport?.sdp) throw new AppError(502, 'OpenAI did not return a voice connection.');
          lastSession = Date.now();
          json(201, { session: { id: result.session.id }, transport: { type: 'webrtc', sdp: result.transport.sdp } });
        } finally { sessionBusy = false; }
      } else if (pathname === '/api/assess' || pathname === '/api/review') {
        validateCanvasContext(body, true);
        if (pathname === '/api/review') validatePreview(body.image, body.candidate);
        if (visionBusy || conversionBusy || drawingBusy) throw new AppError(429, 'The picture helper is busy. Keep drawing and try again later.', 'picture_check_busy');
        if (pathname === '/api/assess' && Date.now() - lastAssessment < 5000) throw new AppError(429, 'Please leave a little time between picture checks.', 'assessment_cooldown');
        visionBusy = true;
        if (pathname === '/api/assess') lastAssessment = Date.now();
        try { json(200, pathname === '/api/assess' ? await provider.assess(body) : await provider.review(body)); }
        finally { visionBusy = false; }
      } else if (pathname === '/api/draw') {
        if (!validPng(body.image, body.snapshot === true) || typeof body.conversation !== 'string' || !body.conversation.trim()) throw new AppError(400, 'A drawing and a clear drawing request are required.');
        validateCanvasContext(body);
        if (body.repair?.candidate !== undefined) validatePreview(body.image, body.repair.candidate);
        if (body.pointer !== null && (!body.pointer || !['x','y'].every(axis => Number.isFinite(body.pointer[axis]) && body.pointer[axis] >= 0 && body.pointer[axis] <= 1000))) throw new AppError(400, 'Invalid drawing location.');
        if (drawingBusy || conversionBusy) throw new AppError(429, 'The page is already being updated. Please wait a moment.', 'drawing_busy');
        drawingBusy = true;
        try { json(200, await provider.draw(body)); }
        finally { drawingBusy = false; }
      } else {
        if (!validPng(body.image)) throw new AppError(400, 'Please submit a picture from the drawing canvas.');
        if (typeof body.notes !== 'string' || body.notes.length > 2000 || typeof body.conversation !== 'string' || body.conversation.length > 12000) throw new AppError(400, 'The idea notes are too long.');
        if (config.backend === 'foundry' && config.imageDeployment && !config.drawingModel) {
          throw new AppError(503, 'We couldn’t check a new picture right now. Your drawing is still here.', 'picture_safety_unavailable');
        }
        if (conversionBusy || drawingBusy || Date.now() - lastConversion < 5000) throw new AppError(429, 'One picture at a time. Please wait a moment.', 'image_edit_busy');
        conversionBusy = true;
        try {
          const { image } = await provider.convert(body.image, body.notes, body.conversation);
          try { await requireChildSafeImage(provider.checkImage, image); }
          finally { lastConversion = Date.now(); }
          json(200, { image });
        } finally { conversionBusy = false; }
      }
    } catch (error) {
      if (!response.headersSent && !response.destroyed) json(error instanceof AppError ? error.status : 500, {
        error: error instanceof AppError ? error.message : 'Something went wrong. Your drawing is safe.',
        code: error instanceof AppError ? error.code : 'internal_error',
      });
      // Never log bodies, transcripts, pictures or raw provider errors.
      if (requestId) console.warn('Request failed:', JSON.stringify({
        requestId, status: error instanceof AppError ? error.status : 500,
        code: error instanceof AppError ? error.code : 'internal_error',
      }));
    }
  });
  server.requestTimeout = 30_000; server.headersTimeout = 10_000;
  server.on('close', () => codex?.close());
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = readConfig();
  if (!Number.isInteger(config.port) || config.port < 1024 || config.port > 65535) throw new Error('Invalid PORT.');
  const publicOrigin = process.env.PUBLIC_ORIGIN;
  const csrfToken = process.env.SKETCHBOOK_CSRF_TOKEN || undefined;
  const sitePasscode = process.env.SKETCHBOOK_SITE_PASSCODE;
  const galleryDirectory = process.env.SKETCHBOOK_GALLERY_DIRECTORY ||
    (publicOrigin ? undefined : fileURLToPath(new URL('./artifacts/gallery', import.meta.url)));
  if (publicOrigin && config.backend === 'foundry' && !sitePasscode) throw new Error('Hosted Foundry requires SKETCHBOOK_SITE_PASSCODE.');
  createApp({ publicOrigin, csrfToken, sitePasscode, galleryDirectory }).listen(config.port, publicOrigin ? '0.0.0.0' : '127.0.0.1', () => {
    console.log(`Santa's Sketchbook: ${publicOrigin ?? `http://localhost:${config.port}`}`);
    if (config.backend === 'codex') console.log('Codex demo: helper and images use the existing ChatGPT login. Voice still uses the OpenAI API.');
    if (config.backend === 'foundry') console.log('Foundry mode: uses Azure CLI sign-in locally and managed identity in Azure.');
    else console.log(config.apiKey ? 'OpenAI key configured; model access needs a live check.' : 'Drawing ready. Connect OpenAI using setup.ps1 to enable AI.');
  });
}
