#!/usr/bin/env node
// Sets Discord (Vesktop) up for VoiceCaptions. The installer runs this with the bundled
// Node.js, so installing is one step:
//
//   node setup.mjs --root <install folder> [--vesktop] [--no-launch]
//       --vesktop     install Vesktop first if it isn't installed
//       --no-launch   don't start Vesktop at the end (also VC_CAPTIONS_NO_LAUNCH=1)
//   node setup.mjs --root <install folder> --uninstall
//
// Install: copies the Vencord build with the VoiceCaptions plugin into <root>\vencord,
// points Vesktop's Vencord Location at it and switches the plugin on (closing Vesktop
// for that, and starting it again afterwards). Uninstall: Vesktop goes back to the
// Vencord it used before.
//
// Exit codes: 0 done; 1 failed (details in the VoiceCaptions log); 2 Vesktop couldn't be
// installed (everything else was still set up).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { writeLogFile } from "./core/log.mjs";
import { APP_DIR } from "./core/paths.mjs";
import {
    closeVesktop, enablePlugin, installVesktop, pointVesktopAt, restoreVesktop, startVesktop, syncVencord, vesktopExe, vesktopWhereabouts,
} from "./core/vesktop.mjs";

const { values: args } = parseArgs({
    options: {
        root: { type: "string" },
        vesktop: { type: "boolean", default: false },
        "no-launch": { type: "boolean", default: false },
        uninstall: { type: "boolean", default: false },
    },
});

const { version } = JSON.parse(readFileSync(join(APP_DIR, "package.json"), "utf8"));
const log = line => {
    console.log(line);
    writeLogFile(`setup: ${line}`);
};

async function install(root) {
    let code = 0;
    let installedNow = false;
    if (args.vesktop && !vesktopExe()) {
        try {
            await installVesktop({ log });
            installedNow = !!vesktopExe();
            if (!installedNow) throw new Error(`Vesktop's installer finished, but Vesktop can't be found.\n${vesktopWhereabouts()}`);
        } catch (e) {
            log(`Couldn't install Vesktop: ${e.message}`);
            code = 2;
        }
    }
    const wasRunning = await closeVesktop();
    if (wasRunning) log("Closed Vesktop to set it up");
    const dir = join(root, "vencord");
    if (syncVencord(join(APP_DIR, "vencord"), dir, version)) log(`Installed the VoiceCaptions plugin ${version}`);
    // Even without Vesktop yet: when it's installed later, it starts with the plugin.
    if (pointVesktopAt(dir)) log(`Vesktop now loads Vencord from ${dir}`);
    if (enablePlugin()) log("Switched the VoiceCaptions plugin on");
    const noLaunch = args["no-launch"] || process.env.VC_CAPTIONS_NO_LAUNCH === "1";
    if (!noLaunch && (wasRunning || installedNow) && startVesktop()) log("Started Vesktop");
    return code;
}

async function uninstall(root) {
    const wasRunning = await closeVesktop();
    restoreVesktop(join(root, "vencord"));
    log("Vesktop uses its own Vencord again");
    if (wasRunning && process.env.VC_CAPTIONS_NO_LAUNCH !== "1") startVesktop();
    return 0;
}

if (!args.root) {
    console.error("Usage: node setup.mjs --root <install folder> [--vesktop] [--no-launch] [--uninstall]");
    process.exit(1);
}
try {
    process.exit(await (args.uninstall ? uninstall(args.root) : install(args.root)));
} catch (e) {
    log(`Setup failed: ${e.stack ?? e.message}`);
    process.exit(1);
}
