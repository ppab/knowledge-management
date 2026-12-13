import { describe, expect, it } from 'vitest';
import { fixture } from '../../../test/fakes/index.js';
import { failureReason, unavailable } from '../../domain/errors.js';
import { err, unwrap } from '../../domain/result.js';
import { prepareTemplate } from './prepare-template.js';
import { seedReport, seedTemplates } from './seed-templates.js';
import { BUILTIN_STARTERS } from './starters.js';

describe('seedTemplates', () => {
  it('writes the chosen starters, each once, to the vault it is given', async () => {
    const f = fixture();
    const outcome = unwrap(await seedTemplates(f.deps, '/vault', ['idea', 'meeting', 'idea']));
    expect(outcome).toEqual({ written: ['idea', 'meeting'], failed: [] });
    expect(seedReport(outcome)).toBe('Added idea, meeting');
    expect([...f.writtenTemplates.keys()]).toEqual(['/vault/idea', '/vault/meeting']);
    expect(f.writtenTemplates.get('/vault/idea')).toBe(
      BUILTIN_STARTERS.find((s) => s.name === 'idea')?.source,
    );
  });

  it('writes nothing when a name is unknown, and names every one', async () => {
    const f = fixture();
    expect(await seedTemplates(f.deps, '/vault', ['idea', 'nope', 'nah'])).toMatchObject({
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: 'No starter template "nope", "nah"',
        details: { unknown: ['nope', 'nah'], available: ['meeting', 'decision', 'daily', 'idea'] },
      },
    });
    expect(f.writtenTemplates.size).toBe(0);
  });

  it('keeps a template the vault has, and still writes the others', async () => {
    const f = fixture();
    f.templates.set('meeting', 'mine');
    const outcome = unwrap(await seedTemplates(f.deps, '/vault', ['meeting', 'daily']));
    expect(outcome).toMatchObject({
      written: ['daily'],
      failed: [{ name: 'meeting', error: { code: 'CONFLICT' } }],
    });
    expect(seedReport(outcome)).toBe('Not added: meeting; added: daily');
    expect(outcome.failed.map(({ error }) => failureReason(error))).toEqual([
      '.ofl/templates/meeting.md already exists',
    ]);
    expect(unwrap(await f.deps.templates.getTemplate('/vault', 'meeting')).source).toBe('mine');
  });

  it('gives the reason of the system without its path', () => {
    const cause = "Error: EACCES: permission denied, open '/v/.ofl/templates/idea.md.1f.tmp'";
    expect(failureReason(unavailable('Cannot write template "idea"', { cause }))).toBe(
      'Cannot write template "idea": EACCES: permission denied',
    );
  });

  it('asks the source for nothing when nothing is chosen, and passes its failure on', async () => {
    const f = fixture();
    const deps = {
      ...f.deps,
      starters: { list: () => Promise.resolve(err(unavailable('offline'))) },
    };
    const none = unwrap(await seedTemplates(deps, '/vault', []));
    expect(none).toEqual({ written: [], failed: [] });
    expect(seedReport(none)).toBe('No template added');
    expect(await seedTemplates(deps, '/vault', ['idea'])).toMatchObject({
      ok: false,
      error: { code: 'UNAVAILABLE' },
    });
  });
});

describe('the built-in starters', () => {
  it('are plain data', () => {
    expect(JSON.parse(JSON.stringify(BUILTIN_STARTERS))).toEqual(BUILTIN_STARTERS);
  });

  it.each(BUILTIN_STARTERS)('$name needs nothing but a title', ({ name, source }) => {
    const f = fixture();
    const template = unwrap(prepareTemplate(f.deps, { name, source }));
    expect(template.type).toBe(name);
    expect(template.variables.filter((v) => !['id', 'title', 'slug', 'date'].includes(v))).toEqual(
      [],
    );
    expect(source).toMatch(/version: \d+\.\d+\.\d+\n/);
  });
});
