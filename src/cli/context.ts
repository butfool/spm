import path from "node:path";
import type { SkippedSkill } from "../core/discover.js";
import {
  MANIFEST_FILENAME,
  externalSkills,
  manifestPath,
  readManifestView,
  type ManifestView,
} from "../core/manifest.js";
import { assertNoProjectAliases } from "../core/registry.js";
import {
  expandSelections,
  globalScope,
  projectScope,
  resolveManifestEntries,
  type ResolveContext,
  type Scope,
  type SkillTarget,
} from "../core/resolve.js";
import { SpmError } from "../errors.js";

/** Options every command inherits from the root program. */
export interface GlobalOptions {
  global?: boolean;
  quiet?: boolean;
}

/**
 * Picks the scope a command operates on. `--global` switches to
 * ~/.config/spm/skills.yaml; otherwise the current directory is used.
 */
export function scopeFrom(opts: GlobalOptions, cwd = process.cwd()): Scope {
  return opts.global ? globalScope() : projectScope(cwd);
}

/**
 * Reads the manifest pair for a scope and merges it. When `required` is false
 * a missing pair yields an empty manifest, which is what `spm add` wants — it
 * creates the committed file rather than refusing to run without one.
 */
export function loadManifest(
  scope: Scope,
  required: boolean,
): { view: ManifestView; existed: boolean } {
  const view = readManifestView(scope.manifestDir);
  const existed = view.files.length > 0;

  if (!existed && required) {
    throw new SpmError(
      `no ${MANIFEST_FILENAME} in ${scope.manifestDir}`,
      scope.kind === "global"
        ? `Nothing is installed globally yet. Add something with \`spm add -g <spec>\`.`
        : "Run `spm init` to create one.",
    );
  }

  // Checked here rather than in the reader, because only the caller knows which
  // manifest this is: a project that declares aliases in its committed file
  // would have them silently ignored, since the alias table is machine-level.
  assertNoProjectAliases(view.base, scope.kind === "global", manifestPath(scope.manifestDir));

  return { view, existed };
}

/**
 * The resolution context for a scope: the merged manifest its declarations come
 * from, and whether that scope is the global one.
 */
export function resolveContext(
  view: ManifestView,
  scope: Scope,
  opts: { register: boolean; force?: boolean | undefined; name?: string | undefined },
): ResolveContext {
  return {
    view,
    global: scope.kind === "global",
    register: opts.register,
    force: opts.force ?? false,
    name: opts.name,
  };
}

/**
 * Resolves the merged manifest into concrete skills and links them into every
 * install directory. This is the single reconciliation path shared by `install`,
 * `add` and `update`.
 */
export async function reconcile(
  view: ManifestView,
  scope: Scope,
  opts: { register: boolean; force: boolean },
): Promise<{
  targets: SkillTarget[];
  selections: Awaited<ReturnType<typeof resolveManifestEntries>>;
  skipped: SkippedSkill[];
}> {
  const selections = await resolveManifestEntries(view, {
    global: scope.kind === "global",
    register: opts.register,
    force: opts.force,
  });
  const { targets, skipped } = expandSelections(selections, externalSkills(view));
  return { targets, selections, skipped };
}

/** Shortens an absolute path to ~-relative form for display. */
export function displayPath(p: string): string {
  const home = process.env["HOME"];
  if (home && p.startsWith(`${home}/`)) return `~/${p.slice(home.length + 1)}`;
  return p;
}

/** Renders an absolute path relative to the manifest, when that's shorter. */
export function relativeTo(base: string, p: string): string {
  const rel = path.relative(base, p);
  return rel.startsWith("..") ? displayPath(p) : rel;
}
