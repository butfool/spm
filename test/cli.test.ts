import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram, run } from "../src/cli/index.js";
import { registerLocal } from "../src/core/source.js";
import { manifestPath } from "../src/core/manifest.js";
import { clearHome, entries, tmpdir, useTempHome, writeSkill, writeSkillFile } from "./helpers.js";

let home: string;
let project: string;
let previousCwd: string;

/**
 * A terminal with a person behind it, standing in for stdin during one
 * `spm()` call.
 *
 * Answers are handed over one at a time, each only after the question asking
 * for it has been written, the way a terminal delivers them. Feeding every
 * line at once would let readline swallow the answers that arrive while no
 * question is pending. When the lines run out the input ends, the way Ctrl-D
 * ends a real terminal.
 */
let fakeStdin: (PassThrough & { isTTY?: boolean | undefined }) | undefined;
let pendingAnswers: string[] = [];
let answered = 0;

function ttyStream(lines: string[]): PassThrough & { isTTY?: boolean | undefined } {
  const stream: PassThrough & { isTTY?: boolean | undefined } = new PassThrough();
  stream.isTTY = true;
  fakeStdin = stream;
  pendingAnswers = lines;
  answered = 0;
  return stream;
}

/** Hands the next answer to the waiting terminal stream, or ends it. */
function answer(chunk: string): void {
  if (fakeStdin === undefined || !chunk.includes("Register")) return;
  if (answered < pendingAnswers.length) fakeStdin.write(pendingAnswers[answered++]!);
  else fakeStdin.end();
}

/**
 * Runs the CLI the way `src/cli.ts` does, capturing both output streams.
 *
 * `run` returns the exit code instead of setting `process.exitCode`, so the
 * assertions here read exactly what a shell would see.
 *
 * Unless a `ttyStream` was provided, stdin is made non-interactive: a test run
 * is not a terminal, and a command that would ask a question has to say so
 * rather than wait for an answer nobody can give.
 */
async function spm(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];

  const stdout = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: string | Uint8Array): boolean => {
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      out.push(text);
      answer(text);
      return true;
    });
  const stderr = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk: string | Uint8Array): boolean => {
      err.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    });

  const savedStdin = Object.getOwnPropertyDescriptor(process, "stdin");
  const savedIsTTY = process.stdin.isTTY;
  if (fakeStdin !== undefined) {
    Object.defineProperty(process, "stdin", { value: fakeStdin, configurable: true });
  } else {
    (process.stdin as { isTTY?: boolean }).isTTY = false;
  }

  try {
    const code = await run(["node", "spm", ...args]);
    return { code, stdout: out.join(""), stderr: err.join("") };
  } finally {
    if (fakeStdin !== undefined && savedStdin !== undefined) {
      Object.defineProperty(process, "stdin", savedStdin);
      fakeStdin.end();
      fakeStdin = undefined;
    } else {
      (process.stdin as { isTTY?: boolean }).isTTY = savedIsTTY;
    }
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

function writeManifest(projectDir: string, body: string): void {
  fs.writeFileSync(path.join(projectDir, "skills.yaml"), body, "utf8");
}

function readManifest(projectDir: string): string {
  return fs.readFileSync(path.join(projectDir, "skills.yaml"), "utf8");
}

function globalManifest(): string {
  return fs.readFileSync(path.join(home, "skills.yaml"), "utf8");
}

/**
 * Makes the fake $HOME a canonical path, the way a real home directory is.
 *
 * `os.tmpdir()` sits behind the `/var` symlink on macOS, so a directory under
 * it has two spellings. A command comparing the working directory against
 * `$HOME` would read them as different places and record an absolute path.
 */
function canonicalHome(): string {
  const real = fs.realpathSync(home);
  process.env["HOME"] = real;
  return real;
}

beforeEach(() => {
  ({ home } = useTempHome());
  project = tmpdir("spm-cli-project");
  previousCwd = process.cwd();
  process.chdir(project);
});

afterEach(() => {
  process.chdir(previousCwd);
  clearHome();
});

describe("the command line", () => {
  it("reports the version from package.json", () => {
    const pkg = JSON.parse(
      fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version: string };

    expect(buildProgram().version()).toBe(pkg.version);
  });
});

describe("confining installs", () => {
  it("refuses a manifest that installs outside its own tree", async () => {
    const repo = tmpdir("spm-cli-outside-repo");
    writeSkill(repo, "ssh-persist", "authorized_keys");
    const outside = tmpdir("spm-cli-outside");

    // A committed manifest is untrusted input: it must not be able to write a
    // link into ~/.ssh or anywhere else on the machine.
    writeManifest(
      project,
      `installDirs:\n  - ${outside}\nskills:\n  - path:${path.join(repo, "ssh-persist")}\n`,
    );

    const result = await spm("install");

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/is outside/);
    expect(entries(outside)).toEqual([]);
  });

  it("refuses an inherited settings default that lies outside the project", async () => {
    fs.writeFileSync(
      path.join(home, "settings.yaml"),
      'installDirs:\n  - "~/.agents/skills"\n',
      "utf8",
    );

    const result = await spm("init");

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/is outside/);
    expect(fs.existsSync(path.join(project, "skills.yaml"))).toBe(false);
  });
});

describe("the machine-level registry", () => {
  it("records a local repository in the global manifest and serves every project from it", async () => {
    const repo = tmpdir("spm-cli-registry");
    writeSkill(repo, "good", "good");
    writeSkill(repo, "other", "other");

    const added = await spm("repository", "add", repo, "--name", "mine");

    expect(added.code).toBe(0);
    expect(added.stdout).toContain("registered");
    expect(globalManifest()).toContain("mine:");
    expect(globalManifest()).toContain("type: local");
    expect(globalManifest()).toContain(repo);

    // A project names the repository by name; the path is not repeated.
    writeManifest(project, "installDirs:\n  - .agents/skills\nskills:\n  - local:mine:*\n");
    const installed = await spm("install");

    expect(installed.code).toBe(0);
    expect(entries(path.join(project, ".agents/skills"))).toEqual(["good", "other"]);
  });

  it("writes only the coordinate when the repository is already registered globally", async () => {
    const repo = tmpdir("spm-cli-shared");
    writeSkill(repo, "good", "good");
    await spm("repository", "add", repo, "--name", "mine");

    const result = await spm("add", "mine:good");

    expect(result.code).toBe(0);
    expect(readManifest(project)).toContain("local:mine:good");
    expect(readManifest(project)).not.toContain("repositories:");
  });

  it("forgets a repository on request", async () => {
    const repo = tmpdir("spm-cli-forget");
    writeSkill(repo, "good", "good");
    await spm("repository", "add", repo, "--name", "mine");

    const removed = await spm("repository", "remove", "mine");

    expect(removed.code).toBe(0);
    expect(globalManifest()).not.toContain("mine:");
    expect(fs.existsSync(path.join(home, "sources", "local", "mine"))).toBe(false);
  });

  it("refuses a name already pointing elsewhere", async () => {
    const first = tmpdir("spm-cli-first");
    const second = tmpdir("spm-cli-second");
    writeSkill(first, "one", "one");
    writeSkill(second, "two", "two");
    await spm("repository", "add", first, "--name", "mine");

    const clash = await spm("repository", "add", second, "--name", "mine");

    expect(clash.code).toBe(1);
    expect(clash.stderr).toMatch(/already registered/);
  });

  it("names a repository that is not registered", async () => {
    const result = await spm("add", "mine:good");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('unknown repository "mine"');
  });

  it("keeps the machine-level registry when a global skill is removed", async () => {
    const repo = tmpdir("spm-cli-global");
    writeSkill(repo, "good", "good");
    await spm("repository", "add", repo, "--name", "mine");
    await spm("add", "-g", "mine:good");

    const result = await spm("remove", "-g", "local:mine:good");

    expect(result.code).toBe(0);
    expect(globalManifest()).not.toContain("local:mine:good");
    // The registration is a machine-level statement, not a dependency.
    expect(globalManifest()).toContain("mine:");
    expect(globalManifest()).toContain("type: local");
  });
});

describe("declaring skills", () => {
  it("records the declaration next to the dependency for a local path", async () => {
    const repo = tmpdir("spm-cli-path");
    writeSkill(repo, "good", "good");

    const result = await spm("add", repo, "--name", "mine");

    expect(result.code).toBe(0);
    expect(readManifest(project)).toContain("repositories:");
    expect(readManifest(project)).toContain("type: local");
    expect(readManifest(project)).toContain("local:mine:*");
    expect(entries(path.join(project, ".agents/skills"))).toEqual(["good"]);
  });

  it("drops a coordinate and its links on remove", async () => {
    const repo = tmpdir("spm-cli-remove");
    writeSkill(repo, "good", "good");
    writeSkill(repo, "other", "other");
    await spm("repository", "add", repo, "--name", "mine");
    writeManifest(
      project,
      "installDirs:\n  - .agents/skills\nskills:\n  - local:mine:good\n  - local:mine:other\n",
    );
    await spm("install");

    const result = await spm("remove", "local:mine:good");

    expect(result.code).toBe(0);
    expect(readManifest(project)).toContain("local:mine:other");
    expect(readManifest(project)).not.toContain("local:mine:good");
    expect(entries(path.join(project, ".agents/skills"))).toEqual(["other"]);
  });

  it("reports a skill a whole-repository entry is providing", async () => {
    const repo = tmpdir("spm-cli-covered");
    writeSkill(repo, "good", "good");
    await spm("repository", "add", repo, "--name", "mine");
    writeManifest(project, "installDirs:\n  - .agents/skills\nskills:\n  - local:mine:*\n");

    const result = await spm("remove", "good");

    expect(result.code).toBe(0);
    expect(result.stderr).toContain('comes from the whole-repository entry "local:mine:*"');
  });

  it("drops a project-level declaration nothing refers to any more", async () => {
    const repo = tmpdir("spm-cli-project-local");
    writeSkill(repo, "good", "good");
    await spm("add", repo, "--name", "mine");
    expect(readManifest(project)).toContain("repositories:");

    const result = await spm("remove", "local:mine:*");

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("dropped the unused local repository declaration");
    expect(readManifest(project)).not.toContain("repositories:");
    expect(entries(path.join(project, ".agents/skills"))).toEqual([]);
  });

  it("lists the declared skills with the repository each came from", async () => {
    const repo = tmpdir("spm-cli-list");
    writeSkill(repo, "good", "good");
    await spm("repository", "add", repo, "--name", "mine");
    writeManifest(project, "installDirs:\n  - .agents/skills\nskills:\n  - local:mine:*\n");
    await spm("install");

    const result = await spm("list", "--json");
    const parsed = JSON.parse(result.stdout) as {
      skills: { name: string; source: string }[];
    };

    expect(result.code).toBe(0);
    expect(parsed.skills.map((skill) => skill.name)).toEqual(["good"]);
    expect(parsed.skills[0]!.source).toBe("local:mine");
  });
});

describe("installing a skill by path", () => {
  it("records the directory instead of registering a source", async () => {
    const lone = writeSkill(tmpdir("spm-cli-lone"), "", "lone");

    const result = await spm("add", lone);

    expect(result.code).toBe(0);
    expect(readManifest(project)).toContain(`path:${lone}`);
    expect(readManifest(project)).not.toContain("repositories:");
    expect(entries(path.join(project, ".agents/skills"))).toEqual(["lone"]);
    // Nothing was registered on this machine.
    expect(fs.existsSync(path.join(home, "sources", "local"))).toBe(false);
  });

  it("accepts the path: form and stays out of the search scope", async () => {
    const lone = writeSkill(tmpdir("spm-cli-lone2"), "", "lone2");
    writeManifest(project, `installDirs:\n  - .agents/skills\nskills:\n  - path:${lone}\n`);

    const installed = await spm("install");

    expect(installed.code).toBe(0);
    expect(entries(path.join(project, ".agents/skills"))).toEqual(["lone2"]);

    const listed = await spm("list", "--json");
    const parsed = JSON.parse(listed.stdout) as { skills: { name: string; source: string }[] };
    expect(parsed.skills).toHaveLength(1);
    expect(parsed.skills[0]).toMatchObject({ name: "lone2", source: `path:${lone}` });

    // A path coordinate registers nothing, so it is not searchable.
    const found = await spm("find", "lone2");
    expect(found.stdout).not.toContain("lone2");
  });

  it("installs a skill inside a registered repository by path", async () => {
    const repo = tmpdir("spm-cli-nested");
    writeSkill(repo, "one", "one");
    await spm("repository", "add", repo, "--name", "mine");

    const result = await spm("add", path.join(repo, "one"));

    expect(result.code).toBe(0);
    expect(readManifest(project)).toContain(`path:${path.join(repo, "one")}`);
    expect(readManifest(project)).not.toContain("repositories:");
    expect(entries(path.join(project, ".agents/skills"))).toEqual(["one"]);
  });

  it("drops the declaration and the link on remove", async () => {
    const lone = writeSkill(tmpdir("spm-cli-lone3"), "", "lone3");
    await spm("add", lone);

    const removed = await spm("remove", lone);

    expect(removed.code).toBe(0);
    expect(readManifest(project)).not.toContain("path:");
    expect(entries(path.join(project, ".agents/skills"))).toEqual([]);
  });

  it("refuses to register a skill directory as a repository", async () => {
    const lone = writeSkill(tmpdir("spm-cli-lone4"), "", "lone4");

    const result = await spm("repository", "add", lone, "--name", "lone4");

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/is a skill directory, not a repository/);
    expect(fs.existsSync(path.join(home, "sources", "local"))).toBe(false);
    expect(fs.existsSync(path.join(home, "skills.yaml"))).toBe(false);
  });

  it("refuses a name for a skill directory, which has none to give", async () => {
    const lone = writeSkill(tmpdir("spm-cli-lone6"), "", "lone6");

    const result = await spm("add", lone, "--name", "mine");

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/--name does not apply/);
  });

  it("explains a declaration that points a repository at a skill directory", async () => {
    const lone = writeSkill(tmpdir("spm-cli-lone5"), "", "lone5");
    writeManifest(
      project,
      `installDirs:\n  - .agents/skills\nrepositories:\n  lone5:\n    type: local\n    path: "${lone}"\nskills:\n  - local:lone5:lone5\n`,
    );

    const result = await spm("install");

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/is a skill directory, not a repository/);
    expect(result.stderr).toMatch(/spm add path:/);
  });
});

describe("aliases", () => {
  it("defines a name once and installs it in a project", async () => {
    const lone = writeSkill(tmpdir("spm-cli-alias"), "", "mine");

    const defined = await spm("alias", "add", "mine", `path:${lone}`);

    expect(defined.code).toBe(0);
    expect(defined.stdout).toContain("defined alias mine");
    expect(globalManifest()).toContain("mine:");

    const added = await spm("add", "alias:mine");

    expect(added.code).toBe(0);
    expect(readManifest(project)).toContain("alias:mine");
    expect(entries(path.join(project, ".agents/skills"))).toEqual(["mine"]);
  });

  it("does not answer a bare name, because the two tables are separate", async () => {
    const lone = writeSkill(tmpdir("spm-cli-alias2"), "", "mine");
    await spm("alias", "add", "mine", `path:${lone}`);

    const result = await spm("add", "mine");

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/no skill named "mine"/);
  });

  it("lists the table", async () => {
    const one = writeSkill(tmpdir("spm-cli-alias3a"), "", "one");
    const two = writeSkill(tmpdir("spm-cli-alias3b"), "", "two");
    await spm("alias", "add", "one", `path:${one}`);
    await spm("alias", "add", "two", `path:${two}`);

    const text = await spm("alias", "list");
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("2 aliases");
    expect(text.stdout).toContain(one);

    const json = await spm("alias", "list", "--json");
    const table = JSON.parse(json.stdout) as {
      aliases: { name: string; target: string; declaredIn: string }[];
    };
    expect(table.aliases.map(({ name, target }) => ({ name, target }))).toEqual([
      { name: "one", target: `path:${one}` },
      { name: "two", target: `path:${two}` },
    ]);
    expect(table.aliases.every((alias) => alias.declaredIn === manifestPath(home))).toBe(true);
  });

  it("refuses a name that could not be a coordinate segment", async () => {
    const lone = writeSkill(tmpdir("spm-cli-alias4"), "", "mine");

    const result = await spm("alias", "add", "path", `path:${lone}`);

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/not a usable alias name/);
  });

  it("refuses a target that names a whole repository", async () => {
    const repo = tmpdir("spm-cli-alias5");
    writeSkill(repo, "one", "one");
    await spm("repository", "add", repo, "--name", "mine");

    const result = await spm("alias", "add", "everything", "local:mine:*");

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/whole repository/);
  });

  it("checks a path target before recording it", async () => {
    const result = await spm("alias", "add", "mine", "path:/nowhere/at/all");

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/is not a directory/);
    expect(fs.existsSync(path.join(home, "skills.yaml"))).toBe(false);
  });

  it("stores a relative path target as an absolute one", async () => {
    const lone = writeSkill(tmpdir("spm-cli-alias6"), "", "mine");

    // Relative to the project, which is where nobody would want it resolved
    // from: the table is machine-level.
    const result = await spm("alias", "add", "mine", `path:${path.relative(project, lone)}`);

    expect(result.code).toBe(0);
    const stored = /mine: (.*)/.exec(globalManifest())![1]!.trim().replace(/^path:/, "");
    expect(path.isAbsolute(stored)).toBe(true);
    expect(fs.realpathSync(stored)).toBe(fs.realpathSync(lone));
  });

  it("removes a name, but not while the global manifest installs it", async () => {
    const lone = writeSkill(tmpdir("spm-cli-alias7"), "", "mine");
    await spm("alias", "add", "mine", `path:${lone}`);
    await spm("add", "-g", "alias:mine");

    const refused = await spm("alias", "remove", "mine");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toMatch(/installs alias:mine/);

    await spm("rm", "-g", "alias:mine");
    const removed = await spm("alias", "remove", "mine");

    expect(removed.code).toBe(0);
    expect(globalManifest()).not.toContain("mine:");
  });

  it("refuses aliases in a project manifest", async () => {
    writeManifest(project, "aliases:\n  mine: path:/x\nskills: []\n");

    const result = await spm("list");

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/declares aliases: mine/);
    expect(result.stderr).toMatch(/skills\.local\.yaml/);
  });
});

describe("reporting a skipped SKILL.md", () => {
  it("add: installs the usable skills, names the skipped file, and fails", async () => {
    const repo = tmpdir("spm-cli-mixed");
    writeSkill(repo, "good", "good");
    writeSkillFile(repo, "broken", "---\nname: Broken\ndescription: x\n---\n");
    writeManifest(project, "installDirs:\n  - .agents/skills\nskills: []\n");

    const result = await spm("add", repo);

    expect(result.code).toBe(1);
    expect(fs.existsSync(path.join(project, ".agents/skills/good"))).toBe(true);
    expect(result.stderr).toContain("broken/SKILL.md");
    expect(result.stderr).toMatch(/may only contain lowercase letters/);
    expect(result.stderr).toContain("1 SKILL.md file skipped");
  });

  it("add: does not register a directory that exposes no usable skill", async () => {
    const empty = tmpdir("spm-cli-no-skill");
    writeSkillFile(empty, "broken", "---\nname: Broken\ndescription: x\n---\n");

    const result = await spm("add", empty);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("broken/SKILL.md");
    // The registration would serve nothing but errors, so there is none.
    expect(fs.existsSync(path.join(home, "sources", "local"))).toBe(false);
    expect(fs.existsSync(path.join(project, "skills.yaml"))).toBe(false);
  });

  it("repository add: does not claim success for a directory with no usable skill", async () => {
    const repo = tmpdir("spm-cli-unusable");
    writeSkillFile(repo, "broken", "---\nname: Broken\ndescription: x\n---\n");

    const result = await spm("repository", "add", repo);

    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain("registered");
    expect(result.stderr).toContain("broken/SKILL.md");
    expect(fs.existsSync(path.join(home, "sources"))).toBe(true);
    expect(fs.existsSync(path.join(home, "sources", "local"))).toBe(false);
  });

  it("repository add: registers a usable directory without complaint", async () => {
    const repo = tmpdir("spm-cli-usable");
    writeSkill(repo, "good", "good");

    const result = await spm("repository", "add", repo, "--name", "usable");

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("registered");
    expect(result.stderr).toBe("");
  });

  it("repository add: asks for the name and uses the answer", async () => {
    const repo = path.join(tmpdir("spm-cli-asked"), "Obsidian");
    writeSkill(repo, "good", "good");
    ttyStream(["notes\n"]);

    const result = await spm("repository", "add", repo);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("registered notes");
    expect(globalManifest()).toContain("notes:");
    expect(fs.existsSync(path.join(home, "sources", "local", "notes"))).toBe(true);
    expect(fs.existsSync(path.join(home, "sources", "local", "Obsidian"))).toBe(false);
  });

  it("repository add: offers the directory name and accepts it on an empty answer", async () => {
    const repo = path.join(tmpdir("spm-cli-default"), "Obsidian");
    writeSkill(repo, "good", "good");
    ttyStream(["\n"]);

    const result = await spm("repository", "add", repo);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("registered Obsidian");
    expect(result.stdout).toContain("[Obsidian]");
    expect(fs.existsSync(path.join(home, "sources", "local", "Obsidian"))).toBe(true);
  });

  it("repository add: keeps asking while the name is taken", async () => {
    const first = tmpdir("spm-cli-taken");
    const second = path.join(tmpdir("spm-cli-taken-again"), "second");
    writeSkill(first, "one", "one");
    writeSkill(second, "two", "two");
    await spm("repository", "add", first, "--name", "mine");

    // The empty answer falls back to the directory name, which is free, so the
    // taken name has to be replaced before the command can continue.
    ttyStream(["mine\n", "\n"]);
    const result = await spm("repository", "add", second);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('local repository "mine" is already registered');
    expect(result.stdout).toContain("registered second");
    expect(globalManifest()).toContain("second:");
  });

  it("repository add: refuses to pick a name on a machine that cannot ask", async () => {
    const repo = tmpdir("spm-cli-noname");
    writeSkill(repo, "good", "good");

    const result = await spm("repository", "add", repo);

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/no name given/);
    expect(result.stderr).toMatch(/--name/);
    expect(fs.existsSync(path.join(home, "sources", "local"))).toBe(false);
    expect(fs.existsSync(path.join(home, "skills.yaml"))).toBe(false);
  });

  it("repository add: refuses a name the global manifest already declares elsewhere", async () => {
    const first = tmpdir("spm-cli-declared");
    const second = tmpdir("spm-cli-declared-again");
    writeSkill(first, "one", "one");
    writeSkill(second, "two", "two");
    await spm("repository", "add", first, "--name", "mine");

    // A declaration can outlive its link: a hand-written global manifest, or a
    // machine whose cache directory was cleared, looks exactly like this.
    fs.rmSync(path.join(home, "sources", "local", "mine"));

    const clash = await spm("repository", "add", second, "--name", "mine");

    expect(clash.code).toBe(1);
    expect(clash.stderr).toMatch(/already declared in .*skills\.yaml/);
    expect(globalManifest()).toContain(first);
    expect(fs.existsSync(path.join(home, "sources", "local", "mine"))).toBe(false);
  });

  it("repository add: records a path that reads back as the directory it ran in", async () => {
    const root = canonicalHome();
    const repo = path.join(root, "Code", "Roles");
    writeSkill(repo, "good", "good");
    process.chdir(repo);

    const added = await spm("repository", "add", ".", "--name", "roles");

    expect(added.code).toBe(0);
    expect(globalManifest()).toMatch(/path: ['"]?~\/Code\/Roles/);
  });

  it("add -g: a relative path is stored against the directory that reads it", async () => {
    const root = canonicalHome();
    const repo = path.join(root, "Code", "Roles");
    writeSkill(repo, "good", "good");
    process.chdir(repo);

    const added = await spm("add", ".", "-g");

    expect(added.code).toBe(0);
    expect(globalManifest()).toMatch(/path: ['"]?~\/Code\/Roles/);

    // A machine holding only the manifest has to land on the same directory:
    // resolving `.` against $HOME would register the home directory itself.
    const link = path.join(home, "sources", "local", "Roles");
    fs.rmSync(link);
    const restored = await spm("i", "-g");

    expect(restored.code).toBe(0);
    expect(fs.realpathSync(link)).toBe(fs.realpathSync(repo));
  });

  it("add -g: a directory outside $HOME is stored as an absolute path", async () => {
    const repo = tmpdir("spm-cli-outside-home");
    writeSkill(repo, "good", "good");
    process.chdir(repo);

    const added = await spm("add", ".", "-g");

    expect(added.code).toBe(0);
    expect(globalManifest()).toMatch(/path: ['"]?\//);

    const link = path.join(home, "sources", "local", path.basename(repo));
    fs.rmSync(link);
    const restored = await spm("i", "-g");

    expect(restored.code).toBe(0);
    expect(fs.realpathSync(link)).toBe(fs.realpathSync(repo));
  });

  it("repository list --json: keeps stdout parseable and still fails", async () => {
    const repo = tmpdir("spm-cli-listed");
    writeSkill(repo, "good", "good");
    writeSkillFile(repo, "broken", "---\nname: Broken\ndescription: x\n---\n");
    registerLocal(repo, "listed");

    const result = await spm("repository", "list", "--json");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("broken/SKILL.md");
    expect(() => JSON.parse(result.stdout)).not.toThrow();
  });

  it("doctor: reports a declared skill whose file became unusable and fails", async () => {
    const repo = tmpdir("spm-cli-doctor");
    writeSkillFile(repo, "ghost", "---\nname: Ghost\ndescription: x\n---\n");
    registerLocal(repo, "broken");
    writeManifest(
      project,
      `installDirs:\n  - .agents/skills\nrepositories:\n  broken:\n    type: local\n    path: "${repo}"\nskills:\n  - local:broken:ghost\n`,
    );

    const result = await spm("doctor");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("ghost/SKILL.md");
    expect(result.stderr).toMatch(/may only contain lowercase letters/);
  });

  it("doctor: reports a repository whose directory vanished exactly once", async () => {
    const repo = tmpdir("spm-cli-vanished");
    writeSkill(repo, "good", "good");
    await spm("add", repo, "--name", "gone");
    fs.rmSync(repo, { recursive: true, force: true });

    const result = await spm("doctor");

    // One root cause, one diagnosis: a declaration check plus a discovery
    // failure would report the same thing twice and make the totals lie.
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("1 error, 0 warnings");
    expect(result.stderr).toMatch(/local:gone:\* is not available/);
    expect(result.stderr).toContain("spm repository add <path> --name gone");
  });

  it("doctor: warnings alone leave the run successful", async () => {
    const repo = tmpdir("spm-cli-warn");
    writeSkill(repo, "good", "good");
    writeManifest(
      project,
      `installDirs:\n  - .agents/skills\nskills:\n  - path:${path.join(repo, "good")}\n`,
    );

    const result = await spm("doctor");

    // The install directory does not exist yet, which is a warning, not a
    // failure: `spm i` creates it.
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("0 errors, 1 warning");
  });

  it("install: a manifest whose skills are all usable still succeeds", async () => {
    const repo = tmpdir("spm-cli-clean");
    writeSkill(repo, "good", "good");
    writeManifest(
      project,
      `installDirs:\n  - .agents/skills\nrepositories:\n  fixture:\n    type: local\n    path: "${repo}"\nskills:\n  - local:fixture:*\n`,
    );

    const result = await spm("install");

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("linked");
    expect(result.stderr).toBe("");
  });
});

describe("external skills", () => {
  /** A repository of two skills, one of which another tool installs. */
  function setupExternal(): string {
    const repo = tmpdir("spm-cli-external");
    writeSkill(repo, "own-skill", "own-skill");
    writeSkill(repo, "auto-skill", "auto-skill");
    registerLocal(repo, "fixture");
    return repo;
  }

  function writeExternalManifest(repo: string, external: string, skills: string): void {
    writeManifest(
      project,
      `installDirs:\n  - .agents/skills\nrepositories:\n  fixture:\n    type: local\n    path: "${repo}"\nexternal:\n${external}skills:\n${skills}`,
    );
  }

  function installDir(): string {
    return path.join(project, ".agents/skills");
  }

  it("list: marks the excluded names as external and keeps them out of the link report", async () => {
    const repo = setupExternal();
    writeExternalManifest(repo, "  - auto-skill\n", "  - local:fixture:*\n");

    const result = await spm("list");

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("own-skill");
    expect(result.stdout).toMatch(/auto-skill\s+external\s+not managed by spm/);

    const json = JSON.parse((await spm("list", "--json")).stdout) as {
      external: { name: string }[];
      skills: { name: string }[];
    };
    expect(json.external.map((entry) => entry.name)).toEqual(["auto-skill"]);
    expect(json.skills.map((s) => s.name)).toEqual(["own-skill"]);
  });

  it("add: refuses an external name and leaves the manifest untouched", async () => {
    const repo = setupExternal();
    writeExternalManifest(repo, "  - auto-skill\n", "  - local:fixture:*\n");
    const before = readManifest(project);

    const result = await spm("add", "local:fixture:auto-skill");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('skill "auto-skill" is declared external');
    expect(readManifest(project)).toBe(before);
  });

  it("add: refuses a bare name the exclusion owns before looking at any repository", async () => {
    const repo = setupExternal();
    writeExternalManifest(repo, "  - auto-skill\n", "  - local:fixture:*\n");

    const result = await spm("add", "auto-skill");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("is declared external");
    expect(result.stderr).toContain("skills.yaml");
  });

  it("install: links only the skills spm owns", async () => {
    const repo = setupExternal();
    writeExternalManifest(repo, "  - auto-skill\n", "  - local:fixture:*\n");

    const result = await spm("i");

    expect(result.code).toBe(0);
    expect(entries(installDir())).toEqual(["own-skill"]);
  });

  it("doctor: an external skill that is gone is a warning, and its presence is healthy", async () => {
    const repo = setupExternal();
    writeExternalManifest(repo, "  - auto-skill\n", "  - local:fixture:*\n");
    expect((await spm("i")).code).toBe(0);

    const missing = await spm("doctor");
    expect(missing.code).toBe(0);
    expect(missing.stdout).toContain("0 errors, 1 warning");
    expect(missing.stdout).toContain('external skill "auto-skill" is missing');

    fs.mkdirSync(path.join(installDir(), "auto-skill"));
    const healthy = await spm("doctor");
    expect(healthy.code).toBe(0);
    expect(healthy.stdout).toContain("healthy");
    expect(healthy.stdout).toContain("1 external");
  });

  it("doctor: a link spm left on an external name is an error that --fix removes", async () => {
    const repo = setupExternal();
    writeManifest(
      project,
      `installDirs:\n  - .agents/skills\nrepositories:\n  fixture:\n    type: local\n    path: "${repo}"\nskills:\n  - local:fixture:*\n`,
    );
    expect((await spm("i")).code).toBe(0);
    // The name changes owner while spm's link is still on disk.
    writeExternalManifest(repo, "  - auto-skill\n", "  - local:fixture:*\n");

    const doctor = await spm("doctor");
    expect(doctor.code).toBe(1);
    expect(doctor.stderr).toContain("is a link spm created on an external skill name");

    const frozen = await spm("i", "--frozen");
    expect(frozen.code).toBe(1);
    expect(frozen.stderr).toContain("sits on an external skill name");

    const listed = await spm("list");
    expect(listed.stderr).toContain("link(s) spm created sit on external skill names");

    const json = JSON.parse((await spm("list", "--json")).stdout) as {
      externalLinks: { name: string; path: string }[];
    };
    expect(json.externalLinks.map((link) => link.name)).toEqual(["auto-skill"]);
    expect(json.externalLinks[0]!.path).toBe(
      path.join(fs.realpathSync(installDir()), "auto-skill"),
    );

    const fixed = await spm("doctor", "--fix");
    expect(fixed.code).toBe(0);
    expect(entries(installDir())).toEqual(["own-skill"]);
  });

  it("doctor and install: a name declared twice is an error", async () => {
    const repo = setupExternal();
    writeExternalManifest(repo, "  - auto-skill\n", "  - local:fixture:auto-skill\n");

    const doctor = await spm("doctor");
    expect(doctor.code).toBe(1);
    expect(doctor.stderr).toContain("is declared external");

    const install = await spm("i");
    expect(install.code).toBe(1);
    expect(install.stderr).toContain("cannot install it");
  });

  it("remove: says an external name is out of spm's hands", async () => {
    const repo = setupExternal();
    writeExternalManifest(repo, "  - auto-skill\n", "  - local:fixture:*\n");

    const result = await spm("rm", "auto-skill");

    expect(result.code).toBe(0);
    expect(result.stderr).toContain("is declared external, so spm does not manage it");
  });
});

describe("the machine-local overlay", () => {
  function writeOverlay(dir: string, body: string): string {
    const file = path.join(dir, "skills.local.yaml");
    fs.writeFileSync(file, body, "utf8");
    return file;
  }

  function readOverlay(dir: string): string {
    return fs.readFileSync(path.join(dir, "skills.local.yaml"), "utf8");
  }

  /** A skill directory the overlay can name without any registration. */
  function loneSkill(name = "lone"): string {
    return writeSkill(tmpdir(`spm-cli-${name}`), "", name);
  }

  it("installs from an overlay alone, without ever creating skills.yaml", async () => {
    const dir = loneSkill();
    writeOverlay(project, `skills:\n  - path:${dir}\n`);

    const result = await spm("i");

    expect(result.code).toBe(0);
    expect(entries(path.join(project, ".agents/skills"))).toEqual(["lone"]);
    expect(fs.existsSync(path.join(project, "skills.yaml"))).toBe(false);

    const frozen = await spm("i", "--frozen");
    expect(frozen.code).toBe(0);
    expect(frozen.stdout).toContain("everything is in sync");
  });

  it("doctor names the two files when they disagree about a repository", async () => {
    const mine = tmpdir("spm-cli-overlay-disagree");
    writeSkill(mine, "alpha", "alpha");
    const other = tmpdir("spm-cli-overlay-disagree-other");
    writeSkill(other, "alpha", "alpha");

    fs.writeFileSync(
      path.join(home, "skills.yaml"),
      `repositories:\n  mine:\n    type: local\n    path: "${other}"\nskills: []\n`,
      "utf8",
    );
    writeOverlay(
      project,
      `repositories:\n  mine:\n    type: local\n    path: "${mine}"\nskills:\n  - local:mine:*\n`,
    );

    const result = await spm("doctor");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("is declared at two paths");
    expect(result.stderr).toContain(path.join(project, "skills.local.yaml"));
    expect(result.stderr).toContain("skills.yaml");
  });

  it("unions installDirs from both files", async () => {
    const dir = loneSkill();
    writeManifest(
      project,
      `installDirs:\n  - .agents/skills\nskills:\n  - path:${dir}\n`,
    );
    writeOverlay(project, "installDirs:\n  - .claude/skills\nskills: []\n");

    const json = JSON.parse((await spm("list", "--json")).stdout) as {
      installDirs: string[];
    };

    expect(json.installDirs.map((dirPath) => path.basename(path.dirname(dirPath)))).toEqual([
      ".agents",
      ".claude",
    ]);
  });

  it("add writes skills.yaml and leaves the overlay untouched", async () => {
    const dir = loneSkill();
    const overlay = `skills:\n  - path:${dir}\n`;
    writeManifest(project, "installDirs:\n  - .agents/skills\nskills: []\n");
    writeOverlay(project, overlay);

    const result = await spm("add", "path:" + loneSkill("extra"));

    expect(result.code).toBe(0);
    expect(readManifest(project)).toContain("extra");
    expect(readOverlay(project)).toBe(overlay);
  });

  it("add creates skills.yaml from an overlay-only project", async () => {
    const declared = loneSkill("declared");
    const overlay = `skills:\n  - path:${declared}\n`;
    writeOverlay(project, overlay);

    const result = await spm("add", "path:" + loneSkill("extra"));

    expect(result.code).toBe(0);
    expect(readManifest(project)).toContain("extra");
    expect(readManifest(project)).not.toContain("declared");
    expect(readOverlay(project)).toBe(overlay);
  });

  it("add says the overlay already owns the declaration instead of duplicating it", async () => {
    const dir = loneSkill();
    const entry = `path:${fs.realpathSync(dir)}`;
    writeOverlay(project, `skills:\n  - ${entry}\n`);

    const result = await spm("add", entry);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`is already declared in`);
    expect(result.stdout).toContain("skills.local.yaml");
    expect(fs.existsSync(path.join(project, "skills.yaml"))).toBe(false);
  });

  it("list names the file each declaration comes from", async () => {
    const dir = loneSkill();
    writeManifest(project, "installDirs:\n  - .agents/skills\nskills: []\n");
    writeOverlay(project, `skills:\n  - path:${dir}\n`);
    expect((await spm("i")).code).toBe(0);

    const listed = await spm("list");
    expect(listed.stdout).toMatch(/lone\s+ok\s+path:.*skills\.local\.yaml/);

    const json = JSON.parse((await spm("list", "--json")).stdout) as {
      manifests: string[];
      skills: { name: string; declaredIn: string }[];
    };
    expect(json.manifests).toEqual([
      path.join(fs.realpathSync(project), "skills.yaml"),
      path.join(fs.realpathSync(project), "skills.local.yaml"),
    ]);
    expect(json.skills).toEqual([
      {
        name: "lone",
        source: `path:${dir}`,
        declaredIn: path.join(fs.realpathSync(project), "skills.local.yaml"),
        targets: [{ dir: path.join(fs.realpathSync(project), ".agents/skills"), state: "ok" }],
      },
    ]);
  });

  it("remove refuses an overlay declaration and keeps the link", async () => {
    const dir = loneSkill();
    writeOverlay(project, `skills:\n  - path:${dir}\n`);
    expect((await spm("i")).code).toBe(0);

    const result = await spm("rm", "lone");

    expect(result.code).toBe(0);
    expect(result.stderr).toContain("is declared in");
    expect(result.stdout).toContain("spm never edits that file");
    expect(entries(path.join(project, ".agents/skills"))).toEqual(["lone"]);
    expect(readOverlay(project)).toContain("lone");
  });

  it("uses a project overlay's repositories and aliases", async () => {
    const repo = tmpdir("spm-cli-overlay-repo");
    writeSkill(repo, "alpha", "alpha");
    writeOverlay(
      project,
      `aliases:\n  mine-alpha: path:${path.join(repo, "alpha")}\nrepositories:\n  mine:\n    type: local\n    path: "${repo}"\nskills:\n  - local:mine:*\n`,
    );

    const result = await spm("i");

    expect(result.code).toBe(0);
    expect(entries(path.join(project, ".agents/skills"))).toEqual(["alpha"]);

    const info = await spm("info", `alias:mine-alpha`);
    expect(info.code).toBe(0);
    expect(info.stdout).toContain(`path     ${path.join(repo, "alpha")}`);
  });

  it("refuses a project alias stated in the committed file", async () => {
    writeManifest(project, `aliases:\n  mine: path:/x\nskills: []\n`);

    const result = await spm("list");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("declares aliases: mine");
    expect(result.stderr).toContain("skills.local.yaml");
  });

  it("refuses to write a global declaration the overlay already states", async () => {
    const repo = tmpdir("spm-cli-overlay-global");
    writeSkill(repo, "alpha", "alpha");
    fs.writeFileSync(
      path.join(home, "skills.local.yaml"),
      `repositories:\n  mine:\n    type: local\n    path: "${repo}"\nskills: []\n`,
      "utf8",
    );

    const repository = await spm("repository", "add", repo, "--name", "mine");
    expect(repository.code).toBe(1);
    expect(repository.stderr).toContain("is declared in");
    expect(repository.stderr).toContain("spm never edits skills.local.yaml");

    const alias = await spm("alias", "add", "mine", `local:mine:alpha`);
    expect(alias.code).toBe(0);

    fs.writeFileSync(
      path.join(home, "skills.local.yaml"),
      `aliases:\n  mine: local:mine:alpha\nrepositories:\n  mine:\n    type: local\n    path: "${repo}"\nskills: []\n`,
      "utf8",
    );
    const again = await spm("alias", "add", "mine", `local:mine:alpha`);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("spm never edits skills.local.yaml");
  });

  it("config reports where the global overlay lives", async () => {
    const json = JSON.parse((await spm("config", "--json")).stdout) as {
      globalOverlay: string;
    };
    expect(json.globalOverlay).toBe(path.join(home, "skills.local.yaml"));
  });
});
