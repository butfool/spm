import os from "node:os";
import path from "node:path";
import { expandPath, spmHome } from "../config.js";
import { SpmError } from "../errors.js";
import { canonical } from "../fsutil.js";
import { parseCoordinate, type Coordinate } from "./coordinate.js";
import { anyManifestExists, readManifestView, type ManifestView } from "./manifest.js";
import {
  listProjectRoots,
  removeDanglingProjectRoot,
  type ProjectRoot,
} from "./project-registry.js";
import {
  aliasTable,
  assertNoProjectAliases,
  declarationConflict,
  repositoryLayers,
  type AliasTable,
} from "./registry.js";
import {
  listCachedSources,
  pathSourceEntry,
  removeCachedSource,
  type CachedSource,
  type CachedSourceKind,
} from "./source.js";

export type CleanEntryState = "referenced" | "declared" | "unused" | "broken" | "foreign";
export type CleanAction = "kept" | "would-remove" | "removed";

/** A directory whose manifest pair was analyzed. */
export interface CleanRoot {
  scope: "global" | "project";
  /** The directory holding the pair. */
  path: string;
  /** The files that exist there, as read. */
  files: string[];
}

export interface CleanEntry {
  kind: CachedSourceKind;
  id: string;
  path: string;
  target: string | null;
  state: CleanEntryState;
  action: CleanAction;
  references: string[];
  declarations: string[];
}

export interface DanglingRootResult {
  entryPath: string;
  dir: string;
  action: "would-remove" | "removed";
}

export interface UnusedDeclaration {
  name: string;
  target?: string;
  command: string;
}

export interface CleanResult {
  dryRun: boolean;
  roots: CleanRoot[];
  entries: CleanEntry[];
  danglingRoots: DanglingRootResult[];
  foreignRoots: string[];
  unusedRepositories: UnusedDeclaration[];
  unusedAliases: UnusedDeclaration[];
  removed: string[];
  pending: number;
}

interface LoadedRoot extends CleanRoot {
  view: ManifestView;
  aliases: AliasTable;
}

interface Marks {
  references: Map<string, Set<string>>;
  declarations: Map<string, Set<string>>;
  usedRepositories: Set<string>;
  usedAliases: Set<string>;
}

/** Analyzes all roots, then removes unreachable managed cache entries. */
export async function cleanSources(dryRun: boolean): Promise<CleanResult> {
  const projectRoots = listProjectRoots();
  const roots = loadRoots(projectRoots.roots);
  const marks = markRoots(roots);
  const cached = await listCachedSources();
  const analyzed = cached.map((source) => ({
    source,
    entry: classifySource(source, marks, dryRun),
  }));
  const entries = analyzed.map(({ entry }) => entry);
  const danglingRoots = projectRoots.roots
    .filter((root) => root.state === "dangling")
    .map((root) => ({
      entryPath: root.entryPath,
      dir: root.dir,
      action: dryRun ? "would-remove" as const : "removed" as const,
    }));

  const unusedRepositories = unusedGlobalRepositories(roots, marks.usedRepositories);
  const unusedAliases = unusedGlobalAliases(roots, marks.usedAliases);
  const pending = entries.filter((entry) => entry.state === "unused").length + danglingRoots.length;

  if (!dryRun) {
    for (const { source, entry } of analyzed) {
      if (entry.state === "unused") removeCachedSource(source);
    }
    for (const root of projectRoots.roots) {
      if (root.state === "dangling") removeDanglingProjectRoot(root);
    }
  }

  return {
    dryRun,
    roots: roots.map(({ path: rootPath, scope, files }) => ({ path: rootPath, scope, files })),
    entries,
    danglingRoots,
    foreignRoots: projectRoots.foreign.map((entry) => entry.entryPath),
    unusedRepositories,
    unusedAliases,
    removed: entries
      .filter((entry) => entry.action === "removed")
      .map((entry) => `${entry.kind}:${entry.id}`),
    pending,
  };
}

/**
 * Loads every manifest pair the cache has to answer to: the global pair and
 * every registered project pair.
 *
 * A root is a directory, not a file: both `skills.yaml` and its machine-local
 * overlay count as statements about what the cache is still needed for, and a
 * declaration made in an overlay has to be reported with the file that makes it.
 */
function loadRoots(projectRoots: ProjectRoot[]): LoadedRoot[] {
  const candidates: { dir: string; scope: "global" | "project" }[] = [];
  if (anyManifestExists(spmHome())) candidates.push({ dir: spmHome(), scope: "global" });

  for (const root of projectRoots) {
    if (root.state === "live") candidates.push({ dir: root.dir, scope: "project" });
  }

  const seen = new Set<string>();
  const loaded: LoadedRoot[] = [];
  for (const candidate of candidates) {
    const identity = canonical(candidate.dir);
    if (seen.has(identity)) continue;
    seen.add(identity);

    const view = readManifestView(candidate.dir);
    if (view.files.length === 0) {
      throw new SpmError(`clean root disappeared while it was being read: ${candidate.dir}`);
    }
    assertNoProjectAliases(view.base, candidate.scope === "global", view.baseFile);

    if (candidate.scope === "project") {
      const layerSet = repositoryLayers(view, false);
      for (const name of Object.keys(view.manifest.repositories)) {
        const conflict = declarationConflict(name, layerSet);
        if (conflict === null) continue;
        throw new SpmError(
          `${view.fileForRepository(name)} declares local repository "${name}" differently from ${conflict.global.file}`,
        );
      }
    }

    loaded.push({
      scope: candidate.scope,
      path: view.dir,
      files: view.files,
      view,
      aliases: aliasTable(view, candidate.scope === "global"),
    });
  }

  return loaded.sort((a, b) => a.path.localeCompare(b.path));
}

function markRoots(roots: LoadedRoot[]): Marks {
  const references = new Map<string, Set<string>>();
  const declarations = new Map<string, Set<string>>();
  const usedRepositories = new Set<string>();
  const usedAliases = new Set<string>();
  const globalRoot = roots.find((root) => root.scope === "global") ?? null;

  for (const root of roots) {
    for (const name of Object.keys(root.view.manifest.repositories)) {
      addMark(declarations, sourceKey("local", name), root.view.fileForRepository(name));
    }

    const baseDir = root.scope === "global" ? os.homedir() : root.path;
    for (const entry of root.view.manifest.skills) {
      markCoordinate(
        parseCoordinate(entry),
        root.view.fileForSkill(entry),
        baseDir,
        root,
        globalRoot,
        references,
        usedRepositories,
        usedAliases,
      );
    }
  }

  return { references, declarations, usedRepositories, usedAliases };
}

function markCoordinate(
  coordinate: Coordinate,
  file: string,
  baseDir: string,
  root: LoadedRoot,
  globalRoot: LoadedRoot | null,
  references: Map<string, Set<string>>,
  usedRepositories: Set<string>,
  usedAliases: Set<string>,
): void {
  if (coordinate.type === "local") {
    addMark(references, sourceKey("local", coordinate.repository), file);
    const scopeOwnsName =
      root.view.manifest.repositories[coordinate.repository] !== undefined;
    if (!scopeOwnsName && globalRoot?.view.manifest.repositories[coordinate.repository] !== undefined) {
      usedRepositories.add(coordinate.repository);
    }
    return;
  }

  if (coordinate.type === "github") {
    addMark(references, sourceKey("github", coordinate.repository), file);
    return;
  }

  if (coordinate.type === "path") {
    const absolute = expandPath(coordinate.dir, baseDir);
    addMark(references, sourceKey("path", path.basename(pathSourceEntry(absolute))), file);
    return;
  }

  if (coordinate.type !== "alias") {
    throw new Error(`unsupported coordinate type: ${coordinate.type}`);
  }

  usedAliases.add(coordinate.name);
  const alias = root.aliases.get(coordinate.name);
  if (alias === undefined) {
    throw new SpmError(
      `${file} uses unknown alias "${coordinate.name}"`,
      `Define it with \`spm alias add ${coordinate.name} <skill>\`.`,
    );
  }
  markCoordinate(
    parseCoordinate(alias.target),
    file,
    alias.baseDir,
    root,
    globalRoot,
    references,
    usedRepositories,
    usedAliases,
  );
}

function classifySource(source: CachedSource, marks: Marks, dryRun: boolean): CleanEntry {
  const key = sourceKey(source.kind, source.id);
  const references = [...(marks.references.get(key) ?? [])].sort();
  const declarations = [...(marks.declarations.get(key) ?? [])].sort();

  let state: CleanEntryState;
  if (!source.managed) state = "foreign";
  else if (!source.healthy && (references.length > 0 || declarations.length > 0)) state = "broken";
  else if (references.length > 0) state = "referenced";
  else if (declarations.length > 0) state = "declared";
  else state = "unused";

  return {
    kind: source.kind,
    id: source.id,
    path: source.path,
    target: source.target,
    state,
    action: state === "unused" ? (dryRun ? "would-remove" : "removed") : "kept",
    references,
    declarations,
  };
}

/**
 * Declarations that no coordinate uses, restricted to the committed global file.
 *
 * The suggestion is a `spm repository remove`, which edits that file only, so a
 * name an overlay declares is left out: there is no command that would drop it.
 */
function unusedGlobalRepositories(
  roots: LoadedRoot[],
  used: Set<string>,
): UnusedDeclaration[] {
  const base = roots.find((root) => root.scope === "global")?.view.base;
  if (base === undefined) return [];
  return Object.keys(base.repositories)
    .filter((name) => !used.has(name))
    .sort()
    .map((name) => ({ name, command: `spm repository remove ${name}` }));
}

function unusedGlobalAliases(roots: LoadedRoot[], used: Set<string>): UnusedDeclaration[] {
  const base = roots.find((root) => root.scope === "global")?.view.base;
  if (base === undefined) return [];
  return Object.entries(base.aliases)
    .filter(([name]) => !used.has(name))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, target]) => ({ name, target, command: `spm alias remove ${name}` }));
}

function addMark(map: Map<string, Set<string>>, key: string, root: string): void {
  const values = map.get(key) ?? new Set<string>();
  values.add(root);
  map.set(key, values);
}

function sourceKey(kind: CachedSourceKind, id: string): string {
  return `${kind}:${id}`;
}
