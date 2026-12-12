import path from "node:path";
import type { Command } from "commander";
import { externalLinks, installDirsFor, inspectTargets } from "../../core/install.js";
import { externalSkills } from "../../core/manifest.js";
import { dim, heading, info, warn, write } from "../../log.js";
import { displayPath, loadManifest, scopeFrom, type GlobalOptions } from "../context.js";
import { failOnSkippedSkills } from "../report.js";

export function registerListCommand(program: Command): void {
  program
    .command("list")
    .aliases(["ls"])
    .description("list the skills this manifest declares")
    .option("--json", "machine-readable output")
    .action(async (opts: { json?: boolean }, command: Command) => {
      const merged = { ...opts, ...(command.optsWithGlobals() as GlobalOptions) };
      const scope = scopeFrom(merged);
      const { view, existed } = loadManifest(scope, false);

      if (!existed) {
        info(dim(`no skills.yaml in ${scope.manifestDir}`));
        return;
      }

      const external = [...new Set(view.manifest.external)].sort((a, b) => a.localeCompare(b));
      if (view.manifest.skills.length === 0 && external.length === 0) {
        info(dim("no skills declared"));
        return;
      }

      const { expandSelections, resolveManifestEntries } = await import("../../core/resolve.js");
      const { targets, skipped } = expandSelections(
        await resolveManifestEntries(view, {
          global: scope.kind === "global",
          register: false,
        }),
        externalSkills(view),
      );
      const states = inspectTargets(targets, view.manifest, scope);
      const installDirs = installDirsFor(view.manifest, scope);
      const stranded = externalLinks(view.manifest, installDirs);

      if (opts.json) {
        process.stdout.write(
          `${JSON.stringify(
            {
              manifests: view.files,
              installDirs,
              external: external.map((name) => ({
                name,
                declaredIn: view.fileForExternal(name),
              })),
              externalLinks: stranded.map((link) => ({
                name: link.skillName,
                dir: link.installDir,
                path: link.linkPath,
              })),
              skills: states.map((s) => ({
                name: s.name,
                source: s.source,
                declaredIn: view.fileForSkill(s.entry),
                targets: s.dirs.map((d) => ({ dir: d.dir, state: d.state })),
              })),
            },
            null,
            2,
          )}\n`,
        );
        failOnSkippedSkills(skipped);
        return;
      }

      heading(
        `${states.length} skill${states.length === 1 ? "" : "s"} → ${installDirs
          .map(displayPath)
          .join(", ")}`,
      );

      const width = Math.max(
        4,
        ...states.map((s) => s.name.length),
        ...external.map((name) => name.length),
      );
      // The marker column holds "ok" and "external"; sizing it to the widest
      // marker keeps the source column aligned once both kinds appear.
      const markerWidth = external.length > 0 ? "external".length : 2;

      for (const state of states) {
        const bad = state.dirs.filter((d) => d.state !== "ok");
        const marker = bad.length === 0 ? dim("ok") : warnMarker(bad.length, state.dirs.length);
        const source = dim(state.source);
        const origin = originSuffix(view, view.fileForSkill(state.entry));
        write(`  ${state.name.padEnd(width)}  ${padMarker(marker, markerWidth)}  ${source}${origin}`);
      }

      for (const name of external) {
        const origin = originSuffix(view, view.fileForExternal(name));
        write(
          `  ${name.padEnd(width)}  ${dim("external".padEnd(markerWidth))}  ${dim(
            "not managed by spm",
          )}${origin}`,
        );
      }

      const broken = states.filter((s) => s.dirs.some((d) => d.state !== "ok"));
      if (broken.length > 0) {
        info("");
        warn(`${broken.length} skill(s) are not linked correctly — run \`spm doctor\``);
      }

      if (stranded.length > 0) {
        info("");
        warn(
          `${stranded.length} link(s) spm created sit on external skill names — run \`spm doctor\``,
        );
      }

      failOnSkippedSkills(skipped);
    });
}

/**
 * Marks a declaration the machine-local overlay makes.
 *
 * The committed manifest is the default and stays unmarked, so the suffix only
 * appears on the entries a reader would otherwise look for in `skills.yaml` and
 * fail to find.
 */
function originSuffix(view: { baseFile: string }, file: string): string {
  if (file === view.baseFile) return "";
  return dim(`  ${path.basename(file)}`);
}

function warnMarker(bad: number, total: number): string {
  return bad === total ? "✗" : "!";
}

/** Pads a marker to the column width, leaving SGR styling in place. */
function padMarker(marker: string, width: number): string {
  const visible = marker.replace(/\u001b\[[0-9;?]*m/g, "").length;
  return marker + " ".repeat(Math.max(0, width - visible));
}
