/**
 * OpenCode adapter: IngestEnvelope (POSTed by integrations/opencode/bridge.mjs)
 * -> NormalizedEvent[].
 *
 * The integration already whitelists fields and enriches each payload with the
 * session context it observed (parentID, cwd, model, tool name, categorized
 * error kind). This module re-validates everything (defense in depth): even if
 * a raw OpenCode event is posted here, only the whitelisted, validated fields
 * below can reach the engine. Prompts, tool inputs/outputs, assistant text,
 * permission resources/messages and raw error texts are never read.
 *
 * Payload contract: envelope.payload is `{type, data}` mirroring the raw
 * OpenCode event, with whitelisted fields inside data:
 *   sessionID            own session id (required)
 *   parentID             parent session id for child (subagent) sessions
 *   agentType            subagent type label (child sessions only)
 *   cwd                  session working directory (integration-cached)
 *   model                model id string (integration-cached)
 *   id                   tool-call id (tool.* events)
 *   toolName             tool name (integration-enriched / permission action)
 *   errorKind            pre-categorized error category (failed events)
 *   isInterrupt          tool failure was a user interrupt (tool.failed only)
 *   reason               execution.interrupted reason enum
 *   reply                permission.replied decision enum
 */
import { basename } from '../../../shared/engine.ts';
import type { NormalizedEvent, NormalizedEventKind } from '../../../shared/protocol.ts';

/** Accepted clock skew between the integration timestamp and the time of receipt. */
export const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

/** OpenCode event types that map to one fixed NormalizedEventKind. */
export const OPENCODE_EVENT_MAP: Readonly<Record<string, NormalizedEventKind>> = Object.freeze({
  'session.execution.started': 'prompt.submit',
  'session.tool.input.started': 'tool.start',
  'session.tool.success': 'tool.end',
  'session.tool.failed': 'tool.error',
  'session.execution.failed': 'turn.error',
  'permission.asked': 'permission.request',
  'session.compaction.started': 'compact',
});

const RE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const RE_TOOL = /^[A-Za-z0-9_.:-]{1,128}$/;
const RE_CATEGORY = /^[a-z_]{1,40}$/;
// eslint-disable-next-line no-control-regex
const RE_UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u202A-\u202E\u2066-\u2069]/g;

type Obj = Record<string, unknown>;

function isPlainObject(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Strip control/bidi characters, collapse whitespace, truncate to `max` code points. */
export function cleanString(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.slice(0, max * 4).replace(RE_UNSAFE_CHARS, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return undefined;
  const chars = Array.from(s);
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : s;
}

function matching(v: unknown, re: RegExp): string | undefined {
  return typeof v === 'string' && re.test(v) ? v : undefined;
}

/** Validates the envelope and returns the timestamp to use, or null when invalid. */
function validateEnvelope(body: unknown, receivedAt: number): { ts: number; payload: Obj; simulated: boolean } | null {
  if (!isPlainObject(body)) return null;
  if (body.v !== 1) return null;
  if (body.source !== 'hook' && body.source !== 'simulator') return null;
  if (!isPlainObject(body.payload)) return null;
  const now = Number.isFinite(receivedAt) ? receivedAt : Date.now();
  const raw = body.ts;
  const ts = typeof raw === 'number' && Number.isFinite(raw) && Math.abs(raw - now) <= MAX_CLOCK_SKEW_MS ? raw : now;
  return { ts, payload: body.payload, simulated: body.source === 'simulator' };
}

/**
 * Convert one envelope into zero or more NormalizedEvents.
 * Never throws; returns [] for anything it cannot understand.
 * (A child session's permission.asked yields two events: the targeted
 * permission.request plus a main-session notification, mirroring how the
 * Claude Code hook pair links a waiting subagent to its waiting main.)
 */
export function normalizeOpenCode(body: unknown, receivedAt: number): NormalizedEvent[] {
  try {
    const env = validateEnvelope(body, receivedAt);
    if (!env) return [];
    const p = env.payload;

    const type = typeof p.type === 'string' ? p.type : '';
    const d = isPlainObject(p.data) ? p.data : null;
    if (!d) return [];

    const ownId = matching(d.sessionID, RE_ID);
    if (!ownId) return [];

    // A child session with an unusable parent id cannot be attributed safely.
    let parentId: string | undefined;
    if (d.parentID !== undefined && d.parentID !== null) {
      parentId = matching(d.parentID, RE_ID);
      if (!parentId) return [];
    }
    const child = parentId !== undefined && parentId !== ownId;
    const sessionId: string = child ? (parentId as string) : ownId;

    const base: NormalizedEvent = { provider: 'opencode', kind: 'session.start', ts: env.ts, sessionId };
    if (child) base.agentId = ownId;
    const agentType = cleanString(d.agentType, 64);
    if (agentType && child) base.agentType = agentType;
    const cwd = cleanString(d.cwd, 1024);
    if (cwd) {
      base.projectPath = cwd;
      const name = cleanString(basename(cwd), 80);
      if (name) base.projectName = name;
    }
    const model = cleanString(d.model, 100);
    if (model) base.model = model;
    if (env.simulated) base.simulated = true;

    const toolName = matching(d.toolName, RE_TOOL);
    const toolUseId = matching(d.id, RE_ID);

    switch (type) {
      case 'session.created':
        return [{ ...base, kind: child ? 'subagent.start' : 'session.start' }];

      case 'session.execution.succeeded':
        return [{ ...base, kind: child ? 'subagent.stop' : 'turn.stop' }];

      case 'session.idle':
        // A child going idle after its stop must not resurrect it as available;
        // the main session's done -> available transition is engine-timed.
        return [];

      case 'session.execution.interrupted': {
        const reason = matching(d.reason, RE_CATEGORY);
        if (reason === 'shutdown') return [{ ...base, kind: child ? 'subagent.stop' : 'session.end' }];
        if (reason === 'user' || reason === 'inactivity') {
          return [{ ...base, kind: child ? 'subagent.stop' : 'turn.stop' }];
        }
        // "superseded" (a newer execution takes over) and unknown reasons: no signal.
        return [];
      }

      case 'session.deleted':
        return [{ ...base, kind: child ? 'subagent.stop' : 'session.end' }];

      case 'permission.asked': {
        const ev = { ...base, kind: 'permission.request' as const };
        if (toolName) ev.toolName = toolName;
        if (!child) return [ev];
        const mainNote: NormalizedEvent = {
          provider: 'opencode',
          kind: 'notification',
          ts: env.ts,
          sessionId,
          notificationType: 'permission_prompt',
        };
        if (base.projectPath) mainNote.projectPath = base.projectPath;
        if (base.projectName) mainNote.projectName = base.projectName;
        if (base.model) mainNote.model = base.model;
        if (env.simulated) mainNote.simulated = true;
        return [ev, mainNote];
      }

      case 'permission.replied': {
        if (d.reply !== 'reject') return [];
        const ev = { ...base, kind: 'permission.denied' as const };
        if (toolName) ev.toolName = toolName;
        return [ev];
      }

      default: {
        const kind = Object.prototype.hasOwnProperty.call(OPENCODE_EVENT_MAP, type)
          ? OPENCODE_EVENT_MAP[type]
          : undefined;
        if (!kind) return [];
        const ev = { ...base, kind };
        if (kind === 'tool.start' || kind === 'tool.end' || kind === 'tool.error') {
          if (toolName) ev.toolName = toolName;
          if (toolUseId) ev.toolUseId = toolUseId;
        }
        if (kind === 'tool.error' || kind === 'turn.error') {
          const errorKind = matching(d.errorKind, RE_CATEGORY);
          if (errorKind) ev.errorKind = errorKind;
          if (kind === 'tool.error' && typeof d.isInterrupt === 'boolean') ev.isInterrupt = d.isInterrupt;
        }
        return [ev];
      }
    }
  } catch {
    return [];
  }
}
