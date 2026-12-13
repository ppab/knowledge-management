import { describe, expect, it } from 'vitest';
import { unavailable, validation } from '../../domain/errors.js';
import { parseVaultConfig } from '../../infrastructure/config/vault-config.js';
import { configErrorFile, configIssues } from './issues.js';

describe('configIssues', () => {
  it('lists the schema issues with the key they are about', () => {
    const parsed = parseVaultConfig({ vault: { id: 'V', name: 'v' }, snapshot: { push: 'x' } });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    const issues = configIssues(parsed.error);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.path).toBe('snapshot.push');
    expect(issues[0]?.message).toContain('expected boolean');
  });

  it('keeps the first line of a parser or system cause', () => {
    const error = validation('Invalid YAML in /v/.ofl/config.yaml', {
      cause: 'YAMLParseError: bad indent at line 3\n\n  foo\n  ^',
    });
    expect(configIssues(error)).toEqual([{ message: 'YAMLParseError: bad indent at line 3' }]);
  });

  it('is empty when the message says everything', () => {
    expect(configIssues(unavailable('gone'))).toEqual([]);
    expect(configIssues(validation('Invalid settings', { cause: { code: 'VALIDATION' } }))).toEqual(
      [],
    );
  });

  it('finds the file a load error names', () => {
    expect(configErrorFile(validation('x', { file: '/v/f.yaml' }))).toBe('/v/f.yaml');
    expect(configErrorFile(validation('x'))).toBeUndefined();
  });
});
