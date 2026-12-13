import { useState } from 'react';
import type { SettingSpec, SettingValue } from '../../../../application/config/settings.js';
import {
  settingProblem,
  type SettingChange,
} from '../../../../application/config/update-settings.js';
import { EnumField } from './EnumField.js';
import { ListField } from './ListField.js';
import { TextField } from './TextField.js';

const asText = (value: SettingValue | undefined): string =>
  typeof value === 'string' ? value : '';

/** What a press of `Enter` on a switch does; switches have no dialog. */
export const toggled = (spec: SettingSpec, value: SettingValue | undefined): SettingChange => ({
  key: spec.key,
  value: value !== true,
});

/**
 * The dialog for one setting, chosen by its type; a boolean has none (see `toggled`). When the
 * chosen enum value brings another required setting into play (`SettingSpec.when`), that one is
 * asked for next and both are answered together.
 */
export const SettingEditor = ({
  spec,
  value,
  catalog,
  height,
  onSubmit,
  onCancel,
}: {
  readonly spec: SettingSpec;
  readonly value?: SettingValue | undefined;
  /** Where the settings that depend on this one are found. */
  readonly catalog: readonly SettingSpec[];
  /** Rows the dialog may take. */
  readonly height: number;
  readonly onSubmit: (changes: readonly SettingChange[]) => void;
  readonly onCancel: () => void;
}) => {
  const { key, description } = spec;
  /** The enum value already chosen, while the setting it needs is asked for. */
  const [chosen, setChosen] = useState<{ value: string; needs: SettingSpec } | null>(null);

  if (chosen) {
    const { needs } = chosen;
    return (
      <TextField
        key={needs.key}
        title={`${needs.key} · ${chosen.value}`}
        description={needs.description}
        height={height}
        problem={(text) => settingProblem(needs, text)}
        onSubmit={(text) => {
          onSubmit([
            { key, value: chosen.value },
            { key: needs.key, value: text },
          ]);
        }}
        onCancel={() => {
          setChosen(null);
        }}
      />
    );
  }
  switch (spec.type) {
    case 'boolean':
      return null;
    case 'enum':
      return (
        <EnumField
          title={key}
          description={description}
          values={spec.values ?? []}
          initial={asText(value)}
          height={height}
          onSubmit={(next) => {
            const needs = catalog.find(
              ({ when, required }) =>
                required === true && when?.key === key && when.equals === next,
            );
            if (needs && next !== value) setChosen({ value: next, needs });
            else onSubmit([{ key, value: next }]);
          }}
          onCancel={onCancel}
        />
      );
    case 'string-list':
      return (
        <ListField
          title={key}
          description={description}
          initial={typeof value === 'object' ? value : []}
          height={height}
          problem={(items) => settingProblem(spec, items)}
          onSubmit={(items) => {
            onSubmit([{ key, value: items }]);
          }}
          onCancel={onCancel}
        />
      );
    case 'string': {
      const optional = spec.required !== true;
      return (
        <TextField
          title={key}
          description={description}
          initial={asText(value)}
          height={height}
          problem={(text) => (optional && text === '' ? null : settingProblem(spec, text))}
          onSubmit={(text) => {
            onSubmit([text === '' ? { key, unset: true } : { key, value: text }]);
          }}
          onCancel={onCancel}
        />
      );
    }
  }
};
