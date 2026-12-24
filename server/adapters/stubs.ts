/**
 * Placeholder descriptors for providers that are planned but not implemented
 * yet. They are registered so the UI/docs can list them, but getAdapter()
 * never returns them and their normalize() always yields [].
 *
 * To implement one, see docs/adapters.md: create server/adapters/<id>/,
 * export a ProviderAdapter with implemented: true and register it in
 * server/adapters/index.ts in place of the stub.
 */
import type { ProviderAdapter } from './types.ts';
import type { ProviderId } from '../../shared/protocol.ts';

export function createStubAdapter(id: ProviderId, displayName: string): ProviderAdapter {
  return {
    id,
    displayName,
    implemented: false,
    normalize: () => [],
  };
}

export const plannedAdapters: readonly ProviderAdapter[] = [
  createStubAdapter('codex', 'OpenAI Codex CLI'),
  createStubAdapter('gemini-cli', 'Gemini CLI'),
  createStubAdapter('openclaw', 'OpenClaw'),
];
