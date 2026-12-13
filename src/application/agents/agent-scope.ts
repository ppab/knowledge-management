import { notFound, usage, type AppError } from '../../domain/errors.js';
import { err, type Result } from '../../domain/result.js';
import { availableVaults, type Scope } from '../../domain/scope/scope.js';
import type { AppDeps } from '../ports.js';
import { loadScope } from '../vault/vault.js';

export interface AgentScopeInput {
  readonly cwd: string;
  /** The vault set for the session or by a skill (`OFL_VAULT`): a path, or a name. */
  readonly vault?: string;
}

/**
 * The vaults an agent works on when it names none (decision 0013): the one set for its session,
 * else the one around the working directory, else every vault the person listed for agents. An
 * agent's session is usually open somewhere else, in a code repository for instance.
 */
export const agentScope = async (
  deps: AppDeps,
  input: AgentScopeInput,
): Promise<Result<Scope, AppError>> => {
  const { cwd } = input;
  const user = await deps.userConfig.load();
  if (!user.ok) return user;
  const listed = Object.keys(user.value.agents?.vaults ?? {});
  if (input.vault !== undefined) {
    const wanted = input.vault;
    if (await deps.vaults.exists(wanted)) return loadScope(deps, { cwd, vaults: [wanted] });
    const all = listed.length > 0 ? await loadScope(deps, { cwd, vaults: listed }) : undefined;
    if (all && !all.ok) return all;
    const named = availableVaults(all?.value ?? { members: [] }).filter(
      (vault) => vault.config.name === wanted,
    );
    const [first, second] = named;
    if (second) {
      return err(
        usage(`"${wanted}" names ${String(named.length)} vaults; set the vault by its path`, {
          candidates: named.map((vault) => vault.root),
        }),
      );
    }
    if (first) return loadScope(deps, { cwd, vaults: [first.root] });
    return err(
      notFound(`No vault "${wanted}": it is neither a path of one nor the name of one listed`, {
        vault: wanted,
        file: deps.userConfig.path(),
      }),
    );
  }
  if (listed.length > 0 && (await deps.vaults.findNearest(cwd)) === null) {
    return loadScope(deps, { cwd, vaults: listed });
  }
  return loadScope(deps, { cwd });
};
