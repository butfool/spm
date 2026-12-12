import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { projectsDir } from "../config.js";
import { canonical, ensureSymlink, isSymlink, readLink } from "../fsutil.js";
import {
  LOCAL_MANIFEST_FILENAME,
  MANIFEST_FILENAME,
  anyManifestExists,
  manifestExists,
} from "./manifest.js";

export interface ProjectRoot {
  /** The registry symlink recording this root. */
  entryPath: string;
  /** The directory holding the manifest pair. */
  dir: string;
  state: "live" | "dangling";
}

export interface ForeignProjectRoot {
  entryPath: string;
}

export interface ProjectRoots {
  roots: ProjectRoot[];
  foreign: ForeignProjectRoot[];
}

/**
 * Records one project as a machine-level clean root.
 *
 * The registry records directories: the symlink points at whichever file of the
 * pair exists, and everything that reads the registry works from the directory,
 * because a project can keep its whole manifest in the machine-local overlay.
 */
export function registerProjectManifest(manifestDir: string): void {
  if (!anyManifestExists(manifestDir)) return;

  const file = manifestExists(manifestDir) ? MANIFEST_FILENAME : LOCAL_MANIFEST_FILENAME;
  const target = path.join(canonical(manifestDir), file);
  const key = createHash("sha256").update(target).digest("hex").slice(0, 16);
  fs.mkdirSync(projectsDir(), { recursive: true });
  ensureSymlink(target, path.join(projectsDir(), key));
}

/** Lists project roots without following foreign entries in the registry. */
export function listProjectRoots(): ProjectRoots {
  const roots: ProjectRoot[] = [];
  const foreign: ForeignProjectRoot[] = [];

  for (const name of readNames(projectsDir())) {
    const entryPath = path.join(projectsDir(), name);
    if (!isSymlink(entryPath)) {
      foreign.push({ entryPath });
      continue;
    }

    const target = readLink(entryPath)!;
    const file = path.basename(target);
    if (file !== MANIFEST_FILENAME && file !== LOCAL_MANIFEST_FILENAME) {
      foreign.push({ entryPath });
      continue;
    }

    const dir = path.dirname(target);
    roots.push({
      entryPath,
      dir,
      state: anyManifestExists(dir) ? "live" : "dangling",
    });
  }

  return { roots, foreign };
}

/** Removes a dangling registry symlink after rechecking its ownership and state. */
export function removeDanglingProjectRoot(root: ProjectRoot): void {
  if (root.state !== "dangling") {
    throw new Error(`refusing to remove live project root ${root.entryPath}`);
  }
  if (path.dirname(path.resolve(root.entryPath)) !== path.resolve(projectsDir())) {
    throw new Error(`project root is outside the registry: ${root.entryPath}`);
  }
  if (!isSymlink(root.entryPath)) {
    throw new Error(`project root is no longer a symlink: ${root.entryPath}`);
  }
  if (anyManifestExists(root.dir)) {
    throw new Error(`project root is no longer dangling: ${root.entryPath}`);
  }
  fs.unlinkSync(root.entryPath);
}

function readNames(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}
