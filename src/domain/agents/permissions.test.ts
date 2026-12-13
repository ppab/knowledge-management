import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AGENT_RULES,
  effectiveRules,
  isActorName,
  permissionFor,
  strictestRules,
  stricter,
} from './permissions.js';

describe('agent permissions', () => {
  it('takes the stricter of two values', () => {
    expect(stricter('allow', 'review')).toBe('review');
    expect(stricter('deny', 'review')).toBe('deny');
    expect(stricter('allow', 'allow')).toBe('allow');
  });

  it('denies what nobody granted, and lets a vault only limit', () => {
    expect(permissionFor(undefined, undefined, 'read')).toBe('deny');
    expect(permissionFor({ read: 'allow' }, undefined, 'read')).toBe('allow');
    expect(permissionFor({ read: 'allow' }, undefined, 'edit')).toBe('deny');
    expect(permissionFor({ edit: 'allow' }, { edit: 'review' }, 'edit')).toBe('review');
    // A vault that says `allow` grants nothing.
    expect(permissionFor({ edit: 'deny' }, { edit: 'allow' }, 'edit')).toBe('deny');
    expect(permissionFor(undefined, { edit: 'allow' }, 'edit')).toBe('deny');
  });

  it('allows reading and writing by default, and nothing that cannot be taken back', () => {
    expect(effectiveRules(DEFAULT_AGENT_RULES, undefined)).toEqual({
      read: 'allow',
      create: 'allow',
      edit: 'allow',
      delete: 'deny',
      publish: 'deny',
    });
  });

  it('adds up limits on the way down, keeping the stricter', () => {
    expect(
      strictestRules({ edit: 'review', delete: 'deny' }, { edit: 'allow', read: 'deny' }),
    ).toEqual({
      read: 'deny',
      edit: 'review',
      delete: 'deny',
    });
    expect(strictestRules()).toEqual({});
  });

  it('takes a short plain name for an actor', () => {
    expect(isActorName('claude-code')).toBe(true);
    expect(isActorName('bot@host.example')).toBe(true);
    expect(isActorName('')).toBe(false);
    expect(isActorName('two words')).toBe(false);
    expect(isActorName('a\nb')).toBe(false);
    expect(isActorName('x'.repeat(65))).toBe(false);
  });
});
