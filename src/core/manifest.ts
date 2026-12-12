import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { SpmError } from "../errors.js";
import { writeFileAtomic } from "../fsutil.js";
import {
  COORDINATE_HINT,
  formatCoordinate,
  namesWholeRepository,
  parseCoordinate,
  readCoordinate,
  repositoryKey,
  tryParseCoordinate,
  validAliasName,
  validRepositoryName,
  type Coordinate,
} from "./coordinate.js";
import { validSkillName } from "./discover.js";

/** Manifest filename, both for projects and for the global scope. */
export const MANIFEST_FILENAME = "skills.yaml";

/**
 * The machine-local overlay that sits next to a manifest.
 *
 * spm reads this file and never writes it: it exists so that declarations that
 * only make sense on one machine — an absolute path into a checkout, a skill
 * kept out of the committed list — can be stated without touching the file
 * that gets committed and synced. Its sections are the ones `skills.yaml` has,
 * merged on top of it.
 */
export const LOCAL_MANIFEST_FILENAME = "skills.local.yaml";

/**
 * A locally registered repository.
 *
 * Github repositories have no declaration: `owner/name` already identifies
 * them, so nothing about them needs recording next to the manifest.
 */
export const LocalRepositorySchema = z.object({
  type: z.literal("local"),
  path: z.string().min(1),
});

export type LocalRepositoryDecl = z.infer<typeof LocalRepositorySchema>;

/**
 * The manifest schema. Unknown keys are refused, because a typo such as
 * `repositorie:` would otherwise silently drop every declaration under it and
 * surface later as a baffling "unknown local repository". (`skill-repository.yaml`
 * goes the other way on purpose: those files belong to third parties.)
 */
export const ManifestSchema = z.strictObject({
  /**
   * Where declared skills get linked. Empty means "inherit settings.yaml",
   * then the built-in default. Relative entries resolve against this
   * manifest's directory.
   */
  installDirs: z.array(z.string().min(1)).default([]),
  /**
   * Local repositories, keyed by the name skills are declared against. A
   * project lists the ones only it needs; the global manifest doubles as the
   * machine-level registry.
   */
  repositories: z.record(z.string(), LocalRepositorySchema).default({}),
  /**
   * Machine-level names for single skills, keyed by the name a coordinate uses.
   *
   * An alias exists so a project can install a skill that lives outside every
   * repository without repeating where it is. Its value must name one skill;
   * naming a whole repository is `repositories:`'s job.
   */
  aliases: z.record(z.string(), z.string().min(1)).default({}),
  /**
   * Skills another tool installs into the same directories.
   *
   * spm neither creates nor removes entries under these names: the list is a
   * statement about who owns the name, so that a directory such as
   * `.agents/skills` can be shared with clients that bring their own skills.
   * A name here may not also be provided by `skills:`.
   */
  external: z.array(z.string().min(1)).default([]),
  /** The declared skills, each a `<type>:<repository>:<skill>` coordinate. */
  skills: z.array(z.string().min(1)).default([]),
});

export type Manifest = z.infer<typeof ManifestSchema>;

export function manifestPath(dir: string): string {
  return path.join(dir, MANIFEST_FILENAME);
}

export function localManifestPath(dir: string): string {
  return path.join(dir, LOCAL_MANIFEST_FILENAME);
}

/** Whether the committed manifest exists in `dir`. */
export function manifestExists(dir: string): boolean {
  return fs.existsSync(manifestPath(dir));
}

/** Whether `dir` carries a machine-local overlay. */
export function localManifestExists(dir: string): boolean {
  return fs.existsSync(localManifestPath(dir));
}

/** Whether `dir` carries either manifest file. */
export function anyManifestExists(dir: string): boolean {
  return manifestExists(dir) || localManifestExists(dir);
}

/** Reads the committed manifest of `dir`; null when the file is absent. */
export function readManifest(dir: string): Manifest | null {
  return readManifestFile(manifestPath(dir));
}

/** Reads the machine-local overlay of `dir`; null when the file is absent. */
export function readLocalManifest(dir: string): Manifest | null {
  return readManifestFile(localManifestPath(dir));
}

/**
 * Reads one manifest file. Returns null when it is absent; throws a SpmError
 * when it exists but is malformed, since silently proceeding on a partial
 * manifest would install the wrong set of skills.
 */
function readManifestFile(file: string): Manifest | null {
  if (!fs.existsSync(file)) return null;

  const raw = fs.readFileSync(file, "utf8");
  let parsed: unknown;
  try {
    parsed = parseYaml(raw) ?? {};
  } catch (err) {
    throw new SpmError(`${file} is not valid YAML: ${(err as Error).message}`);
  }

  const result = ManifestSchema.safeParse(parsed);
  if (!result.success) {
    throw new SpmError(
      `${file} is invalid: ${z.prettifyError(result.error)}`,
      `Run \`spm init\` to start from a clean manifest.`,
    );
  }

  checkRepositories(file, result.data);
  checkAliases(file, result.data);
  checkExternal(file, result.data);
  checkCoordinates(file, result.data);
  return result.data;
}

/** The names a manifest declares as another tool's, as the errors name them. */
export interface ExternalSkills {
  names: ReadonlySet<string>;
  /** The file declaring a name, for messages. */
  fileFor(name: string): string;
}

/**
 * The exclusion set of a scope, together with where it came from.
 *
 * The file travels with the set because every refusal this set causes has to
 * tell the user which file to edit, and "skills.yaml" alone is ambiguous once
 * a machine-local overlay can carry the same list.
 */
export function externalSkills(view: ManifestView): ExternalSkills {
  return {
    names: new Set(view.manifest.external),
    fileFor: (name) => view.fileForExternal(name),
  };
}

/**
 * Repository names become path segments under the source cache, so a name
 * carrying a slash or starting with a dot would register outside it. The
 * character check in `validRepositoryName` is what keeps a hand-written
 * manifest from writing links anywhere on disk.
 */
function checkRepositories(file: string, manifest: Manifest): void {
  for (const name of Object.keys(manifest.repositories)) {
    if (validRepositoryName(name)) continue;
    throw new SpmError(
      `${file} declares the unusable repository name "${name}"`,
      "Names may contain letters, digits, dots, dashes and underscores, may not start with a dot, and may not be local or github.",
    );
  }
}

/**
 * An alias name becomes a coordinate segment, and its value must name exactly
 * one skill. Both are checked here, so a hand-written manifest fails on the
 * line that is wrong instead of at the first install.
 */
function checkAliases(file: string, manifest: Manifest): void {
  for (const [name, target] of Object.entries(manifest.aliases)) {
    if (!validAliasName(name)) {
      throw new SpmError(
        `${file} declares the unusable alias name "${name}"`,
        "Names may contain letters, digits, dots, dashes and underscores, may not start with a dot, and may not be local, github, path or alias.",
      );
    }

    const parsed = readCoordinate(target);
    if (!parsed.ok) {
      throw new SpmError(
        `${file} declares the alias "${name}" as "${target}": ${parsed.reason}`,
        COORDINATE_HINT,
      );
    }

    if (parsed.coordinate.type === "alias") {
      throw new SpmError(
        `${file} declares the alias "${name}" as another alias`,
        "An alias names a skill, not another name. Point it at the skill itself.",
      );
    }

    if (namesWholeRepository(parsed.coordinate)) {
      throw new SpmError(
        `${file} declares the alias "${name}" as a whole repository: "${target}"`,
        "An alias names one skill. Register a repository to name a directory of them.",
      );
    }
  }
}

/**
 * An external name becomes a path segment under every install directory, so it
 * follows the same rules as a skill name. A name that could leave the
 * directory is refused here, before any command gets to build a path from it.
 */
function checkExternal(file: string, manifest: Manifest): void {
  for (const name of manifest.external) {
    if (validSkillName(name)) continue;
    throw new SpmError(
      `${file} declares the unusable external skill name "${name}"`,
      "External names follow the same rules as skill names: lowercase letters, digits, dots, dashes and underscores, and no leading dot.",
    );
  }
}

function checkCoordinates(file: string, manifest: Manifest): void {
  for (const entry of manifest.skills) {
    const parsed = readCoordinate(entry);
    if (!parsed.ok) {
      throw new SpmError(
        `${file} declares an invalid skill coordinate "${entry}": ${parsed.reason}`,
        COORDINATE_HINT,
      );
    }
  }
}

/** The manifest's skill entries as parsed coordinates. */
export function manifestCoordinates(manifest: Manifest): Coordinate[] {
  return manifest.skills.map(parseCoordinate);
}

/** The default manifest, which every writer and every absent layer starts from. */
export function emptyManifest(): Manifest {
  return { installDirs: [], repositories: {}, aliases: {}, external: [], skills: [] };
}

/**
 * One manifest file's contribution to a scope's effective manifest.
 *
 * A layer that does not exist yet is still a layer, because it is where a write
 * goes; `present` is what tells the two cases apart.
 */
export interface ManifestLayer {
  file: string;
  manifest: Manifest;
  present: boolean;
}

/**
 * A scope's effective manifest, plus the file each declaration came from.
 *
 * Every message that tells someone which file to edit reads the file through
 * this object. The rule the merge follows is that a later layer states the same
 * thing more specifically: it overrides a name it repeats, and adds everything
 * else.
 */
export interface ManifestView {
  /** Least specific layer first. The first layer is where writes go. */
  layers: ManifestLayer[];
  /** The merged manifest every command resolves against. */
  manifest: Manifest;
  /** The committed manifest as written, which is what commands edit. */
  base: Manifest;
  /** Layer files that exist on disk, least specific first. */
  files: string[];
  /** The file spm writes: the committed skills.yaml. */
  baseFile: string;
  /** The directory both layers live in. */
  dir: string;
  /** The same layers with the committed manifest replaced. */
  withBase(manifest: Manifest): ManifestView;
  fileForSkill(entry: string): string;
  fileForExternal(name: string): string;
  fileForRepository(name: string): string;
  fileForAlias(name: string): string;
}

/**
 * Reads a directory's manifest pair and merges it into one effective manifest.
 *
 * Both files may be absent: the result is then an empty manifest whose
 * `baseFile` is where `spm add` will create it.
 */
export function readManifestView(dir: string): ManifestView {
  const base = readManifest(dir);
  const local = readLocalManifest(dir);

  return mergeLayers([
    { file: manifestPath(dir), manifest: base ?? emptyManifest(), present: base !== null },
    { file: localManifestPath(dir), manifest: local ?? emptyManifest(), present: local !== null },
  ]);
}

/** A view over an empty, absent manifest pair rooted at `dir`. */
export function emptyManifestView(dir: string): ManifestView {
  return mergeLayers([
    { file: manifestPath(dir), manifest: emptyManifest(), present: false },
  ]);
}

/**
 * Merges layers that belong to one scope, later layers stating more specific
 * versions of what earlier ones say.
 *
 * A list section (`installDirs`, `external`, `skills`) is the union of the
 * layers, in the order they were declared, so a machine-local overlay can only
 * widen this machine's set. A name-keyed section (`repositories`, `aliases`) is
 * overridden entry by entry, so an overlay can point one name somewhere else
 * without restating the rest.
 */
export function mergeLayers(layers: ManifestLayer[]): ManifestView {
  const first = layers[0];
  if (first === undefined) throw new Error("mergeLayers needs at least one layer");

  const installDirs: string[] = [];
  const repositories: Record<string, LocalRepositoryDecl> = {};
  const aliases: Record<string, string> = {};
  const skills: string[] = [];
  const external: string[] = [];

  const repositoryFiles = new Map<string, string>();
  const aliasFiles = new Map<string, string>();
  const skillFiles = new Map<string, string>();
  const externalFiles = new Map<string, string>();

  for (const layer of layers) {
    const manifest = layer.manifest;

    for (const entry of manifest.installDirs) {
      if (!installDirs.includes(entry)) installDirs.push(entry);
    }

    for (const [name, decl] of Object.entries(manifest.repositories)) {
      repositories[name] = decl;
      repositoryFiles.set(name, layer.file);
    }

    for (const [name, target] of Object.entries(manifest.aliases)) {
      aliases[name] = target;
      aliasFiles.set(name, layer.file);
    }

    for (const name of manifest.external) {
      if (external.includes(name)) continue;
      external.push(name);
      externalFiles.set(name, layer.file);
    }

    for (const entry of manifest.skills) {
      // Redundancy inside one file is `addSkillEntry`'s business, settled when
      // it writes. Across layers nothing is dropped: an overlay naming a whole
      // repository does not delete the committed file's individual declarations
      // from the view, which would misreport which file states what. A skill
      // reached twice from the same directory installs once.
      if (skills.includes(entry)) continue;
      skills.push(entry);
      skillFiles.set(entry, layer.file);
    }
  }

  const manifest: Manifest = {
    installDirs,
    repositories,
    aliases,
    external: external.sort((a, b) => a.localeCompare(b)),
    skills,
  };

  return {
    layers,
    manifest,
    base: first.manifest,
    files: layers.filter((layer) => layer.present).map((layer) => layer.file),
    baseFile: first.file,
    dir: path.dirname(first.file),
    withBase: (next) => mergeLayers([{ ...first, manifest: next }, ...layers.slice(1)]),
    fileForSkill: (entry) => skillFiles.get(entry) ?? first.file,
    fileForExternal: (name) => externalFiles.get(name) ?? first.file,
    fileForRepository: (name) => repositoryFiles.get(name) ?? first.file,
    fileForAlias: (name) => aliasFiles.get(name) ?? first.file,
  };
}

/**
 * Shared YAML output options. `lineWidth: 0` turns off folding, which would
 * otherwise split a long path across two lines and make the file look broken
 * to anyone reading it.
 */
export const YAML_OUTPUT = { lineWidth: 0 } as const;

/**
 * Writes a manifest with deterministic ordering — repository names and skill
 * coordinates sorted — so that `spm add` produces a small diff instead of
 * shuffling the file. Omits empty sections rather than writing `repositories: {}`.
 */
export function writeManifest(dir: string, manifest: Manifest): void {
  fs.mkdirSync(dir, { recursive: true });

  const out: Record<string, unknown> = {};

  if (manifest.installDirs.length > 0) {
    out["installDirs"] = manifest.installDirs;
  }

  const names = Object.keys(manifest.repositories).sort();
  if (names.length > 0) {
    const repositories: Record<string, unknown> = {};
    for (const name of names) {
      repositories[name] = {
        type: "local",
        path: manifest.repositories[name]!.path,
      };
    }
    out["repositories"] = repositories;
  }

  const aliasNames = Object.keys(manifest.aliases).sort();
  if (aliasNames.length > 0) {
    const aliases: Record<string, string> = {};
    for (const name of aliasNames) {
      aliases[name] = manifest.aliases[name]!;
    }
    out["aliases"] = aliases;
  }

  const external = [...new Set(manifest.external)].sort((a, b) => a.localeCompare(b));
  if (external.length > 0) {
    out["external"] = external;
  }

  if (manifest.skills.length > 0) {
    out["skills"] = [...manifest.skills].sort((a, b) => a.localeCompare(b));
  }

  writeFileAtomic(manifestPath(dir), stringifyYaml(out, YAML_OUTPUT));
}

/**
 * Adds a skill coordinate, keeping the list free of redundancy.
 *
 * The redundancy worth avoiding is a repository being named both wholesale and
 * piecemeal: `local:mine:*` next to `local:mine:pdf-fill` says nothing extra,
 * and having both makes it unclear which one a reader should edit. So a
 * whole-repository entry subsumes the individual ones, and an individual entry
 * a whole-repository entry already covers is dropped.
 *
 * Subsumption only ever happens between coordinates of the same repository. A
 * `path:` entry names one directory, so it can never stand for another
 * coordinate.
 */
export function addSkillEntry(manifest: Manifest, coordinate: Coordinate): boolean {
  const key = formatCoordinate(coordinate);
  if (manifest.skills.includes(key)) return false;

  const sameSource = (parsed: Coordinate | null): boolean =>
    parsed !== null && repositoryKey(parsed) === repositoryKey(coordinate);

  const covers = manifest.skills.some((entry) => {
    const parsed = tryParseCoordinate(entry);
    return parsed !== null && sameSource(parsed) && namesWholeRepository(parsed);
  });

  if (!namesWholeRepository(coordinate) && covers) {
    return false; // Already covered by the whole-repository entry.
  }

  if (namesWholeRepository(coordinate)) {
    manifest.skills = manifest.skills.filter(
      (entry) => !sameSource(tryParseCoordinate(entry)),
    );
  }

  manifest.skills.push(key);
  return true;
}

/** Removes every entry identical to `coordinate`. Returns true on a removal. */
export function removeSkillEntry(manifest: Manifest, coordinate: Coordinate): boolean {
  const key = formatCoordinate(coordinate);
  return removeSkillEntries(manifest, (entry) => entry === key) > 0;
}

/** Removes every entry `match` accepts. Returns how many went. */
export function removeSkillEntries(
  manifest: Manifest,
  match: (entry: string) => boolean,
): number {
  const before = manifest.skills.length;
  manifest.skills = manifest.skills.filter((entry) => !match(entry));
  return before - manifest.skills.length;
}

/** Registers a local repository declaration, reporting whether it changed. */
export function upsertRepository(
  manifest: Manifest,
  name: string,
  decl: LocalRepositoryDecl,
): boolean {
  const existing = manifest.repositories[name];
  if (existing && existing.path === decl.path && existing.type === decl.type) {
    return false;
  }
  manifest.repositories[name] = decl;
  return true;
}

/** Registers an alias, reporting whether it changed. */
export function upsertAlias(manifest: Manifest, name: string, target: string): boolean {
  if (manifest.aliases[name] === target) return false;
  manifest.aliases[name] = target;
  return true;
}
