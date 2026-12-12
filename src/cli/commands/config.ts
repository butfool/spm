import fs from "node:fs";
import type { Command } from "commander";
import {
  DEFAULT_SETTINGS,
  globalManifestPath,
  projectsDir,
  readSettings,
  settingsPath,
  sourcesDir,
  spmHome,
} from "../../config.js";
import { localManifestPath } from "../../core/manifest.js";
import { dim, heading, info } from "../../log.js";
import { displayPath, type GlobalOptions } from "../context.js";

export function registerConfigCommand(program: Command): void {
  program
    .command("config")
    .description("show the resolved global configuration")
    .option("--json", "machine-readable output")
    .action((opts: { json?: boolean }, command: Command) => {
      const merged = { ...opts, ...(command.optsWithGlobals() as GlobalOptions) };
      void merged;

      const settings = readSettings();
      const resolved = {
        spmHome: spmHome(),
        settingsFile: settingsPath(),
        globalManifest: globalManifestPath(),
        globalOverlay: localManifestPath(spmHome()),
        projectsDir: projectsDir(),
        sourcesDir: sourcesDir(settings),
        installDirs: settings.installDirs,
      };

      if (opts.json) {
        process.stdout.write(`${JSON.stringify(resolved, null, 2)}\n`);
        return;
      }

      heading("spm configuration");
      const width = 16;
      info(`  ${dim("home".padEnd(width))} ${displayPath(resolved.spmHome)}`);
      info(`  ${dim("settings".padEnd(width))} ${displayPath(resolved.settingsFile)}`);
      info(`  ${dim("manifest".padEnd(width))} ${displayPath(resolved.globalManifest)}`);
      info(`  ${dim("overlay".padEnd(width))} ${displayPath(resolved.globalOverlay)}`);
      info(`  ${dim("projects".padEnd(width))} ${displayPath(resolved.projectsDir)}`);
      info(`  ${dim("sources".padEnd(width))} ${displayPath(resolved.sourcesDir)}`);
      info(`  ${dim("installDirs".padEnd(width))} ${resolved.installDirs.join(", ")}`);

      if (!fs.existsSync(settingsPath())) {
        info("");
        info(
          dim(
            `no settings.yaml — using built-in defaults (${DEFAULT_SETTINGS.installDirs.join(", ")})`,
          ),
        );
      }
    });
}
