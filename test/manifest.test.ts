import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isRepositoryCoordinate, parseCoordinate } from "../src/core/coordinate.js";
import {
  addSkillEntry,
  externalSkills,
  manifestCoordinates,
  manifestPath,
  mergeLayers,
  readManifest,
  readManifestView,
  removeSkillEntry,
  removeSkillEntries,
  upsertAlias,
  upsertRepository,
  writeManifest,
  type Manifest,
} from "../src/core/manifest.js";
import { readRepoManifest } from "../src/core/repo-manifest.js";
import { tmpdir } from "./helpers.js";

const empty = (): Manifest => ({
  installDirs: [],
  repositories: {},
  aliases: {},
  external: [],
  skills: [],
});

describe("manifest round-trip", () => {
  it("preserves repositories, skills, and installDirs", () => {
    const dir = tmpdir("spm-man");
    writeManifest(dir, {
      installDirs: [".agents/skills", ".claude/skills"],
      repositories: {
        mine: { type: "local", path: "/tmp/x" },
        other: { type: "local", path: "~/other" },
      },
      aliases: { pdf: "local:mine:pdf", "xmind-file": "path:~/xmind-file" },
      external: ["codex-reviewer", "claude-tasks"],
      skills: ["local:mine:*", "github:a/b:pdf-fill"],
    });

    const back = readManifest(dir);
    expect(back).not.toBeNull();
    expect(back!.installDirs).toEqual([".agents/skills", ".claude/skills"]);
    expect(back!.repositories["mine"]).toEqual({ type: "local", path: "/tmp/x" });
    expect(back!.repositories["other"]).toEqual({ type: "local", path: "~/other" });
    expect(back!.aliases["pdf"]).toBe("local:mine:pdf");
    expect(back!.aliases["xmind-file"]).toBe("path:~/xmind-file");
    expect(back!.external).toEqual(["claude-tasks", "codex-reviewer"]);
    expect(back!.skills).toEqual(["github:a/b:pdf-fill", "local:mine:*"]);
  });

  it("parses the declared coordinates through the same reader everything else uses", () => {
    const dir = tmpdir("spm-man");
    writeManifest(dir, {
      installDirs: [],
      repositories: {},
      aliases: {},
      external: [],
      skills: ["local:mine:*", "github:a/b:pdf"],
    });

    expect(
      manifestCoordinates(readManifest(dir)!).map((c) =>
        isRepositoryCoordinate(c) ? c.skill : c.type,
      ),
    ).toEqual(["pdf", "*"]);
  });

  it("returns null when the file is absent", () => {
    expect(readManifest(tmpdir("spm-man"))).toBeNull();
  });

  it("keeps a long path on one line instead of folding it", () => {
    const dir = tmpdir("spm-man");
    const longPath =
      "/Users/someone/Library/Application Support/tool/plugins/managed/kimi-cu/skills";

    writeManifest(dir, {
      installDirs: [],
      repositories: { "kimi-cu": { type: "local", path: longPath } },
      aliases: {},
      external: [],
      skills: [],
    });

    expect(fs.readFileSync(manifestPath(dir), "utf8")).toContain(longPath);
    expect(readManifest(dir)!.repositories["kimi-cu"]!.path).toBe(longPath);
  });

  it("writes deterministic output so diffs stay small", () => {
    const a = tmpdir("spm-man");
    const b = tmpdir("spm-man");

    writeManifest(a, {
      installDirs: [],
      repositories: { zeta: { type: "local", path: "/z" }, alpha: { type: "local", path: "/a" } },
      aliases: { zulu: "path:/z", alpha2: "path:/a" },
      external: ["zulu-skill", "alpha-skill"],
      skills: ["local:zeta:two", "local:alpha:one"],
    });
    writeManifest(b, {
      installDirs: [],
      repositories: { alpha: { type: "local", path: "/a" }, zeta: { type: "local", path: "/z" } },
      aliases: { alpha2: "path:/a", zulu: "path:/z" },
      external: ["alpha-skill", "zulu-skill"],
      skills: ["local:alpha:one", "local:zeta:two"],
    });

    expect(fs.readFileSync(manifestPath(a), "utf8")).toBe(
      fs.readFileSync(manifestPath(b), "utf8"),
    );
  });

  it("omits empty sections rather than writing them as null", () => {
    const dir = tmpdir("spm-man");
    writeManifest(dir, empty());
    expect(fs.readFileSync(manifestPath(dir), "utf8").trim()).toBe("{}");
  });

  it("rejects a repository entry carrying a type other than local", () => {
    const dir = tmpdir("spm-man");
    fs.writeFileSync(
      manifestPath(dir),
      "repositories:\n  remote:\n    type: github\n    path: /x\n",
      "utf8",
    );
    expect(() => readManifest(dir)).toThrow(/invalid/);
  });

  it("rejects a repository entry with no path", () => {
    const dir = tmpdir("spm-man");
    fs.writeFileSync(manifestPath(dir), "repositories:\n  mine:\n    type: local\n", "utf8");
    expect(() => readManifest(dir)).toThrow(/invalid/);
  });

  it("rejects a repository name that would escape the source cache", () => {
    const dir = tmpdir("spm-man");
    fs.writeFileSync(
      manifestPath(dir),
      'repositories:\n  "../evil":\n    type: local\n    path: /x\n',
      "utf8",
    );
    expect(() => readManifest(dir)).toThrow(/unusable repository name/);
  });

  it("rejects an unknown top-level key, naming it", () => {
    // The old format's `sources:` block: stripping it silently would drop
    // every repository declaration the user wrote.
    const dir = tmpdir("spm-man");
    fs.writeFileSync(manifestPath(dir), "sources:\n  mine:\n    path: /x\n", "utf8");
    expect(() => readManifest(dir)).toThrow(/Unrecognized key: "sources"/);
  });

  it("rejects a skill entry that is not a coordinate", () => {
    const dir = tmpdir("spm-man");
    fs.writeFileSync(manifestPath(dir), "skills:\n  - mine:pdf-fill\n", "utf8");
    expect(() => readManifest(dir)).toThrow(
      /invalid skill coordinate "mine:pdf-fill": 2 segments instead of 3/,
    );
  });

  it("rejects a coordinate whose type mismatches its repository", () => {
    const dir = tmpdir("spm-man");
    fs.writeFileSync(manifestPath(dir), "skills:\n  - github:mine:pdf\n", "utf8");
    expect(() => readManifest(dir)).toThrow(/not a github repository — expected owner\/name/);
  });

  it("rejects an alias name that could not be a coordinate segment", () => {
    const dir = tmpdir("spm-man");
    fs.writeFileSync(
      manifestPath(dir),
      'aliases:\n  "../evil": path:/x\n',
      "utf8",
    );
    expect(() => readManifest(dir)).toThrow(/unusable alias name/);
  });

  it("rejects an alias that names a whole repository", () => {
    const dir = tmpdir("spm-man");
    fs.writeFileSync(manifestPath(dir), "aliases:\n  mine: local:other:*\n", "utf8");
    expect(() => readManifest(dir)).toThrow(/as a whole repository/);
  });

  it("rejects an alias that names another alias", () => {
    const dir = tmpdir("spm-man");
    fs.writeFileSync(manifestPath(dir), "aliases:\n  mine: alias:other\n", "utf8");
    expect(() => readManifest(dir)).toThrow(/as another alias/);
  });

  it("rejects an alias whose target is not a coordinate", () => {
    const dir = tmpdir("spm-man");
    fs.writeFileSync(manifestPath(dir), "aliases:\n  mine: /plain/dir\n", "utf8");
    expect(() => readManifest(dir)).toThrow(/declares the alias "mine" as "\/plain\/dir"/);
  });
});

describe("addSkillEntry", () => {
  it("does not duplicate an identical coordinate", () => {
    const m = empty();
    expect(addSkillEntry(m, parseCoordinate("local:a:x"))).toBe(true);
    expect(addSkillEntry(m, parseCoordinate("local:a:x"))).toBe(false);
    expect(m.skills).toEqual(["local:a:x"]);
  });

  it("skips a skill a whole-repository entry already covers", () => {
    const m = empty();
    addSkillEntry(m, parseCoordinate("local:a:*"));
    expect(addSkillEntry(m, parseCoordinate("local:a:x"))).toBe(false);
    expect(m.skills).toEqual(["local:a:*"]);
  });

  it("replaces individual entries when the whole repository is added", () => {
    const m = empty();
    addSkillEntry(m, parseCoordinate("local:a:x"));
    addSkillEntry(m, parseCoordinate("local:a:y"));
    addSkillEntry(m, parseCoordinate("local:b:z"));
    addSkillEntry(m, parseCoordinate("local:a:*"));

    expect(m.skills).toContain("local:a:*");
    expect(m.skills).toContain("local:b:z");
    expect(m.skills).not.toContain("local:a:x");
    expect(m.skills).not.toContain("local:a:y");
  });

  it("keeps a local and a github repository of the same name apart", () => {
    const m = empty();
    addSkillEntry(m, parseCoordinate("local:b:*"));
    expect(addSkillEntry(m, parseCoordinate("github:a/b:x"))).toBe(true);
    expect(m.skills).toEqual(["local:b:*", "github:a/b:x"]);
  });

  it("never lets one path entry stand for another", () => {
    const m = empty();
    expect(addSkillEntry(m, parseCoordinate("path:/x/skills/pdf"))).toBe(true);
    expect(addSkillEntry(m, parseCoordinate("path:/x/skills/pdf"))).toBe(false);
    expect(addSkillEntry(m, parseCoordinate("path:/x/skills/other"))).toBe(true);
    expect(addSkillEntry(m, parseCoordinate("local:mine:*"))).toBe(true);
    expect(m.skills).toEqual([
      "path:/x/skills/pdf",
      "path:/x/skills/other",
      "local:mine:*",
    ]);
  });
});

describe("removeSkillEntry", () => {
  it("reports whether it changed anything", () => {
    const m: Manifest = {
      installDirs: [],
      repositories: {},
      aliases: {},
      external: [],
      skills: ["local:a:x", "local:b:y"],
    };
    expect(removeSkillEntry(m, parseCoordinate("local:a:x"))).toBe(true);
    expect(removeSkillEntry(m, parseCoordinate("local:a:x"))).toBe(false);
    expect(m.skills).toEqual(["local:b:y"]);
  });

  it("removes every entry a predicate accepts", () => {
    const m: Manifest = {
      installDirs: [],
      repositories: {},
      aliases: {},
      external: [],
      skills: ["local:a:x", "local:a:y", "local:b:z"],
    };
    expect(removeSkillEntries(m, (entry) => entry.startsWith("local:a:"))).toBe(2);
    expect(m.skills).toEqual(["local:b:z"]);
  });
});

describe("upsertRepository", () => {
  it("adds, updates, and reports no-op writes", () => {
    const m = empty();
    expect(upsertRepository(m, "mine", { type: "local", path: "/x" })).toBe(true);
    expect(upsertRepository(m, "mine", { type: "local", path: "/x" })).toBe(false);
    expect(upsertRepository(m, "mine", { type: "local", path: "/y" })).toBe(true);
    expect(m.repositories["mine"]).toEqual({ type: "local", path: "/y" });
  });
});

describe("upsertAlias", () => {
  it("adds, retargets, and reports no-op writes", () => {
    const m = empty();
    expect(upsertAlias(m, "md-lint", "path:/x/md-lint")).toBe(true);
    expect(upsertAlias(m, "md-lint", "path:/x/md-lint")).toBe(false);
    expect(upsertAlias(m, "md-lint", "path:/y/md-lint")).toBe(true);
    expect(m.aliases["md-lint"]).toBe("path:/y/md-lint");
  });

  it("keeps a repository and an alias of the same name apart", () => {
    const m = empty();
    upsertRepository(m, "md-lint", { type: "local", path: "/x" });
    expect(upsertAlias(m, "md-lint", "path:/y/md-lint")).toBe(true);
    expect(m.repositories["md-lint"]).toEqual({ type: "local", path: "/x" });
    expect(m.aliases["md-lint"]).toBe("path:/y/md-lint");
  });
});

describe("external skills", () => {
  it("rejects a name that could not be a path segment", () => {
    const dir = tmpdir("spm-man");
    fs.writeFileSync(manifestPath(dir), "external:\n  - ../escape\n", "utf8");

    expect(() => readManifest(dir)).toThrow(/unusable external skill name/);
  });

  it("writes the names sorted and deduplicated", () => {
    const dir = tmpdir("spm-man");
    writeManifest(dir, {
      installDirs: [],
      repositories: {},
      aliases: {},
      external: ["zeta-skill", "alpha-skill", "zeta-skill"],
      skills: [],
    });

    expect(readManifest(dir)!.external).toEqual(["alpha-skill", "zeta-skill"]);
    expect(fs.readFileSync(manifestPath(dir), "utf8")).toContain(
      "external:\n  - alpha-skill\n  - zeta-skill\n",
    );
  });

  it("answers with the names and the file that declares them", () => {
    const dir = tmpdir("spm-man");
    writeManifest(dir, {
      installDirs: [],
      repositories: {},
      aliases: {},
      external: ["codex-reviewer"],
      skills: [],
    });

    const declared = externalSkills(readManifestView(dir));

    expect([...declared.names]).toEqual(["codex-reviewer"]);
    expect(declared.fileFor("codex-reviewer")).toBe(manifestPath(dir));
  });
});

describe("repository manifest", () => {
  it("defaults when absent", () => {
    expect(readRepoManifest(tmpdir("spm-repo"))).toEqual({ exclude: [], maxDepth: 0 });
  });

  it("reads name, excludes, and depth", () => {
    const dir = tmpdir("spm-repo");
    fs.writeFileSync(
      path.join(dir, "skill-repository.yaml"),
      "name: mine\nexclude:\n  - drafts\nmaxDepth: 2\n",
      "utf8",
    );
    expect(readRepoManifest(dir)).toEqual({ name: "mine", exclude: ["drafts"], maxDepth: 2 });
  });

  it("ignores unknown keys, including legacy uuid fields", () => {
    const dir = tmpdir("spm-repo");
    fs.writeFileSync(
      path.join(dir, "skill-repository.yaml"),
      "id: 7f89021c-13d7-4f70-8c26-ae983922324e\nname: mine\nskills:\n  alpha:\n    id: abc\n",
      "utf8",
    );
    expect(readRepoManifest(dir)).toEqual({ name: "mine", exclude: [], maxDepth: 0 });
  });
});

describe("manifest layers", () => {
  function layer(file: string, manifest: Manifest, present = true) {
    return { file, manifest, present };
  }

  const overlayFile = (dir: string): string => path.join(dir, "skills.local.yaml");

  it("unions the list sections, committed entries first", () => {
    const dir = tmpdir("spm-man");
    const merged = mergeLayers([
      layer(manifestPath(dir), {
        ...empty(),
        installDirs: [".agents/skills"],
        external: ["zeta"],
        skills: ["local:mine:*"],
      }),
      layer(overlayFile(dir), {
        ...empty(),
        installDirs: [".claude/skills", ".agents/skills"],
        external: ["alpha", "zeta"],
        skills: ["local:other:*", "local:mine:*"],
      }),
    ]);

    expect(merged.manifest.installDirs).toEqual([".agents/skills", ".claude/skills"]);
    expect(merged.manifest.external).toEqual(["alpha", "zeta"]);
    expect(merged.manifest.skills).toEqual(["local:mine:*", "local:other:*"]);
  });

  it("lets the overlay state a name differently", () => {
    const dir = tmpdir("spm-man");
    const merged = mergeLayers([
      layer(manifestPath(dir), {
        ...empty(),
        repositories: {
          mine: { type: "local", path: "~/one" },
          kept: { type: "local", path: "~/kept" },
        },
        aliases: { pdf: "local:mine:pdf" },
      }),
      layer(overlayFile(dir), {
        ...empty(),
        repositories: { mine: { type: "local", path: "~/two" } },
        aliases: { pdf: "local:kept:pdf" },
      }),
    ]);

    expect(merged.manifest.repositories["mine"]!.path).toBe("~/two");
    expect(merged.manifest.repositories["kept"]!.path).toBe("~/kept");
    expect(merged.manifest.aliases["pdf"]).toBe("local:kept:pdf");
    expect(merged.fileForRepository("mine")).toBe(overlayFile(dir));
    expect(merged.fileForRepository("kept")).toBe(manifestPath(dir));
    expect(merged.fileForAlias("pdf")).toBe(overlayFile(dir));
  });

  it("remembers which file declares each coordinate and external name", () => {
    const dir = tmpdir("spm-man");
    const merged = mergeLayers([
      layer(manifestPath(dir), {
        ...empty(),
        external: ["auto-skill"],
        skills: [`path:${dir}/one`],
      }),
      layer(overlayFile(dir), {
        ...empty(),
        skills: [`path:${dir}/two`],
      }),
    ]);

    expect(merged.fileForSkill(`path:${dir}/one`)).toBe(manifestPath(dir));
    expect(merged.fileForSkill(`path:${dir}/two`)).toBe(overlayFile(dir));
    expect(merged.fileForExternal("auto-skill")).toBe(manifestPath(dir));
  });

  it("keeps every declaration across layers instead of subsuming one by the other", () => {
    const dir = tmpdir("spm-man");
    const merged = mergeLayers([
      layer(manifestPath(dir), { ...empty(), skills: ["local:mine:pdf"] }),
      layer(overlayFile(dir), { ...empty(), skills: ["local:mine:*"] }),
    ]);

    expect(merged.manifest.skills).toEqual(["local:mine:pdf", "local:mine:*"]);
  });

  it("reads a pair from disk and reports only the files that exist", () => {
    const dir = tmpdir("spm-man");
    fs.writeFileSync(overlayFile(dir), "skills:\n  - path:/tmp/one\n", "utf8");

    const merged = readManifestView(dir);

    expect(merged.files).toEqual([overlayFile(dir)]);
    expect(merged.baseFile).toBe(manifestPath(dir));
    expect(merged.base.skills).toEqual([]);
    expect(merged.manifest.skills).toEqual(["path:/tmp/one"]);
  });

  it("replaces the committed layer without touching the overlay", () => {
    const dir = tmpdir("spm-man");
    fs.writeFileSync(overlayFile(dir), "skills:\n  - path:/tmp/one\n", "utf8");
    const merged = readManifestView(dir);

    const staged = merged.withBase({ ...empty(), skills: ["path:/tmp/two"] });

    expect(staged.manifest.skills).toEqual(["path:/tmp/two", "path:/tmp/one"]);
    expect(staged.files).toEqual([overlayFile(dir)]);
    expect(merged.base.skills).toEqual([]);
  });
});
