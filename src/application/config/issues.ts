import type { AppError } from '../../domain/errors.js';

/** One thing wrong with a configuration file; `path` is the dotted key when it is known. */
export interface ConfigIssue {
  readonly path?: string;
  readonly message: string;
}

const firstLine = (text: string): string => text.split('\n')[0]?.trim() ?? '';

const isIssue = (value: unknown): value is { path?: unknown; message: string } =>
  typeof value === 'object' &&
  value !== null &&
  'message' in value &&
  typeof value.message === 'string';

/**
 * The individual problems behind a failed configuration load: the schema's issues, or the reason
 * a YAML parser or the file system gave. Empty when the error's own message says it all.
 */
export const configIssues = (error: AppError): readonly ConfigIssue[] => {
  const { issues, cause } = error.details ?? {};
  if (Array.isArray(issues)) {
    return issues.filter(isIssue).map(({ path, message }) => ({
      ...(typeof path === 'string' && path !== '' && { path }),
      message: firstLine(message),
    }));
  }
  return typeof cause === 'string' ? [{ message: firstLine(cause) }] : [];
};

/** The file a failed load names in its details, when it does. */
export const configErrorFile = (error: AppError): string | undefined =>
  typeof error.details?.file === 'string' ? error.details.file : undefined;
