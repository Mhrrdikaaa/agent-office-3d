#!/usr/bin/env node
// Agent Office 3D — OpenCode integration bridge (Jalur B: official adapter feed).
//
// Reads the OpenCode v2 event stream (GET /api/event, SSE), whitelists each event
// into a small provider payload, enriches it with the session context observed
// so far (parent session, cwd, model, tool name), and POSTs it to the local
// Agent Office service (POST /api/events/opencode). The server-side adapter
// (server/adapters/opencode) re-validates everything and maps it to
// NormalizedEvents. Rules mirror the Claude Code hook
// (integrations/claude-code/hook.mjs): whitelist only, never forward prompt
// text, tool inputs/outputs, assistant messages, permission resources/messages
// or raw error text, and never crash — the bridge reconnects every few seconds
// while OpenCode is not running yet.
//
// Config (environment):
//   OPENCODE_URL               default http://localhost:4096 (trailing slash ok;
//                              userinfo basic auth in the URL is honored)
//   OPENCODE_SERVER_PASSWORD   optional password printed by `opencode serve`
//                              (sent as HTTP Basic user "opencode"; never logged)
//   AGENT_OFFICE_PORT          optional port override for the local service
// Token for Agent Office is read (never printed) from
// $AGENT_OFFICE_HOME/config.json or ~/.agent-office-3d/config.json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PROVIDER = 'opencode';
const TOKEN_HEADER = 'x-agent-office-token';
const DEFAULT_OPENCODE_URL = 'http://localhost:4096';
const RETRY_MS = 3000;
const RETRY_MAX_MS = 10000;
const POST_TIMEOUT_MS = 1500;

const RE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const RE_TOOL = /^[A-Za-z0-9_.:-]{1,128}$/;
const RE_CATEGORY = /^[a-z_]{1,40}$/;
// eslint-disable-next-line no-control-regex
const RE_UNSAFE = /[\u0000-\u001f\u007f-\u009f\u202A-\u202E\u2066-\u2069]/g;

function log(...args) {
  console.error('[opencode-bridge]', ...args);
}

/** Strip unsafe chars, collapse whitespace, truncate to max code points. */
export function cleanString(v, max) {
  if (typeof v !== 'string') return undefined;
  const s = v.replace(RE_UNSAFE, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return undefined;
  const chars = Array.from(s);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : s;
}

/** Keep ids the adapter accepts; sanitize anything else deterministically. */
export function cleanId(v) {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  if (RE_ID.test(t)) return t;
  const cleaned = t.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128).replace(/^_+|_+$/g, '');
  return cleaned || undefined;
}

/** Tool names: adapter accepts /^[A-Za-z0-9_.:-]{1,128}$/ only. */
export function cleanToolName(v) {
  if (typeof v !== 'string') return undefined;
  if (RE_TOOL.test(v)) return v;
  const cleaned = v.trim().replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 128).replace(/^_+|_+$/g, '');
  return cleaned || undefined;
}

function cleanCategory(v) {
  return typeof v === 'string' && RE_CATEGORY.test(v) ? v : undefined;
}

function asObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

const KNOWN_ERROR_KINDS = new Set([
  'rate_limit', 'authentication_failed', 'billing_error', 'server_error',
  'timeout', 'permission', 'not_found', 'invalid_input', 'interrupted', 'other',
]);

/**
 * Bucket an OpenCode error locally. Only `type`/`status`/a bounded slice of the
 * message are inspected here; the raw message/response is never forwarded.
 */
export function classifyError(err) {
  const o = asObject(err);
  const type = typeof o.type === 'string' ? o.type : '';
  const message = typeof err === 'string' ? err : typeof o.message === 'string' ? o.message : '';
  const status = typeof o.status === 'number' ? o.status : undefined;
  const text = `${type} ${message}`.slice(0, 4000);
  if (/interrupt|aborted|cancell?ed by (the )?user|user (cancell?ed|aborted)/i.test(text)) {
    return { errorKind: 'interrupted', isInterrupt: true };
  }
  const direct = cleanCategory(type);
  if (direct && KNOWN_ERROR_KINDS.has(direct)) return { errorKind: direct };
  if (status === 429 || /rate.?limit|too many requests/i.test(text)) return { errorKind: 'rate_limit' };
  if (status === 401 || /authentication_failed|invalid api key|unauthorized/i.test(text)) {
    return { errorKind: 'authentication_failed' };
  }
  if (/billing|payment required|insufficient credit/i.test(text)) return { errorKind: 'billing_error' };
  if (status === 403 || /permission|forbidden|access denied|EPERM|EACCES/i.test(text)) {
    return { errorKind: 'permission' };
  }
  if (status === 404 || /not found|does not exist|no such file|ENOENT/i.test(text)) {
    return { errorKind: 'not_found' };
  }
  if (/timed? ?out|timeout|ETIMEDOUT|deadline exceeded/i.test(text)) return { errorKind: 'timeout' };
  if ((typeof status === 'number' && status >= 500) || /server error|overloaded|bad gateway|service unavailable/i.test(text)) {
    return { errorKind: 'server_error' };
  }
  if (/invalid|validation|malformed|required parameter|parse error/i.test(text)) {
    return { errorKind: 'invalid_input' };
  }
  return { errorKind: 'other' };
}

function loadAgentConfig() {
  const candidates = [];
  const home = process.env.AGENT_OFFICE_HOME;
  if (home && home.trim()) candidates.push(path.join(path.resolve(home), 'config.json'));
  else candidates.push(path.join(os.homedir(), '.agent-office-3d', 'config.json'));
  for (const file of candidates) {
    try {
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      if (!cfg || typeof cfg !== 'object' || typeof cfg.token !== 'string') continue;
      if (!/^[a-f0-9]{32,128}$/.test(cfg.token)) continue;
      let port = Number.isInteger(cfg.port) && cfg.port > 0 && cfg.port < 65536 ? cfg.port : 4317;
      const envPort = Number(process.env.AGENT_OFFICE_PORT);
      if (Number.isInteger(envPort) && envPort > 0 && envPort < 65536) port = envPort;
      return { token: cfg.token, port };
    } catch {
      // try the next candidate / report missing config at POST time
    }
  }
  return null;
}

let missingConfigLogged = false;
async function postToOffice(payload) {
  const cfg = loadAgentConfig();
  if (!cfg) {
    if (!missingConfigLogged) {
      missingConfigLogged = true;
      log('config Agent Office tidak ditemukan (token). Jalankan "npm run setup"/"npm start" sekali, lalu bridge akan lanjut otomatis.');
    }
    return false;
  }
  missingConfigLogged = false;
  try {
    const res = await fetch(`http://127.0.0.1:${cfg.port}/api/events/${PROVIDER}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [TOKEN_HEADER]: cfg.token },
      body: JSON.stringify({ v: 1, source: 'hook', ts: Date.now(), payload }),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    if (res.status !== 202) {
      log(`Agent Office menolak ${payload.type} (HTTP ${res.status})`);
      return false;
    }
    return true;
  } catch {
    log(`Agent Office tidak terjangkau saat mengirim ${payload.type} (service di port config belum jalan?)`);
    return false;
  }
}

/* --------------------------- session context state -------------------------- */

export function createBridgeState() {
  return {
    sessions: new Map(), // sessionID -> {id,parentID,agentType,cwd,model,gone}
    toolCalls: new Map(), // `${sessionID}:${toolID}` -> { toolName }
    permissionRequests: new Map(), // requestID -> { sessionID, toolName }
  };
}

function getSession(state, rawId, data) {
  const id = cleanId(rawId);
  if (!id) return null;
  let info = state.sessions.get(id);
  if (!info) {
    info = { id, parentID: undefined, agentType: undefined, cwd: undefined, model: undefined, gone: false };
    state.sessions.set(id, info);
  }
  const parentID = cleanId(data?.parentID);
  if (parentID) info.parentID = parentID;
  const agent = cleanString(data?.agent, 64);
  if (agent) info.agentType = agent;
  const cwd = cleanString(data?.location?.directory, 1024);
  if (cwd) info.cwd = cwd;
  const modelId = typeof data?.model === 'string' ? data.model : data?.model?.id;
  const model = cleanString(modelId, 100);
  if (model) info.model = model;
  return info;
}

function isChild(info) {
  return Boolean(info.parentID && info.parentID !== info.id);
}

function buildPayload(info, type, extra = {}) {
  const data = { sessionID: info.id };
  if (info.parentID) data.parentID = info.parentID;
  if (isChild(info) && info.agentType) data.agentType = info.agentType;
  if (info.cwd) data.cwd = info.cwd;
  if (info.model) data.model = info.model;
  return { type, data: { ...data, ...extra } };
}

function rememberToolCall(state, sessionID, callID, toolName) {
  if (!callID) return;
  state.toolCalls.set(`${sessionID}:${callID}`, { toolName });
  while (state.toolCalls.size > 500) state.toolCalls.delete(state.toolCalls.keys().next().value);
}

function takeToolCall(state, sessionID, callID) {
  if (!callID) return undefined;
  const key = `${sessionID}:${callID}`;
  const found = state.toolCalls.get(key);
  state.toolCalls.delete(key);
  return found;
}

/**
 * Whitelist one raw OpenCode event into the payload the adapter expects,
 * updating the observed session context along the way. Returns null for
 * events that carry no office signal (content streams, usage, renames,
 * global updates, ...). Content fields are never copied through.
 *
 * @typedef {{type: string, data: Record<string, unknown>}} OpenCodePayload
 * @param {unknown} evt Raw OpenCode SSE event object.
 * @param {ReturnType<typeof createBridgeState>} state
 * @returns {OpenCodePayload | null}
 */
export function sanitizeOpenCodeEvent(evt, state) {
  if (!evt || typeof evt !== 'object') return null;
  const type = typeof evt.type === 'string' ? evt.type : '';
  const data = asObject(evt.data);

  if (type === 'session.step.started') {
    // Only refreshes the cached model/agent context for later payloads.
    if (data.sessionID) getSession(state, data.sessionID, data);
    return null;
  }

  const info = getSession(state, data.sessionID, data);
  if (!info) return null;

  switch (type) {
    case 'session.created':
      info.gone = false;
      return buildPayload(info, type);

    case 'session.execution.started':
      info.gone = false;
      return buildPayload(info, type);

    case 'session.execution.succeeded':
      return buildPayload(info, type);

    case 'session.execution.failed': {
      const { errorKind } = classifyError(data.error);
      return buildPayload(info, type, { errorKind });
    }

    case 'session.execution.interrupted': {
      const reason = cleanCategory(data.reason);
      return reason ? buildPayload(info, type, { reason }) : null;
    }

    case 'session.tool.input.started': {
      const callID = cleanId(data.id);
      const toolName = cleanToolName(data.name);
      rememberToolCall(state, info.id, callID, toolName);
      return buildPayload(info, type, {
        ...(callID ? { id: callID } : {}),
        ...(toolName ? { toolName } : {}),
      });
    }

    case 'session.tool.success': {
      const callID = cleanId(data.id);
      const toolName = takeToolCall(state, info.id, callID)?.toolName || cleanToolName(data.name);
      return buildPayload(info, type, {
        ...(callID ? { id: callID } : {}),
        ...(toolName ? { toolName } : {}),
      });
    }

    case 'session.tool.failed': {
      const callID = cleanId(data.id);
      const toolName = takeToolCall(state, info.id, callID)?.toolName || cleanToolName(data.name);
      const { errorKind, isInterrupt } = classifyError(data.error);
      return buildPayload(info, type, {
        ...(callID ? { id: callID } : {}),
        ...(toolName ? { toolName } : {}),
        errorKind,
        ...(isInterrupt ? { isInterrupt: true } : {}),
      });
    }

    case 'session.compaction.started':
      return buildPayload(info, type);

    case 'session.deleted':
      info.gone = true;
      return buildPayload(info, type);

    case 'permission.asked': {
      const requestID = cleanId(data.id);
      const toolName = cleanToolName(data.action);
      if (requestID) {
        state.permissionRequests.set(requestID, { sessionID: info.id, toolName });
        while (state.permissionRequests.size > 200) {
          state.permissionRequests.delete(state.permissionRequests.keys().next().value);
        }
      }
      // Only the action word may ride along; resources/message/source are dropped.
      return buildPayload(info, type, toolName ? { toolName } : {});
    }

    case 'permission.replied': {
      const reply = data.reply;
      if (reply !== 'once' && reply !== 'always' && reply !== 'reject') return null;
      const requestID = cleanId(data.requestID);
      const pending = requestID ? state.permissionRequests.get(requestID) : undefined;
      if (requestID) state.permissionRequests.delete(requestID);
      const toolName = pending?.sessionID === info.id ? pending.toolName : undefined;
      return buildPayload(info, type, {
        reply,
        ...(toolName ? { toolName } : {}),
      });
    }

    default:
      return null;
  }
}

/**
 * OpenCode stream ended (server stopped / bridge shutting down): tell the
 * office every still-known session is gone, children first so a main
 * SessionEnd does not race its own subagents.
 */
async function disconnectAllSessions(state) {
  const ordered = [...state.sessions.values()]
    .filter((info) => !info.gone)
    .sort((a, b) => Number(isChild(b)) - Number(isChild(a)));
  for (const info of ordered) {
    log(`-> session.deleted session=${info.id.slice(0, 12)} (disconnect)`);
    await postToOffice(buildPayload(info, 'session.deleted'));
    info.gone = true;
  }
}

/* ------------------------------ SSE connection ------------------------------ */

function openCodeEndpoint() {
  const raw = (process.env.OPENCODE_URL || '').trim() || DEFAULT_OPENCODE_URL;
  const url = new URL(raw);
  const password = (process.env.OPENCODE_SERVER_PASSWORD || '').trim();
  if (password && !url.username) {
    url.username = 'opencode';
    url.password = password;
  }
  const urlPassword = password || (url.password ? decodeURIComponent(url.password) : '');
  // Credentials ride only in the Authorization header: fetch rejects a URL that
  // carries userinfo together with an explicit Authorization header.
  url.username = '';
  url.password = '';
  return { url: new URL('/api/event', url), password: urlPassword, origin: url.origin };
}

let shuttingDown = false;
let activeController = null;
let activeReader = null;

async function handleSseChunk(chunk, state) {
  const dataLines = [];
  for (const line of chunk.split(/\r?\n/)) {
    if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
  }
  if (!dataLines.length) return;
  let parsed;
  try {
    parsed = JSON.parse(dataLines.join('\n'));
  } catch {
    log('event SSE tidak valid (diabaikan)');
    return;
  }
  const payload = sanitizeOpenCodeEvent(parsed, state);
  if (!payload) return;
  const tool = payload.data.toolName ? ` tool=${payload.data.toolName}` : '';
  log(`-> ${payload.type} session=${String(payload.data.sessionID).slice(0, 12)}${tool}`);
  await postToOffice(payload);
}

async function readSse(res, state) {
  const reader = res.body.getReader();
  activeReader = reader;
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let match;
      while ((match = /\r?\n\r?\n/.exec(buffer)) !== null) {
        const chunk = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        await handleSseChunk(chunk, state);
        if (shuttingDown) return;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) await handleSseChunk(buffer, state);
  } finally {
    activeReader = null;
    try { reader.releaseLock(); } catch { /* already released */ }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function main() {
  const state = createBridgeState();
  const cfg = loadAgentConfig();
  let endpointInfo;
  try {
    endpointInfo = openCodeEndpoint();
  } catch {
    log(`OPENCODE_URL tidak valid. Contoh: ${DEFAULT_OPENCODE_URL}`);
    process.exitCode = 1;
    return;
  }
  log(`OpenCode stream: ${endpointInfo.origin}/api/event (auth: ${endpointInfo.password ? 'Basic via OPENCODE_SERVER_PASSWORD' : 'none'})`);
  log(`Agent Office ingest: http://127.0.0.1:${cfg?.port ?? 4317}/api/events/${PROVIDER} (OpenCode adapter)`);

  let retryDelayMs = RETRY_MS;
  while (!shuttingDown) {
    const controller = new AbortController();
    activeController = controller;
    try {
      const { url, password } = openCodeEndpoint();
      const headers = { accept: 'text/event-stream' };
      if (password) {
        headers.authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
      }
      const res = await fetch(url, { headers, signal: controller.signal });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      log('terhubung ke stream event OpenCode');
      retryDelayMs = RETRY_MS;
      await readSse(res, state);
      if (!shuttingDown) log('stream event OpenCode berakhir');
    } catch (err) {
      if (!shuttingDown) {
        const code = err?.cause?.code || err?.name || 'error';
        log(`stream OpenCode belum bisa dibaca (${code}); coba lagi dalam ${Math.round(retryDelayMs / 1000)}s`);
      }
    } finally {
      activeController = null;
    }
    await disconnectAllSessions(state);
    if (shuttingDown) break;
    await sleep(retryDelayMs);
    retryDelayMs = Math.min(retryDelayMs * 2, RETRY_MAX_MS);
  }
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  log('berhenti (Ctrl+C); sesi yang dikenal ditandai disconnected di kantor…');
  try { activeController?.abort(); } catch { /* ignore */ }
  try { activeReader?.cancel(); } catch { /* ignore */ }
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  main().catch((err) => {
    log(`gagal: ${err?.name || 'error'}`);
    process.exitCode = 1;
  });
}
