// The tray icon starts, takes a state update and goes away when the app closes it (Windows only).
import assert from "node:assert/strict";
import { test } from "node:test";

import { startTray } from "../core/tray.mjs";

test("tray icon starts and exits when closed", { skip: process.platform !== "win32" && "Windows only" }, async () => {
    const logged = [];
    const tray = startTray({ toggle() { }, logs() { }, sessions() { }, quit() { } }, { log: l => logged.push(l) });
    assert.ok(tray);
    // Give PowerShell time to load Windows Forms and show the icon.
    await new Promise(r => setTimeout(r, 4000));
    tray.update({ captions: true, tip: "VoiceCaptions: captions on" });
    tray.notify({ title: "VoiceCaptions", text: "Testing the notification." });
    await new Promise(r => setTimeout(r, 1000));
    tray.close();
    const code = await Promise.race([tray.exited, new Promise(r => setTimeout(() => r("timeout"), 15000))]);
    assert.equal(code, 0, `tray exit: ${code}; log: ${logged.join(" | ")}`);
    assert.deepEqual(logged, []);
});

test("no tray off Windows", { skip: process.platform === "win32" && "not on Windows" }, () => {
    assert.equal(startTray({ toggle() { }, logs() { }, sessions() { }, quit() { } }), null);
});
