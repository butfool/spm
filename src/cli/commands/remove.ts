import type { Command } from "commander";
import {
  tryParseCoordinate,
  isRepositoryCoordinate,
  type RepositoryCoordinate,
} from "../../core/coordinate.js";
import { discoverSkills } from "../../core/discover.js";
import { installDirsFor, installSkills } from "../../core/install.js";
import {
  externalSkills,
  removeSkillEntries,
  writeManifest,
  type Manifest,
  type ManifestView,
} from "../../core/manifest.js";
import { readRepoManifest } from "../../core/repo-manifest.js";
import { repositoryLayers, type RepositoryLayers } from "../../core/registry.js";
import {
  coordinateForPath,
  coordinateMatches,
  expandSelections,
  isKnownLocal,
  isPathLike,
  parseSpecTarget,
  registeredRoot,
  resolveManifestEntries,
  type Scope,
  type SpecTarget,
} from "../../core/resolve.js";
import { SpmError } from "../../errors.js";
import { dim, info, warn } from "../../log.js";
import { loadManifest, scopeFrom, type GlobalOptions } from "../context.js";
import { failOnSkippedSkills, report } from "../report.js";

export function registerRemoveCommand(program: Command): void {
  program
    .command("remove")
    .aliases(["rm", "un", "uninstall"])
    .description("remove skills from skills.yaml and unlink them")
    .argument("<specs...>", "coordinates or skill names to remove")
    .action(async (specs: string[], opts: GlobalOptions, command: Command) => {
      const merged = { ...opts, ...(command.optsWithGlobals() as GlobalOptions) };
      const scope = scopeFrom(merged);
      const { view } = loadManifest(scope, true);
      await runRemove(specs, scope, view);
    });
}

/**
 * Removal is "edit the committed manifest, then reconcile": dropping the
 * declarations and re-running install means the prune step removes exactly the
 * links that are no longer accounted for, with no separate removal code path to
 * keep in sync with the install one.
 *
 * Only `skills.yaml` is edited. A declaration the machine-local overlay makes
 * survives, because spm does not write that file; the links it accounts for stay
 * in place and the command says which file holds it.
 */
export async function runRemove(
  specs: string[],
  scope: Scope,
  view: ManifestView,
): Promise<void> {
  const layers = repositoryLayers(view, scope.kind === "global");
  const base = structuredClone(view.base);
  const missing: { spec: string; target: SpecTarget | null }[] = [];
  let removed = 0;

  for (const spec of specs) {
    const target = targetFor(spec, layers);
    const count =
      target === null
        ? 0
        : removeSkillEntries(base, (entry) => coordinateMatches(entry, target, view.dir));
    if (count === 0) {
      missing.push({ spec, target });
      continue;
    }
    removed += count;
  }

  const stagedView = view.withBase(base);
  for (const item of missing) {
    reportMissing(stagedView, item.spec, item.target);
  }

  if (removed === 0) return;

  // A project-level declaration nothing refers to any more is dropped, so the
  // name is free again. The machine-level registry is never touched here: that
  // belongs to `spm repository`. Usage is counted over the merged manifest, so a
  // declaration the overlay still needs survives.
  const dropped =
    scope.kind === "project" ? pruneUnusedDeclarations(base, stagedView.manifest.skills) : [];

  writeManifest(scope.manifestDir, base);
  info(dim(`updated ${view.baseFile}`));
  for (const name of dropped) {
    info(dim(`dropped the unused local repository declaration "${name}"`));
  }

  // Re-resolve what remains, then let the install pass prune the rest.
  const { targets, skipped } = expandSelections(
    await resolveManifestEntries(stagedView, {
      global: scope.kind === "global",
      register: false,
    }),
    externalSkills(stagedView),
  );

  const result = installSkills(targets, stagedView.manifest, scope, { prune: true });

  report(
    [],
    result.removed,
    targets.length,
    installDirsFor(stagedView.manifest, scope),
    scope.manifestDir,
  );

  failOnSkippedSkills(skipped);
}

/**
 * Drops every project-level repository declaration no coordinate names any
 * more. Returns the names that went.
 */
function pruneUnusedDeclarations(manifest: Manifest, skills: readonly string[]): string[] {
  const used = new Set(
    skills
      .map((entry) => tryParseCoordinate(entry))
      .filter(
        (coordinate): coordinate is RepositoryCoordinate =>
          coordinate !== null && coordinate.type === "local",
      )
      .map((coordinate) => coordinate.repository),
  );

  const dropped: string[] = [];
  for (const name of Object.keys(manifest.repositories)) {
    if (used.has(name)) continue;
    delete manifest.repositories[name];
    dropped.push(name);
  }
  return dropped;
}

/**
 * What a removal specifier names. A specifier naming a repository this
 * manifest never mentions is not an error — it simply matches nothing.
 */
function targetFor(spec: string, layers: RepositoryLayers): SpecTarget | null {
  const trimmed = spec.trim();
  if (trimmed === "") return null;

  try {
    if (isPathLike(trimmed)) {
      const coordinate = coordinateForPath(trimmed);
      return coordinate === null ? null : { kind: "coordinate", coordinate };
    }
    return parseSpecTarget(trimmed, (name) => isKnownLocal(name, layers));
  } catch (err) {
    if (err instanceof SpmError) return null;
    throw err;
  }
}

function reportMissing(view: ManifestView, spec: string, target: SpecTarget | null): void {
  const name = spec.trim().split(":").pop();
  if (name !== undefined && view.manifest.external.includes(name)) {
    warn(`"${spec}" is declared external, so spm does not manage it`);
    info(
      `  ${dim(`Remove it from the external list in ${view.fileForExternal(name)} to let spm install it.`)}`,
    );
    return;
  }

  const overlayFile = target === null ? null : overlayFileFor(view, target);
  if (overlayFile !== null) {
    warn(`"${spec}" is declared in ${overlayFile}`);
    info(
      `  ${dim(`spm never edits that file — drop the declaration there, then run \`spm i\` to unlink it`)}`,
    );
    return;
  }

  const covering = findCoveringEntry(view, spec);
  if (covering === null) {
    warn(`"${spec}" is not declared in ${view.baseFile}`);
    return;
  }
  warn(`"${spec}" comes from the whole-repository entry "${covering}" — it isn't listed separately`);
  info(`  ${dim(`Declare the individual skills instead of \`${covering}\`, or leave it as is.`)}`);
}

/** The overlay file declaring `target`, when the committed file does not. */
function overlayFileFor(view: ManifestView, target: SpecTarget): string | null {
  for (const entry of view.manifest.skills) {
    if (view.base.skills.includes(entry)) continue;
    if (!coordinateMatches(entry, target, view.dir)) continue;
    return view.fileForSkill(entry);
  }
  return null;
}

/**
 * When a specifier matches nothing, works out whether a whole-repository
 * entry is nonetheless providing it — otherwise `spm rm <skill>` fails with
 * "not declared", which is technically true but reads as a bug.
 */
function findCoveringEntry(view: ManifestView, spec: string): string | null {
  const name = spec.trim().split(":").pop();
  if (name === undefined || name === "" || name === "*") return null;

  const wholeRepositories = view.manifest.skills
    .map((entry) => tryParseCoordinate(entry))
    .filter(
      (coordinate): coordinate is RepositoryCoordinate =>
        coordinate !== null && isRepositoryCoordinate(coordinate) && coordinate.skill === "*",
    );

  for (const coordinate of wholeRepositories) {
    const root = registeredRoot(coordinate);
    if (root === null) continue;

    const repo = readRepoManifest(root);
    const { skills } = discoverSkills(root, {
      exclude: repo.exclude,
      maxDepth: repo.maxDepth,
    });
    if (skills.some((skill) => skill.name === name && !view.manifest.external.includes(name))) {
      return `${coordinate.type}:${coordinate.repository}:*`;
    }
  }

  return null;
}
