import os from "node:os";
import path from "node:path";
import { expandPath, isInside, spmHome } from "../config.js";
import { SpmError } from "../errors.js";
import {
  LOCAL_MANIFEST_FILENAME,
  emptyManifest,
  localManifestPath,
  readLocalManifest,
  readManifest,
  readManifestView,
  upsertAlias,
  upsertRepository,
  writeManifest,
  type LocalRepositoryDecl,
  type Manifest,
  type ManifestView,
} from "./manifest.js";

/**
 * A local repository as declared by a manifest, with everything needed to
 * resolve its `path`.
 */
export interface DeclaredLocalRepository {
  name: string;
  /** The path exactly as written in the manifest. */
  path: string;
  /** Directory a relative `path` resolves against. */
  baseDir: string;
  /** The scope that declares it. */
  origin: "project" | "global";
  /** The file that declares it. */
  file: string;
}

/**
 * The two places a local repository can be declared.
 *
 * A project manifest carries the repositories only it needs; the global
 * manifest doubles as the machine-level registry, so a repository registered
 * once is usable from every project without being written down again.
 */
export interface RepositoryLayers {
  /** The declarations of the scope being operated on. */
  local: Map<string, DeclaredLocalRepository>;
  /** The global declarations. Identical to `local` when the scope is global. */
  global: Map<string, DeclaredLocalRepository>;
}

/**
 * The effective global manifest: `~/.config/spm/skills.yaml` merged with the
 * machine-local overlay next to it.
 */
export function globalManifestView(): ManifestView {
  return readManifestView(spmHome());
}

/** The committed global manifest, which is the only global file spm writes. */
export function readGlobalBaseManifest(): Manifest | null {
  return readManifest(spmHome());
}

function toMap(
  decls: Record<string, LocalRepositoryDecl>,
  baseDir: string,
  origin: "project" | "global",
  fileFor: (name: string) => string,
): Map<string, DeclaredLocalRepository> {
  return new Map(
    Object.entries(decls).map(([name, decl]) => [
      name,
      { name, path: decl.path, baseDir, origin, file: fileFor(name) },
    ]),
  );
}

/**
 * Builds the declaration layers for a scope.
 *
 * Each map already carries its scope's overlay: within one scope the
 * machine-local file states a name more specifically, so its declaration
 * replaces the committed one. The global manifest always resolves relative
 * paths against `$HOME`, because that is the directory its skills are installed
 * into. A project manifest resolves them against its own directory, so a
 * project moves with the repositories it names.
 */
export function repositoryLayers(view: ManifestView, global: boolean): RepositoryLayers {
  const globalView = global ? view : globalManifestView();
  const localBaseDir = global ? os.homedir() : view.dir;

  return {
    local: toMap(view.manifest.repositories, localBaseDir, global ? "global" : "project", (name) =>
      view.fileForRepository(name),
    ),
    global: toMap(globalView.manifest.repositories, os.homedir(), "global", (name) =>
      globalView.fileForRepository(name),
    ),
  };
}

/**
 * The declaration for `name`, project layer first.
 *
 * A name declared by both layers is not an error here: the project layer is
 * the more specific statement, and `spm doctor` reports the divergence.
 */
export function lookupLocalRepository(
  name: string,
  layers: RepositoryLayers,
): DeclaredLocalRepository | null {
  return layers.local.get(name) ?? layers.global.get(name) ?? null;
}

/** The absolute path a declaration points at. */
export function declarationPath(decl: DeclaredLocalRepository): string {
  return expandPath(decl.path, decl.baseDir);
}

/**
 * The path text to record for a repository at `abs`.
 *
 * The text has to read back as the same directory. A project manifest resolves
 * relative paths against its own directory, which is where the command ran, so
 * what the user typed already reads back correctly. The global manifest
 * resolves them against `$HOME`, which is rarely where the command ran, so
 * there the path is re-expressed against the directory it will be read from.
 */
export function repositoryPathText(
  spec: string,
  abs: string,
  global: boolean,
): string {
  if (!global) return spec;

  const home = os.homedir();
  if (abs === home) return "~";
  if (isInside(abs, home)) return `~/${path.relative(home, abs)}`;
  return abs;
}

/** True when both layers declare `name` at different paths. */
export function declarationConflict(
  name: string,
  layers: RepositoryLayers,
): { local: DeclaredLocalRepository; global: DeclaredLocalRepository } | null {
  const local = layers.local.get(name);
  const global = layers.global.get(name);
  if (!local || !global) return null;
  if (local.origin === "global") return null; // Same file, same statement.
  if (declarationPath(local) === declarationPath(global)) return null;
  return { local, global };
}

/**
 * Refuses a write to the committed global manifest that the machine-local
 * overlay would override.
 *
 * A declaration is only worth writing if reading it back gives the same answer.
 * When the overlay already speaks about the name, the write would be dead on
 * arrival, so the command stops and says which file to edit instead.
 */
function refuseOverlayName(name: string, section: "repository" | "alias"): void {
  const local = readLocalManifest(spmHome());
  if (local === null) return;

  const declared =
    section === "repository"
      ? local.repositories[name] !== undefined
      : local.aliases[name] !== undefined;
  if (!declared) return;

  const file = localManifestPath(spmHome());
  throw new SpmError(
    `${section === "repository" ? "local repository" : "alias"} "${name}" is declared in ${file}`,
    `spm never edits ${LOCAL_MANIFEST_FILENAME}. Change or remove the entry there; the overlay takes precedence over the committed manifest.`,
  );
}

/**
 * Registers a local repository in the machine-level registry, which is the
 * global manifest. Creates the file when it doesn't exist yet.
 */
export function declareRepository(name: string, path: string): boolean {
  refuseOverlayName(name, "repository");

  const manifest: Manifest = readGlobalBaseManifest() ?? emptyManifest();

  if (!upsertRepository(manifest, name, { type: "local", path })) return false;
  writeManifest(spmHome(), manifest);
  return true;
}

/** Removes a local repository from the machine-level registry. */
export function undeclareRepository(name: string): boolean {
  refuseOverlayName(name, "repository");

  const manifest = readGlobalBaseManifest();
  if (manifest === null) return false;
  if (manifest.repositories[name] === undefined) return false;

  delete manifest.repositories[name];
  writeManifest(spmHome(), manifest);
  return true;
}

/** The machine-level registry, as name → declaration. */
export function globalRepositories(): Map<string, DeclaredLocalRepository> {
  const view = globalManifestView();
  return toMap(view.manifest.repositories, os.homedir(), "global", (name) =>
    view.fileForRepository(name),
  );
}

/**
 * A machine-level name for one skill, with the file that defines it.
 *
 * `baseDir` is where a relative `path:` among its targets resolves. It is
 * `$HOME` for every global statement; a project's own overlay resolves against
 * the project, so a name defined there moves with the project.
 */
export interface DeclaredAlias {
  name: string;
  /** The coordinate the alias names, exactly as written. */
  target: string;
  baseDir: string;
  /** The file that defines it. */
  file: string;
}

/**
 * The alias table a scope resolves against.
 *
 * Names are machine-level, so a project sees the global table; its own overlay
 * is the more specific statement and wins over it. `files` lists what was
 * consulted, which is what an unknown name has to point at.
 */
export interface AliasTable {
  get(name: string): DeclaredAlias | undefined;
  values(): DeclaredAlias[];
  readonly size: number;
  readonly files: string[];
}

export function aliasTable(view: ManifestView, global: boolean): AliasTable {
  const entries = new Map<string, DeclaredAlias>();
  const files: string[] = [];

  const add = (source: ManifestView, baseDir: string): void => {
    files.push(...source.files);
    for (const [name, target] of Object.entries(source.manifest.aliases)) {
      entries.set(name, { name, target, baseDir, file: source.fileForAlias(name) });
    }
  };

  if (global) {
    add(view, os.homedir());
  } else {
    add(globalManifestView(), os.homedir());
    add(view, view.dir);
  }

  return {
    get: (name) => entries.get(name),
    values: () => [...entries.values()],
    get size() {
      return entries.size;
    },
    files,
  };
}

/** Defines an alias in the global manifest. Returns false when it was already there. */
export function declareAlias(name: string, target: string): boolean {
  refuseOverlayName(name, "alias");

  const manifest: Manifest = readGlobalBaseManifest() ?? emptyManifest();
  if (!upsertAlias(manifest, name, target)) return false;
  writeManifest(spmHome(), manifest);
  return true;
}

/** Removes an alias from the global manifest. */
export function undeclareAlias(name: string): boolean {
  refuseOverlayName(name, "alias");

  const manifest = readGlobalBaseManifest();
  if (manifest === null) return false;
  if (manifest.aliases[name] === undefined) return false;

  delete manifest.aliases[name];
  writeManifest(spmHome(), manifest);
  return true;
}

/** Refuses `aliases:` in a committed project manifest, where it does not belong. */
export function assertNoProjectAliases(manifest: Manifest, global: boolean, file: string): void {
  if (global) return;
  const names = Object.keys(manifest.aliases);
  if (names.length === 0) return;

  throw new SpmError(
    `${file} declares aliases: ${names.join(", ")}`,
    "An alias is a machine-level name, so a committed project manifest must not carry one. Define it in the global skills.yaml, or in this project's skills.local.yaml so it stays on this machine.",
  );
}
