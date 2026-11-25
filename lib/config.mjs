import { readFileSync } from 'node:fs';

// Re-read this project's local .env so secure setup needs no restart.
export function readConfig() {
  const local = {};
  try {
    for (const line of readFileSync(new URL('../.env', import.meta.url), 'utf8').split(/\r?\n/)) {
      const match = line.match(/^([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (match) local[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const get = name => process.env[name] || local[name] || '';
  const backend = get('AI_BACKEND') || 'openai';
  if (!['openai', 'codex', 'foundry'].includes(backend)) throw new Error('AI_BACKEND must be openai, codex or foundry.');
  const foundry = backend === 'foundry';
  const endpoint = foundry && get('AZURE_OPENAI_ENDPOINT') ? new URL(get('AZURE_OPENAI_ENDPOINT')) : null;
  if (endpoint && (endpoint.protocol !== 'https:' || !endpoint.hostname.endsWith('.openai.azure.com')
    || endpoint.href !== `${endpoint.origin}/` || endpoint.port)) {
    throw new Error('AZURE_OPENAI_ENDPOINT must be the HTTPS Azure OpenAI resource origin.');
  }
  const imageDeployment = foundry ? get('AZURE_OPENAI_IMAGE_DEPLOYMENT') : '';
  return { apiKey: get('OPENAI_API_KEY'), organisation: get('OPENAI_ORG_ID'),
    project: get('OPENAI_PROJECT_ID'), port: Number(get('PORT') || 3017),
    backend, codexExecutable: get('CODEX_BIN') || 'codex',
    foundryEndpoint: endpoint?.origin,
    liveModel: foundry ? get('AZURE_OPENAI_LIVE_DEPLOYMENT') : 'gpt-live-1.1',
    imageDeployment, imageModel: imageDeployment || 'gpt-image-2',
    drawingModel: foundry ? get('AZURE_OPENAI_DRAWING_DEPLOYMENT') : 'gpt-6.1-terra' };
}
