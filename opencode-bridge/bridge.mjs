#!/usr/bin/env node
// Agent Office 3D — OpenCode bridge (Jalur A: tiru payload hook Claude Code).
//
// Reads the OpenCode v2 event stream (GET /api/event, SSE), maps each event to a
// privacy-safe Claude-Code-shaped payload, and POSTs it to the local Agent Office
// service (POST /api/events/claude-code). Design rules mirror the reference hook
// (integrations/claude-code/hook.mjs): whitelist only, never forward prompt text,
// tool inputs/outputs, assistant messages or raw error text, and never crash —
// the bridge reconnects every few seconds while OpenCode is not running yet.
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

const PROVIDER = 'claude-code'; // Jalur A reuses the implemented adapter endpoint.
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
      log(`Agent Office menolak ${payload.hook_event_name} (HTTP ${res.status})`);
      return false;
    }
    return true;
  } catch {
    log(`Agent Office tidak terjangkau saat mengirim ${payload.hook_event_name} (service di port config belum jalan?)`);
    return false;
  }
}

/* ------------------------------- session state ------------------------------ */

const sessions = new Map(); // sessionID -> info
const toolCalls = new Map(); // `${sessionID}:${toolCallID}` -> { toolName }
const permissionRequests = new Map(); // requestID -> { sessionID, toolName }

function isChild(info) {
  return Boolean(info.parentID && info.parentID !== info.id);
}

function getSession(rawId, data) {
  const id = cleanId(rawId);
  if (!id) return null;
  let info = sessions.get(id);
  if (!info) {
    info = {
      id, parentID: undefined, agentType: undefined, cwd: undefined,
      model: undefined, slug: undefined, announced: false, active: false, ended: false,
    };
    sessions.set(id, info);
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
  const slug = cleanString(data?.slug, 80);
  if (slug) info.slug = slug;
  return info;
}

function sessionLabel(info) {
  return info.slug || info.id.slice(0, 12);
}

function buildPayload(info, hookEventName, extra = {}) {
  const payload = {
    hook_event_name: hookEventName,
    session_id: isChild(info) ? info.parentID : info.id,
  };
  if (isChild(info)) {
    payload.agent_id = info.id;
    if (info.agentType) payload.agent_type = info.agentType;
  }
  if (info.cwd) payload.cwd = info.cwd;
  if (info.model) payload.model = info.model;
  return { ...payload, ...extra };
}

async function emit(info, hookEventName, extra = {}) {
  const tool = extra.tool_name ? ` tool=${extra.tool_name}` : '';
  log(`-> ${hookEventName} session=${sessionLabel(info)}${tool}`);
  return postToOffice(buildPayload(info, hookEventName, extra));
}

/** Make sure the office knows this character (SessionStart/SubagentStart). */
async function ensureAnnounced(info) {
  if (info.announced) return;
  info.announced = true;
  info.ended = false;
  await emit(info, isChild(info) ? 'SubagentStart' : 'SessionStart');
}

/** Terminal "done" for one execution: main -> Stop, child -> SubagentStop. */
async function emitDone(info) {
  await ensureAnnounced(info);
  if (isChild(info)) {
    await emit(info, 'SubagentStop');
    info.announced = false;
    info.ended = true;
  } else {
    await emit(info, 'Stop');
  }
  info.active = false;
}

/** Terminal "gone": main -> SessionEnd, child -> SubagentStop. */
async function emitGone(info) {
  if (!info.announced) return;
  if (isChild(info)) await emit(info, 'SubagentStop');
  else await emit(info, 'SessionEnd');
  info.announced = false;
  info.active = false;
  info.ended = true;
}

async function disconnectAllSessions() {
  const ordered = [...sessions.values()].sort((a, b) => Number(isChild(b)) - Number(isChild(a)));
  for (const info of ordered) {
    if (info.announced) await emitGone(info);
  }
}

function rememberToolCall(sessionID, callID, toolName) {
  if (!callID) return;
  const key = `${sessionID}:${callID}`;
  toolCalls.set(key, { toolName });
  while (toolCalls.size > 500) toolCalls.delete(toolCalls.keys().next().value);
}

function takeToolCall(sessionID, callID) {
  if (!callID) return undefined;
  const key = `${sessionID}:${callID}`;
  const found = toolCalls.get(key);
  toolCalls.delete(key);
  return found;
}

/* ------------------------------ event mapping ------------------------------- */

async function handleEvent(evt) {
  const type = typeof evt?.type === 'string' ? evt.type : '';
  if (!type.startsWith('session.') && !type.startsWith('permission.')) return;
  const data = asObject(evt.data);
  const info = getSession(data.sessionID, data);
  if (!info) return;

  switch (type) {
    case 'session.created':
      info.ended = false;
      info.active = false;
      await ensureAnnounced(info);
      return;

    case 'session.execution.started':
    case 'session.step.started': {
      await ensureAnnounced(info);
      if (!info.active) {
        info.active = true;
        await emit(info, 'UserPromptSubmit');
      }
      return;
    }

    case 'session.tool.input.started': {
      const toolName = cleanToolName(data.name);
      const callID = cleanId(data.id);
      rememberToolCall(info.id, callID, toolName);
      await ensureAnnounced(info);
      info.active = true;
      await emit(info, 'PreToolUse', {
        ...(toolName ? { tool_name: toolName } : {}),
        ...(callID ? { tool_use_id: callID } : {}),
      });
      return;
    }

    case 'session.tool.success': {
      const callID = cleanId(data.id);
      const toolName = takeToolCall(info.id, callID)?.toolName || cleanToolName(data.name);
      await ensureAnnounced(info);
      info.active = true;
      await emit(info, 'PostToolUse', {
        ...(toolName ? { tool_name: toolName } : {}),
        ...(callID ? { tool_use_id: callID } : {}),
      });
      return;
    }

    case 'session.tool.failed': {
      const callID = cleanId(data.id);
      const toolName = takeToolCall(info.id, callID)?.toolName || cleanToolName(data.name);
      const { errorKind, isInterrupt } = classifyError(data.error);
      await ensureAnnounced(info);
      info.active = true;
      await emit(info, 'PostToolUseFailure', {
        ...(toolName ? { tool_name: toolName } : {}),
        ...(callID ? { tool_use_id: callID } : {}),
        error_kind: errorKind,
        ...(isInterrupt ? { is_interrupt: true } : {}),
      });
      return;
    }

    case 'session.step.ended':
      // Fallback terminal signal if execution.* is ever missed: finish=stop.
      if (data.finish === 'stop' && info.active) await emitDone(info);
      return;

    case 'session.execution.succeeded':
    case 'session.idle':
      if (info.active) await emitDone(info);
      return;

    case 'session.execution.failed': {
      await ensureAnnounced(info);
      const { errorKind } = classifyError(data.error);
      info.active = false;
      await emit(info, 'StopFailure', { error_kind: errorKind });
      return;
    }

    case 'session.execution.interrupted': {
      if (data.reason === 'shutdown') {
        await emitGone(info);
      } else if ((data.reason === 'user' || data.reason === 'inactivity') && info.active) {
        await emitDone(info);
      }
      // "superseded" means a newer execution takes over; leave state alone.
      return;
    }

    case 'session.compaction.started':
      await ensureAnnounced(info);
      await emit(info, 'PreCompact');
      return;

    case 'session.deleted':
      await emitGone(info);
      return;

    case 'permission.asked': {
      const requestID = cleanId(data.id);
      const toolName = cleanToolName(data.action);
      if (requestID) {
        permissionRequests.set(requestID, { sessionID: info.id, toolName });
        while (permissionRequests.size > 200) permissionRequests.delete(permissionRequests.keys().next().value);
      }
      await ensureAnnounced(info);
      info.active = true;
      // Only the action word may ride along; resources/message/source are dropped.
      await emit(info, 'PermissionRequest', toolName ? { tool_name: toolName } : {});
      return;
    }

    case 'permission.replied': {
      const requestID = cleanId(data.requestID);
      const pending = requestID ? permissionRequests.get(requestID) : undefined;
      if (requestID) permissionRequests.delete(requestID);
      if (data.reply === 'reject') {
        await ensureAnnounced(info);
        const toolName = pending?.sessionID === info.id ? pending.toolName : undefined;
        await emit(info, 'PermissionDenied', toolName ? { tool_name: toolName } : {});
      }
      // once/always: the following tool/step activity returns the agent to working.
      return;
    }

    default:
      // Everything else (text/reasoning deltas, tool input/output content, inbox
      // payloads, instructions, usage, renames, retries, global updates...) is
      // intentionally ignored: content never reaches Agent Office.
      return;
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

async function handleSseChunk(chunk) {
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
  await handleEvent(parsed);
}

async function readSse(res) {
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
        await handleSseChunk(chunk);
        if (shuttingDown) return;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) await handleSseChunk(buffer);
  } finally {
    activeReader = null;
    try { reader.releaseLock(); } catch { /* already released */ }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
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
  log(`Agent Office ingest: http://127.0.0.1:${cfg?.port ?? 4317}/api/events/${PROVIDER} (Jalur A)`);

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
      await readSse(res);
      if (!shuttingDown) log('stream event OpenCode berakhir');
    } catch (err) {
      if (!shuttingDown) {
        const code = err?.cause?.code || err?.name || 'error';
        log(`stream OpenCode belum bisa dibaca (${code}); coba lagi dalam ${Math.round(retryDelayMs / 1000)}s`);
      }
    } finally {
      activeController = null;
    }
    await disconnectAllSessions();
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
