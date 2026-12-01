import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.OPENROUTER_KEY ||= 'test';
});
import type { ToolContext } from '../../core/tools.js';
import type { FrontTurnState } from '../../agent/turn-state.js';
import { isOwnerTurn, vaultIdentity } from './identity.js';

const state = (kind: 'user' | 'scheduled' | 'synthesis', outcome?: FrontTurnState['outcome']) =>
  ({ turn: { kind, authorId: 'UOWNER' }, ...(outcome ? { outcome } : {}) }) as unknown as FrontTurnState;
const ctx = (s: FrontTurnState, speakerId = 'UOWNER') => ({ role: 'front', speakerId, extras: { agentTurn: s } }) as unknown as ToolContext;

describe('isOwnerTurn', () => {
  it("is the author's message, or the outcome of their own vault approval", () => {
    expect(isOwnerTurn(state('user'))).toBe(true);
    expect(isOwnerTurn(state('scheduled', { source: 'approval', sourceRef: 'a', approvalOwnerId: 'UOWNER' }))).toBe(true);
  });
  it("isn't a reminder, synthesis, another source or someone else's approval", () => {
    expect(isOwnerTurn(state('scheduled'))).toBe(false);
    expect(isOwnerTurn(state('synthesis'))).toBe(false);
    expect(isOwnerTurn(state('scheduled', { source: 'reminder', sourceRef: null }))).toBe(false);
    expect(isOwnerTurn(state('scheduled', { source: 'approval', sourceRef: 'a', approvalOwnerId: 'UOTHER' }))).toBe(false);
    expect(isOwnerTurn(state('scheduled', { source: 'approval', sourceRef: 'a', approvalOwnerId: null }))).toBe(false);
  });
  it('vaultIdentity follows it on the front agent', () => {
    expect(vaultIdentity(ctx(state('scheduled', { source: 'approval', sourceRef: 'a', approvalOwnerId: 'UOWNER' })))).toMatchObject({ ok: true, ownerId: 'UOWNER' });
    expect(vaultIdentity(ctx(state('scheduled', { source: 'reminder', sourceRef: null })))).toMatchObject({ ok: false });
    expect(vaultIdentity(ctx(state('user'), 'UOTHER'))).toMatchObject({ ok: false });
  });
});
