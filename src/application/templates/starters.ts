import type { AppError } from '../../domain/errors.js';
import { ok, type Result } from '../../domain/result.js';

/*
 * Starter templates: ready-made ones a vault can take copies of, to edit from then on. A template
 * that comes with a plugin is not one of these: it is available while the plugin is enabled and
 * needs no file.
 */

export interface StarterTemplate {
  /** File name under `.ofl/templates/`, without `.md`; what `capture --template` takes. */
  readonly name: string;
  readonly description: string;
  /** The file's text, in the format any vault template has (see `prepareTemplate`). */
  readonly source: string;
}

/** Where starters come from. The built-in set is one source; they need not be known beforehand. */
export interface StarterSource {
  list(): Promise<Result<readonly StarterTemplate[], AppError>>;
}

const MEETING = `---
id: "{{id}}"
title: "{{title}}"
type: meeting
dates: ["{{date}}"]
attendees: []
template:
  version: 0.2.0
  path: "meetings/{{slug}}.md"
---

# {{title}}

## Agenda

## Notes

## Actions

`;

const DECISION = `---
id: "{{id}}"
title: "{{title}}"
type: decision
status: proposed
dates: ["{{date}}"]
template:
  version: 0.2.0
  path: "decisions/{{slug}}.md"
---

# {{title}}

## Context

## Decision

## Consequences

`;

const DAILY = `---
id: "{{id}}"
title: "{{title}}"
type: daily
dates: ["{{date}}"]
template:
  version: 0.2.0
  path: "daily/{{date}}.md"
---

# {{title}}

## Plan

## Log

`;

const IDEA = `---
id: "{{id}}"
title: "{{title}}"
type: idea
dates: ["{{date}}"]
template:
  version: 0.2.0
  path: "ideas/{{slug}}.md"
---

# {{title}}

`;

/** The starters that ship with ofl. Their paths are relative to the notes directory. */
export const BUILTIN_STARTERS: readonly StarterTemplate[] = [
  { name: 'meeting', description: 'Agenda, notes and actions, with attendees', source: MEETING },
  { name: 'decision', description: 'Context, decision and consequences', source: DECISION },
  { name: 'daily', description: 'A plan and a log, one file per day', source: DAILY },
  { name: 'idea', description: 'A title and room to write', source: IDEA },
];

export const builtinStarterSource: StarterSource = {
  list: () => Promise.resolve(ok(BUILTIN_STARTERS)),
};
