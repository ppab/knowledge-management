import { useInput } from 'ink';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  seedReport,
  seedTemplates,
  type SeedOutcome,
} from '../../../application/templates/seed-templates.js';
import type { StarterTemplate } from '../../../application/templates/starters.js';
import { unavailable, type AppError } from '../../../domain/errors.js';
import { ok, type Result } from '../../../domain/result.js';
import { MultiSelect, type SelectItem } from '../components/form/MultiSelect.js';
import type { Hint } from '../components/Frame.js';
import { useTui } from '../context.js';

/*
 * Adding starter templates from the config screen: what there is, the checklist, the copying. Like
 * the create flow it is one state machine that owns the keyboard from `Enter` on the row to the end.
 * It ends on the same screen without a reload, since templates are no part of the configuration.
 */

/** The checklist's items; a starter whose name is among `present` cannot be chosen. */
export const starterItems = (
  starters: readonly StarterTemplate[],
  present: readonly string[] = [],
): readonly SelectItem[] =>
  starters.map(({ name, description }) => ({
    id: name,
    description,
    ...(present.includes(name) && { present: 'in the vault' }),
  }));

type Stage =
  | { readonly kind: 'loading'; readonly nonce: number; readonly root: string }
  | { readonly kind: 'choose'; readonly root: string; readonly items: readonly SelectItem[] }
  /** Copying. No key cancels it. */
  | {
      readonly kind: 'working';
      readonly nonce: number;
      readonly root: string;
      readonly names: readonly string[];
    };

export interface StartersFlow {
  /** True from `start()` until the checklist is cancelled or the chosen ones are in the vault. */
  readonly active: boolean;
  /** The checklist while there is one to answer. */
  readonly view: ReactNode;
  /** The footer while active: the checklist lists its own keys. */
  readonly hints: readonly Hint[];
  /** Begins with the vault at `root`, which the flow keeps to. */
  start(root: string): void;
}

export const useStartersFlow = ({
  height,
  onSeeded,
}: {
  readonly height: number;
  /**
   * Called after every attempt to write, when the vault's templates may have changed. The status
   * names those that failed; the caller has the room to say why.
   */
  readonly onSeeded: (failed: SeedOutcome['failed']) => void;
}): StartersFlow => {
  const { deps, notify, report } = useTui();
  const [stage, setStage] = useState<Stage | null>(null);
  const seq = useRef(0);
  const nextNonce = () => (seq.current += 1);

  const itemsFor = async (root: string): Promise<Result<readonly SelectItem[], AppError>> => {
    const starters = await deps.starters.list();
    if (!starters.ok) return starters;
    const files = await deps.templates.templateFiles(root);
    return files.ok ? ok(starterItems(starters.value, files.value)) : files;
  };

  const nonce = stage?.kind === 'loading' || stage?.kind === 'working' ? stage.nonce : null;
  useEffect(() => {
    if (stage?.kind !== 'loading' && stage?.kind !== 'working') return;
    const { root } = stage;
    let live = true;
    const fail = (error: AppError) => {
      if (!live) return;
      setStage(null);
      report(error);
    };
    const run = async () => {
      if (stage.kind === 'loading') {
        const items = await itemsFor(root);
        if (!live) return;
        if (items.ok) setStage({ kind: 'choose', root, items: items.value });
        else fail(items.error);
        return;
      }
      const seeded = await seedTemplates(deps, root, stage.names);
      if (!live) return;
      onSeeded(seeded.ok ? seeded.value.failed : []);
      if (!seeded.ok) {
        fail(seeded.error);
        return;
      }
      setStage(null);
      notify(seedReport(seeded.value), seeded.value.failed.length > 0 ? 'error' : 'info');
    };
    run().catch((cause: unknown) => {
      fail(unavailable('The templates could not be added', { cause: String(cause) }));
    });
    return () => {
      live = false;
    };
  }, [nonce]);

  // Esc leaves while the list is on its way; during the copying the keyboard is owned but idle.
  useInput(
    (_input, key) => {
      if (key.escape && stage?.kind === 'loading') setStage(null);
    },
    { isActive: nonce !== null },
  );

  return {
    active: stage !== null,
    view:
      stage?.kind === 'choose' ? (
        <MultiSelect
          title="starter templates"
          items={stage.items}
          height={height}
          empty="There are no starter templates."
          confirmLabel="add"
          onSubmit={(names) => {
            if (names.length > 0) {
              setStage({ kind: 'working', nonce: nextNonce(), root: stage.root, names });
              return;
            }
            setStage(null);
            notify('No template was selected');
          }}
          onCancel={() => {
            setStage(null);
          }}
        />
      ) : null,
    hints:
      stage?.kind === 'loading'
        ? [
            ['', 'Loading…'],
            ['Esc', 'cancel'],
          ]
        : stage?.kind === 'working'
          ? [['', 'Adding…']]
          : [],
    start: (root) => {
      setStage({ kind: 'loading', nonce: nextNonce(), root });
    },
  };
};
