import type { Command } from "commander";
import { SpmError } from "../../errors.js";
import { diagnose, type Issue } from "../../core/doctor.js";
import { installSkills } from "../../core/install.js";
import type { ManifestView } from "../../core/manifest.js";
import { dim, heading, info, success, warn } from "../../log.js";
import { renderIssue } from "../render-issue.js";
import { loadManifest, reconcile, scopeFrom, type GlobalOptions } from "../context.js";

export function registerDoctorCommand(program: Command): void {
  program
    .command("doctor")
    .description("check the manifest against what's on disk")
    .option("--fix", "apply the repairs spm can make on its own")
    .action(async (opts: { fix?: boolean }, command: Command) => {
      const merged = { ...opts, ...(command.optsWithGlobals() as GlobalOptions) };
      const scope = scopeFrom(merged);
      const { view } = loadManifest(scope, true);

      const report = await diagnose(view, scope);

      if (report.issues.length === 0) {
        success(
          `healthy — ${report.targets.length} skill${
            report.targets.length === 1 ? "" : "s"
          } across ${report.installDirs.length} install dir${report.installDirs.length === 1 ? "" : "s"}` +
            (report.external.length > 0 ? `, ${report.external.length} external` : ""),
        );
        return;
      }

      const errors = report.issues.filter((i) => i.level === "error");
      const warnings = report.issues.filter((i) => i.level === "warning");

      heading(
        `${errors.length} error${errors.length === 1 ? "" : "s"}, ${warnings.length} warning${
          warnings.length === 1 ? "" : "s"
        }`,
      );
      for (const issue of report.issues) renderIssue(issue);

      if (!opts.fix) {
        info("");
        info(dim("run `spm doctor --fix` to apply what spm can repair"));
        failOnRemainingErrors(report.issues, false);
        return;
      }

      failOnRemainingErrors(await applyFix(view, scope), true);
    });
}

/**
 * The repair is the install pass itself: linking declared skills and pruning
 * undeclared links covers every issue doctor reports except an unreachable
 * source or a real directory squatting on a skill name, which are reported
 * (not silently overwritten) by the reconcile run.
 */
async function applyFix(
  view: ManifestView,
  scope: ReturnType<typeof scopeFrom>,
): Promise<Issue[]> {
  info("");
  heading("applying fixes");

  const { targets } = await reconcile(view, scope, { register: true, force: false });
  const result = installSkills(targets, view.manifest, scope, { force: false, prune: true });

  const changed = result.links.filter(
    (l) => l.action === "created" || l.action === "replaced",
  );
  for (const link of changed) {
    success(`${link.skillName}: ${link.action === "created" ? "linked" : "repointed"}`);
  }
  for (const item of result.removed) {
    success(`removed undeclared link ${item.skillName}`);
  }

  const blocked = result.links.filter((l) => l.action === "blocked");
  for (const link of blocked) {
    warn(`${link.skillName}: ${link.reason ?? "still blocked"}`);
  }

  if (changed.length === 0 && result.removed.length === 0 && blocked.length === 0) {
    info(dim("nothing spm can fix automatically"));
  }

  const after = await diagnose(view, scope);
  if (after.issues.length === 0) {
    success("all clear");
  } else {
    warn(`${after.issues.length} issue(s) remain — see above`);
  }
  return after.issues;
}

/**
 * Fails the command when errors remain, so continuous integration can gate on
 * the exit code. Warnings alone leave the run successful.
 */
function failOnRemainingErrors(issues: readonly Issue[], fixed: boolean): void {
  const errors = issues.filter((i) => i.level === "error");
  if (errors.length === 0) return;
  throw new SpmError(
    `${errors.length} error${errors.length === 1 ? "" : "s"} reported`,
    fixed
      ? "These need a manual fix — spm cannot repair them on its own."
      : "Fix them, or run `spm doctor --fix` to apply what spm can repair.",
  );
}

export type { Issue };
