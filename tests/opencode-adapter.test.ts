import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { normalizeOpenCode, OPENCODE_EVENT_MAP } from '../server/adapters/opencode/normalize.ts';
import { opencodeAdapter } from '../server/adapters/opencode/index.ts';
import { getAdapter, listProviders, resetAdapters } from '../server/adapters/index.ts';
import { OfficeEngine } from '../shared/engine.ts';
import type { NormalizedEvent } from '../shared/protocol.ts';
import {
  classifyError,
  createBridgeState,
  sanitizeOpenCodeEvent,
} from '../integrations/opencode/bridge.mjs';

const NOW = 1_780_000_000_000;
const SID = 'ses_opencode00000001';
const CHILD = 'ses_opencode00000002';
const CWD = 'C:\\work\\demo-app';

function env(payload: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { v: 1, source: 'hook', ts: NOW, payload, ...extra };
}

function one(payload: Record<string, unknown>, extra: Record<string, unknown> = {}): NormalizedEvent {
  const out = normalizeOpenCode(env(payload, extra), NOW);
  expect(out).toHaveLength(1);
  return out[0];
}

describe('envelope validation', () => {
  const base = { type: 'session.execution.started', data: { sessionID: SID } };

  it('accepts a valid envelope', () => {
    expect(normalizeOpenCode(env(base), NOW)).toHaveLength(1);
  });

  it.each([
    ['null', null],
    ['string', 'hello'],
    ['array', [env(base)]],
    ['wrong version', { ...env(base), v: 2 }],
    ['missing version', { source: 'hook', ts: NOW, payload: base }],
    ['bad source', { ...env(base), source: 'browser' }],
    ['payload not object', { ...env(base), payload: 'x' }],
    ['payload array', { ...env(base), payload: [base] }],
  ])('rejects %s', (_name, body) => {
    expect(normalizeOpenCode(body, NOW)).toEqual([]);
  });

  it('uses the integration timestamp when within ±1 day, else the receive time', () => {
    expect(one(base, { ts: NOW - 5_000 }).ts).toBe(NOW - 5_000);
    expect(one(base, { ts: NOW - 2 * 86_400_000 }).ts).toBe(NOW);
    expect(one(base, { ts: Number.NaN }).ts).toBe(NOW);
  });

  it('validates session and parent ids', () => {
    expect(normalizeOpenCode(env({ type: base.type, data: { sessionID: '../etc/passwd' } }), NOW)).toEqual([]);
    expect(normalizeOpenCode(env({ type: base.type, data: { sessionID: '' } }), NOW)).toEqual([]);
    expect(normalizeOpenCode(env({ type: base.type, data: { sessionID: 42 } }), NOW)).toEqual([]);
    expect(
      normalizeOpenCode(
        env({ type: base.type, data: { sessionID: SID, parentID: 'bad id!' } }),
        NOW,
      ),
    ).toEqual([]);
    // parentID equal to the own id is not a child session.
    const ev = one({ type: 'session.created', data: { sessionID: SID, parentID: SID } });
    expect(ev.kind).toBe('session.start');
    expect(ev.agentId).toBeUndefined();
  });

  it('returns [] for unknown events and never throws', () => {
    expect(normalizeOpenCode(env({ type: 'something.new', data: { sessionID: SID } }), NOW)).toEqual([]);
    expect(normalizeOpenCode(env({ type: '__proto__', data: { sessionID: SID } }), NOW)).toEqual([]);
    expect(normalizeOpenCode(env({ type: 'session.text.delta', data: { sessionID: SID } }), NOW)).toEqual([]);
    const evil = { v: 1, source: 'hook', ts: NOW, get payload() { throw new Error('boom'); } };
    expect(normalizeOpenCode(evil, NOW)).toEqual([]);
  });
});

describe('event mapping', () => {
  it.each(Object.entries(OPENCODE_EVENT_MAP))('%s -> %s', (type, kind) => {
    const ev = one({
      type,
      data: { sessionID: SID, cwd: CWD, id: 'call1', toolName: 'read', errorKind: 'timeout' },
    });
    expect(ev.kind).toBe(kind);
    expect(ev.provider).toBe('opencode');
    expect(ev.sessionId).toBe(SID);
    expect(ev.projectName).toBe('demo-app');
    expect(ev.projectPath).toBe(CWD);
    expect(ev.agentName).toBeUndefined();
    expect(ev.agentRole).toBeUndefined();
    expect(ev.simulated).toBeUndefined();
  });

  it('maps session.created for main and child sessions', () => {
    expect(one({ type: 'session.created', data: { sessionID: SID, cwd: CWD } })).toMatchObject({
      kind: 'session.start',
      sessionId: SID,
    });
    const child = one({
      type: 'session.created',
      data: { sessionID: CHILD, parentID: SID, agentType: 'general-purpose', cwd: CWD },
    });
    expect(child).toMatchObject({
      kind: 'subagent.start',
      sessionId: SID,
      agentId: CHILD,
      agentType: 'general-purpose',
    });
  });

  it('maps execution outcomes per main/child', () => {
    expect(one({ type: 'session.execution.succeeded', data: { sessionID: SID } }).kind).toBe('turn.stop');
    expect(
      one({ type: 'session.execution.succeeded', data: { sessionID: CHILD, parentID: SID } }),
    ).toMatchObject({ kind: 'subagent.stop', sessionId: SID, agentId: CHILD });
    expect(
      one({ type: 'session.execution.interrupted', data: { sessionID: SID, reason: 'user' } }).kind,
    ).toBe('turn.stop');
    expect(
      one({ type: 'session.execution.interrupted', data: { sessionID: SID, reason: 'shutdown' } }).kind,
    ).toBe('session.end');
    expect(
      one({
        type: 'session.execution.interrupted',
        data: { sessionID: CHILD, parentID: SID, reason: 'user' },
      }),
    ).toMatchObject({ kind: 'subagent.stop', agentId: CHILD });
    expect(normalizeOpenCode(env({ type: 'session.execution.interrupted', data: { sessionID: SID, reason: 'superseded' } }), NOW)).toEqual([]);
    expect(normalizeOpenCode(env({ type: 'session.execution.interrupted', data: { sessionID: SID, reason: 'mystery' } }), NOW)).toEqual([]);
    expect(one({ type: 'session.deleted', data: { sessionID: SID } }).kind).toBe('session.end');
    expect(
      one({ type: 'session.deleted', data: { sessionID: CHILD, parentID: SID } }),
    ).toMatchObject({ kind: 'subagent.stop', agentId: CHILD });
    // idle carries no signal by itself (done comes from execution.succeeded).
    expect(normalizeOpenCode(env({ type: 'session.idle', data: { sessionID: SID } }), NOW)).toEqual([]);
    expect(
      normalizeOpenCode(env({ type: 'session.idle', data: { sessionID: CHILD, parentID: SID } }), NOW),
    ).toEqual([]);
  });

  it('maps tool and error fields', () => {
    expect(
      one({ type: 'session.tool.input.started', data: { sessionID: SID, id: 'call1', toolName: 'read' } }),
    ).toMatchObject({ kind: 'tool.start', toolName: 'read', toolUseId: 'call1' });
    expect(
      one({ type: 'session.tool.input.started', data: { sessionID: SID, id: 'call1', toolName: 'rm -rf /' } }).toolName,
    ).toBeUndefined();
    expect(
      one({
        type: 'session.tool.failed',
        data: { sessionID: SID, id: 'call2', toolName: 'shell', errorKind: 'timeout', isInterrupt: false },
      }),
    ).toMatchObject({ kind: 'tool.error', toolName: 'shell', toolUseId: 'call2', errorKind: 'timeout', isInterrupt: false });
    expect(
      one({ type: 'session.execution.failed', data: { sessionID: SID, errorKind: 'Bad Kind!' } }).errorKind,
    ).toBeUndefined();
  });

  it('maps permissions, including the child notification pair', () => {
    const asked = one({
      type: 'permission.asked',
      data: { sessionID: SID, toolName: 'shell', resources: ['SECRET_RESOURCE'], message: 'SECRET_MSG' },
    });
    expect(asked).toMatchObject({ kind: 'permission.request', toolName: 'shell' });

    const childAsked = normalizeOpenCode(
      env({ type: 'permission.asked', data: { sessionID: CHILD, parentID: SID, toolName: 'shell' } }),
      NOW,
    );
    expect(childAsked).toHaveLength(2);
    expect(childAsked[0]).toMatchObject({ kind: 'permission.request', sessionId: SID, agentId: CHILD });
    expect(childAsked[1]).toMatchObject({ kind: 'notification', sessionId: SID, notificationType: 'permission_prompt' });
    expect(childAsked[1].agentId).toBeUndefined();

    expect(
      one({ type: 'permission.replied', data: { sessionID: SID, reply: 'reject', toolName: 'shell' } }),
    ).toMatchObject({ kind: 'permission.denied', toolName: 'shell' });
    expect(normalizeOpenCode(env({ type: 'permission.replied', data: { sessionID: SID, reply: 'once' } }), NOW)).toEqual([]);
    expect(normalizeOpenCode(env({ type: 'permission.replied', data: { sessionID: SID, reply: 'always' } }), NOW)).toEqual([]);
  });

  it('drops agentType for main sessions and marks simulator events', () => {
    const ev = one({ type: 'session.created', data: { sessionID: SID, agentType: 'build' } }, { source: 'simulator' });
    expect(ev.agentType).toBeUndefined();
    expect(ev.simulated).toBe(true);
  });
});

describe('privacy', () => {
  const secrets = ['SECRET_PROMPT', 'SECRET_CONTENT', 'SECRET_RESOURCE', 'SECRET_MESSAGE', 'SECRET_ERROR', 'SECRET_INPUT'];
  const rawData = {
    sessionID: SID,
    cwd: CWD,
    title: 'SECRET_PROMPT title',
    content: [{ type: 'text', text: 'SECRET_CONTENT' }],
    text: 'SECRET_CONTENT',
    delta: 'SECRET_CONTENT',
    input: { path: 'SECRET_INPUT', command: 'SECRET_INPUT' },
    resources: ['SECRET_RESOURCE'],
    message: 'SECRET_MESSAGE',
    error: { type: 'Error', message: 'SECRET_ERROR_TEXT', status: 500 },
    metadata: { note: 'SECRET_CONTENT' },
  };

  it.each([
    'session.created',
    'session.execution.started',
    'session.execution.succeeded',
    'session.execution.failed',
    'session.tool.input.started',
    'session.tool.success',
    'session.tool.failed',
    'permission.asked',
    'session.compaction.started',
    'session.deleted',
  ])('a RAW %s payload posted directly leaks nothing', (type) => {
    const out = normalizeOpenCode(env({ type, data: { ...rawData, id: 'call1', toolName: 'read', errorKind: 'other', reason: 'user', reply: 'reject' } }), NOW);
    const json = JSON.stringify(out);
    for (const s of secrets) expect(json).not.toContain(s);
  });
});

describe('registry', () => {
  it('registers opencode as implemented (no longer a stub)', () => {
    resetAdapters();
    expect(getAdapter('opencode')).toBe(opencodeAdapter);
    expect(listProviders()).toEqual(['claude-code', 'opencode']);
    expect(opencodeAdapter.implemented).toBe(true);
    expect(getAdapter('codex')).toBeUndefined();
  });
});

describe('integration sanitizer (bridge)', () => {
  it('whitelists created events and drops titles/content', () => {
    const state = createBridgeState();
    const payload = sanitizeOpenCodeEvent(
      {
        type: 'session.created',
        data: {
          sessionID: SID,
          slug: 'happy-test',
          title: 'SECRET_PROMPT title',
          location: { directory: CWD },
          model: { id: 'model-x', providerID: 'prov' },
        },
      },
      state,
    );
    expect(payload!.type).toBe('session.created');
    expect(payload!.data).toMatchObject({ sessionID: SID, cwd: CWD, model: 'model-x' });
    expect(JSON.stringify(payload)).not.toContain('SECRET_PROMPT');
    expect(JSON.stringify(payload)).not.toContain('happy-test');
  });

  it('caches step model/agent context for later payloads', () => {
    const state = createBridgeState();
    sanitizeOpenCodeEvent(
      { type: 'session.created', data: { sessionID: SID, location: { directory: CWD } } },
      state,
    );
    expect(
      sanitizeOpenCodeEvent(
        { type: 'session.step.started', data: { sessionID: SID, agent: 'build', model: { id: 'model-y' } } },
        state,
      ),
    ).toBeNull();
    const tool = sanitizeOpenCodeEvent(
      { type: 'session.tool.input.started', data: { sessionID: SID, id: 'call1', name: 'read' } },
      state,
    );
    expect(tool!.data).toMatchObject({ sessionID: SID, model: 'model-y', cwd: CWD, toolName: 'read' });
  });

  it('propagates parent context to child events and enriches tool names', () => {
    const state = createBridgeState();
    sanitizeOpenCodeEvent(
      { type: 'session.created', data: { sessionID: SID, location: { directory: CWD } } },
      state,
    );
    sanitizeOpenCodeEvent(
      { type: 'session.created', data: { sessionID: CHILD, parentID: SID, agent: 'general-purpose', location: { directory: CWD } } },
      state,
    );
    const started = sanitizeOpenCodeEvent(
      { type: 'session.tool.input.started', data: { sessionID: CHILD, id: 'call9', name: 'read' } },
      state,
    );
    expect(started!.data).toMatchObject({ sessionID: CHILD, parentID: SID, agentType: 'general-purpose' });
    const success = sanitizeOpenCodeEvent(
      { type: 'session.tool.success', data: { sessionID: CHILD, id: 'call9', content: [{ type: 'text', text: 'SECRET_CONTENT' }] } },
      state,
    );
    expect(success!.data.toolName).toBe('read');
    expect(JSON.stringify(success)).not.toContain('SECRET_CONTENT');
    const again = sanitizeOpenCodeEvent(
      { type: 'session.tool.success', data: { sessionID: CHILD, id: 'call9' } },
      state,
    );
    expect(again!.data.toolName).toBeUndefined();
  });

  it('classifies errors locally without forwarding raw text', () => {
    const state = createBridgeState();
    const failed = sanitizeOpenCodeEvent(
      {
        type: 'session.tool.failed',
        data: { sessionID: SID, id: 'call1', error: { status: 429, message: 'SECRET_ERROR_TEXT slow down' } },
      },
      state,
    );
    expect(failed!.data.errorKind).toBe('rate_limit');
    expect(JSON.stringify(failed)).not.toContain('SECRET_ERROR_TEXT');
    expect(classifyError({ message: 'User cancelled the operation' })).toEqual({
      errorKind: 'interrupted',
      isInterrupt: true,
    });
    expect(classifyError({ status: 401, message: 'bad key' }).errorKind).toBe('authentication_failed');
    expect(classifyError(null).errorKind).toBe('other');
  });

  it('drops permission resources/messages and resolves the tool name on reply', () => {
    const state = createBridgeState();
    const asked = sanitizeOpenCodeEvent(
      {
        type: 'permission.asked',
        data: {
          id: 'perm1',
          sessionID: SID,
          action: 'shell',
          resources: ['SECRET_RESOURCE'],
          message: 'SECRET_MESSAGE',
          source: { type: 'tool', id: 'call1' },
        },
      },
      state,
    );
    expect(asked!.data).toMatchObject({ sessionID: SID, toolName: 'shell' });
    expect(JSON.stringify(asked)).not.toContain('SECRET_RESOURCE');
    const replied = sanitizeOpenCodeEvent(
      { type: 'permission.replied', data: { sessionID: SID, requestID: 'perm1', reply: 'reject' } },
      state,
    );
    expect(replied!.data).toMatchObject({ reply: 'reject', toolName: 'shell' });
    expect(
      sanitizeOpenCodeEvent(
        { type: 'permission.replied', data: { sessionID: SID, requestID: 'perm2', reply: 'bogus' } },
        state,
      ),
    ).toBeNull();
  });

  it('ignores content-bearing and irrelevant events', () => {
    const state = createBridgeState();
    for (const evt of [
      { type: 'session.text.delta', data: { sessionID: SID, delta: 'SECRET_CONTENT' } },
      { type: 'session.tool.input.ended', data: { sessionID: SID, text: 'SECRET_INPUT' } },
      { type: 'session.tool.called', data: { sessionID: SID, input: { path: 'SECRET_INPUT' } } },
      { type: 'session.usage.updated', data: { sessionID: SID, cost: 1 } },
      { type: 'session.inbox.enqueued', data: { sessionID: SID, item: { payload: { text: 'SECRET_PROMPT' } } } },
      { type: 'session.idle', data: { sessionID: SID } },
      { type: 'server.connected', data: {} },
    ]) {
      expect(sanitizeOpenCodeEvent(evt, state)).toBeNull();
    }
  });
});

describe('fixture replay: sanitized OpenCode session with permission denial and a subagent', () => {
  const rows = fs
    .readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'opencode-session.jsonl'), 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as { offsetMs: number; evt: { type: string; data: Record<string, unknown> } });

  function replay() {
    let clock = NOW;
    const engine = new OfficeEngine({}, () => clock);
    const state = createBridgeState();
    const all: NormalizedEvent[] = [];
    const sanitizedJson: string[] = [];
    for (const { offsetMs, evt } of rows) {
      clock = NOW + offsetMs;
      const payload = sanitizeOpenCodeEvent(evt, state);
      if (!payload) continue;
      sanitizedJson.push(JSON.stringify(payload));
      const events = opencodeAdapter.normalize({ v: 1, source: 'hook', ts: clock, payload }, clock);
      for (const ev of events) {
        all.push(ev);
        engine.ingest(ev);
      }
    }
    return { engine, all, sanitizedJson };
  }

  it('produces the expected normalized kind sequence', () => {
    const { all } = replay();
    expect(all.map((e) => e.kind)).toEqual([
      'session.start',
      'prompt.submit',
      'tool.start',
      'tool.end',
      'tool.start',
      'permission.request',
      'permission.denied',
      'tool.error',
      'tool.start',
      'subagent.start',
      'prompt.submit',
      'tool.start',
      'tool.end',
      'subagent.stop',
      'tool.end',
      'turn.stop',
      'session.end',
    ]);
    for (const ev of all) expect(ev.provider).toBe('opencode');
  });

  it('ends with one disconnected main (OpenCode role) and one disconnected subagent', () => {
    const { engine } = replay();
    const agents = engine.snapshot().agents;
    const main = agents.find((a) => a.kind === 'main')!;
    const subs = agents.filter((a) => a.kind === 'subagent');
    expect(main).toMatchObject({
      provider: 'opencode',
      role: 'OpenCode',
      state: 'disconnected',
      projectName: 'demo-app',
      errorCount: 1,
    });
    expect(main.shortId.startsWith('oc-')).toBe(true);
    expect(main.lastError).toMatchObject({ tool: 'shell', kind: 'permission' });
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({
      parentKey: main.key,
      role: 'general-purpose',
      state: 'disconnected',
      agentId: CHILD,
    });
  });

  it('never forwards prompts, contents, resources, messages or raw errors', () => {
    const { all, sanitizedJson } = replay();
    const forbidden = ['SECRET_'];
    for (const json of [...sanitizedJson, JSON.stringify(all)]) {
      for (const f of forbidden) expect(json).not.toContain(f);
    }
  });
});
