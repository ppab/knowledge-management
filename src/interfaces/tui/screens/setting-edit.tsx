import { Box, Text, useInput } from 'ink';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  settingsFor,
  type SettingReading,
  type SettingSpec,
} from '../../../application/config/settings.js';
import {
  changeConfirmations,
  updateSettings,
  type SettingChange,
} from '../../../application/config/update-settings.js';
import {
  grantConfirmations,
  isGrantKey,
  updateGrants,
} from '../../../application/agents/grants.js';
import { unavailable, type AppError } from '../../../domain/errors.js';
import type { OpenVault } from '../../../domain/vault/vault.js';
import { Confirm } from '../components/Confirm.js';
import { Dialog } from '../components/Dialog.js';
import { SettingEditor, toggled } from '../components/form/SettingEditor.js';
import type { Hint } from '../components/Frame.js';
import { errorText, useTui } from '../context.js';

/*
 * Changing one setting from the config screen: its editor, what must be confirmed, the write, and
 * the reload that puts it into effect. Like the create flow it is one state machine that owns the
 * keyboard from `Enter` on the row to the end, so a second edit cannot start during a write.
 *
 * The open editor is `editing` on the screen's stack entry. It is cleared in the same commit that
 * starts the work, which an effect then runs: by the time the reload is requested, the stack the
 * runner keeps no longer says that something is being edited.
 */

type Stage =
  /** Finding out what to confirm, then writing; `confirmed` skips the question. */
  | {
      readonly kind: 'working';
      readonly nonce: number;
      readonly vault: OpenVault;
      readonly changes: readonly SettingChange[];
      readonly confirmed: boolean;
    }
  | {
      readonly kind: 'confirm';
      readonly vault: OpenVault;
      readonly changes: readonly SettingChange[];
      readonly questions: readonly string[];
    };

export interface SettingEdit {
  /** True from `start()` until the edit is cancelled, refused, or in effect. */
  readonly active: boolean;
  /** The dialog to draw while there is something to answer. */
  readonly view: ReactNode;
  /** The footer while active: a dialog lists its own keys, a write says it is under way. */
  readonly hints: readonly Hint[];
  /**
   * `Enter` on a setting: a switch flips at once, anything else opens its editor. Refused while the
   * configuration on disk does not load, since the values shown are then not the file's.
   */
  start(setting: SettingReading): void;
}

export const useSettingEdit = ({
  vault,
  editing,
  setEditing,
  height,
}: {
  readonly vault: OpenVault | undefined;
  /** The setting whose editor is open, from the screen's stack entry. */
  readonly editing: SettingReading | undefined;
  readonly setEditing: (key: string | undefined) => void;
  readonly height: number;
}): SettingEdit => {
  const { deps, plugins, configError, notify, requestReload } = useTui();
  const [stage, setStage] = useState<Stage | null>(null);
  const seq = useRef(0);

  const work = (changes: readonly SettingChange[], confirmed: boolean) => {
    if (!vault) return;
    setStage({ kind: 'working', nonce: (seq.current += 1), vault, changes, confirmed });
  };

  const workNonce = stage?.kind === 'working' ? stage.nonce : null;
  useEffect(() => {
    if (stage?.kind !== 'working') return;
    const { changes, confirmed } = stage;
    let live = true;
    // What was refused may be about a file that is not what the screen shows, so it is read again.
    const refuse = (error: AppError) => {
      if (live) requestReload({ text: errorText(error), level: 'error' });
    };
    /** A grant is the person's own setting: asked about and written to their file, not the vault's. */
    const runGrants = async () => {
      const key = changes[0]?.key ?? '';
      if (!confirmed) {
        const user = await deps.userConfig.load();
        if (!live) return;
        if (!user.ok) {
          refuse(user.error);
          return;
        }
        const questions = grantConfirmations(deps, stage.vault, user.value);
        if (questions.length > 0) {
          setStage({ kind: 'confirm', vault: stage.vault, changes, questions });
          return;
        }
      }
      const updated = await updateGrants(deps, stage.vault, changes);
      if (!updated.ok) refuse(updated.error);
      else if (!live) return;
      else if (updated.value.written) requestReload({ text: `Saved ${key}`, level: 'info' });
      else {
        setStage(null);
        notify(`${key} is unchanged`);
      }
    };
    const run = async () => {
      if (changes.some(({ key }) => isGrantKey(key))) {
        await runGrants();
        return;
      }
      if (!confirmed) {
        const asked = await changeConfirmations(deps, stage.vault, plugins, changes);
        if (!live) return;
        if (!asked.ok) {
          refuse(asked.error);
          return;
        }
        if (asked.value.length > 0) {
          setStage({ kind: 'confirm', vault: stage.vault, changes, questions: asked.value });
          return;
        }
      }
      const updated = await updateSettings(deps, stage.vault, plugins, changes);
      const key = changes[0]?.key ?? '';
      if (!updated.ok) refuse(updated.error);
      else if (!live) return;
      else if (updated.value.written) requestReload({ text: `Saved ${key}`, level: 'info' });
      else {
        setStage(null);
        notify(`${key} is unchanged`);
      }
    };
    run().catch((cause: unknown) => {
      refuse(unavailable('The configuration was not changed', { cause: String(cause) }));
    });
    return () => {
      live = false;
    };
  }, [workNonce]);

  // Until the reload replaces the screen the keyboard is owned, but idle.
  useInput(() => undefined, { isActive: stage?.kind === 'working' });

  // A grant depends on no other setting, so the vault's catalog is all an editor looks things up in.
  const catalog: readonly SettingSpec[] = vault ? settingsFor(vault, plugins) : [];
  const view =
    stage?.kind === 'working' ? null : stage?.kind === 'confirm' ? (
      <Dialog title={stage.changes[0]?.key ?? ''}>
        <Box flexDirection="column">
          {stage.questions.map((question) => (
            <Text key={question}>{question}</Text>
          ))}
        </Box>
        <Confirm
          prompt="Save it?"
          enterCancels
          onConfirm={() => {
            work(stage.changes, true);
          }}
          onCancel={() => {
            setStage(null);
          }}
        />
      </Dialog>
    ) : editing ? (
      <SettingEditor
        key={editing.spec.key}
        spec={editing.spec}
        value={editing.value}
        catalog={catalog}
        height={height}
        onSubmit={(changes) => {
          setEditing(undefined);
          work(changes, false);
        }}
        onCancel={() => {
          setEditing(undefined);
        }}
      />
    ) : null;

  return {
    active: stage !== null || view !== null,
    view,
    hints: stage?.kind === 'working' ? [['', 'Saving…']] : [],
    start: (setting) => {
      if (configError) {
        notify('Nothing can be changed until the problems listed are fixed', 'error');
      } else if (setting.spec.type === 'boolean')
        work([toggled(setting.spec, setting.value)], false);
      else setEditing(setting.spec.key);
    },
  };
};
