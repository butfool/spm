import type { Command } from "commander";
import { tryParseCoordinate } from "../../core/coordinate.js";
import { discoverSkills } from "../../core/discover.js";
import type { ManifestView } from "../../core/manifest.js";
import { readRepoManifest } from "../../core/repo-manifest.js";
import { aliasTable, repositoryLayers } from "../../core/registry.js";
import { expandAlias, isKnownLocal, parseSpecTarget, unknownAliasError } from "../../core/resolve.js";
import { listSources, refreshGithub } from "../../core/source.js";
import { SpmError } from "../../errors.js";
import { dim, info, success, warn } from "../../log.js";
import { loadManifest, scopeFrom, type GlobalOptions } from "../context.js";
import { runAdd } from "./add.js";

export function registerUpdateCommand(program: Command): void {
  program
    .command("update")
    .aliases(["up"])
    .description("re-fetch the github repositories this manifest uses, then relink")
    .argument("[specs...]", "limit the update to these repositories or skills")
    .action(async (specs: string[], opts: GlobalOptions, command: Command) => {
      const merged = { ...opts, ...(command.optsWithGlobals() as GlobalOptions) };
      const scope = scopeFrom(merged);
      const { view } = loadManifest(scope, true);

      const failed: string[] = [];

      for (const repo of await selectGithubRepositories(specs, view, scope)) {
        try {
          const result = await refreshGithub(repo);
          if (result === "updated") {
            success(`${repo}: fetched`);
          } else {
            warn(`${repo}: not cloned on this machine`);
          }
        } catch (err) {
          // One unusable remote must not stop the others: each repository is
          // an independent result, and the command reports the failures at the
          // end instead of dying on the first one.
          failed.push(repo);
          warn(`${repo}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      // Re-linking goes through the same reconciliation `add` uses, with no
      // new specifiers — the manifest is already the source of truth.
      info("");
      await runAdd([], scope, view, merged);

      if (failed.length > 0) {
        throw new SpmError(
          `${failed.length === 1 ? "repository" : "repositories"} failed to fetch: ${failed.join(", ")}`,
          "Everything else refreshed and relinked. Check that the remote still exists, or drop the declaration.",
        );
      }
    });
}

/**
 * Chooses which github repositories to refresh.
 *
 * With no specifiers, every github repository the manifest uses. Local
 * repositories have nothing to fetch, so naming one reports that instead of
 * failing.
 */
async function selectGithubRepositories(
  specs: string[],
  view: ManifestView,
  scope: ReturnType<typeof scopeFrom>,
): Promise<string[]> {
  const global = scope.kind === "global";
  const layers = repositoryLayers(view, global);
  const aliases = aliasTable(view, global);

  if (specs.length === 0) {
    const repos = new Set<string>();
    for (const entry of view.manifest.skills) {
      const coordinate = tryParseCoordinate(entry);
      if (coordinate === null) continue;

      if (coordinate.type === "alias") {
        const expanded = expandAlias(coordinate.name, aliases);
        if (expanded?.coordinate.type === "github") {
          repos.add(expanded.coordinate.repository);
        }
        continue;
      }

      if (coordinate.type === "github") repos.add(coordinate.repository);
    }
    return [...repos].sort();
  }

  const wanted = new Set<string>();
  for (const spec of specs) {
    const target = parseSpecTarget(spec, (name) => isKnownLocal(name, layers));

    if (target.kind === "coordinate") {
      const coordinate = target.coordinate;
      if (coordinate.type === "github") {
        wanted.add(coordinate.repository);
      } else if (coordinate.type === "alias") {
        // An alias is only worth following when it reaches a github
        // repository; anything else has nothing to fetch.
        const expanded = expandAlias(coordinate.name, aliases);
        if (expanded === null) throw unknownAliasError(coordinate.name, aliases);
        if (expanded.coordinate.type === "github") {
          wanted.add(expanded.coordinate.repository);
        } else {
          info(dim(`${spec}: nothing to fetch`));
        }
      } else if (coordinate.type === "path") {
        info(dim(`${spec}: a local directory, nothing to fetch`));
      } else {
        info(dim(`${spec}: local repository, nothing to fetch`));
      }
      continue;
    }

    if (target.kind === "path") {
      info(dim(`${spec}: local directory, nothing to fetch`));
      continue;
    }

    const repos = await githubRepositoriesProviding(target.name);
    if (repos.length === 0) {
      warn(`"${spec}" is not provided by any github repository`);
      continue;
    }
    for (const repo of repos) wanted.add(repo);
  }

  return [...wanted].sort();
}

/** The github repositories holding a skill with this name. */
async function githubRepositoriesProviding(name: string): Promise<string[]> {
  const repos: string[] = [];

  for (const source of await listSources()) {
    if (source.kind !== "github") continue;
    const repo = readRepoManifest(source.path);
    const { skills } = discoverSkills(source.path, {
      exclude: repo.exclude,
      maxDepth: repo.maxDepth,
    });
    if (skills.some((skill) => skill.name === name)) repos.push(source.id);
  }

  return repos;
}
