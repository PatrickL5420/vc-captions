/*
 * VoiceCaptions: the app's settings, inside Discord. Shown in the plugin's settings and,
 * in part (status, setup), in the Transcript panel. Everything here talks to the app
 * through appstate.ts; the Deepgram key goes to the app and only its last four
 * characters come back.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button, type ButtonProps } from "@components/Button";
import { Card } from "@components/Card";
import { FormSwitch } from "@components/FormSwitch";
import { Heading } from "@components/Heading";
import { Paragraph } from "@components/Paragraph";
import { copyToClipboard } from "@utils/clipboard";
import { Select, showToast, TextInput, useState } from "@webpack/common";
import type { ReactNode } from "react";

import { AppModel, ask, getApp, openFolder, useApp } from "./appstate";
import { DiscordTooltips, RadioCards } from "./discordui";
import { canRecord } from "./voice";

/** Set by index.tsx, so these screens can start the app or run the mic test. */
export const actions = {
    startApp: async () => { },
    testMic: () => { },
    finishUpdate: () => { },
    pluginVersion: "",
};

const mb = (bytes: number) => `${Math.round(bytes / 1e6)} MB`;

async function run(cmd: string, args: Record<string, unknown> = {}) {
    try {
        return await ask(cmd, args);
    } catch (e) {
        showToast({ text: e instanceof Error ? e.message : String(e), variant: "critical" });
        return null;
    }
}

/** Discord's button (Vencord keeps it matching): secondary unless said otherwise. */
const Btn = ({ variant = "secondary", size = "small", ...rest }: ButtonProps) => <Button variant={variant} size={size} {...rest} />;

const save = (settings: Record<string, unknown>, extra: Record<string, unknown> = {}) => run("save", { settings, ...extra });

/** A setting that's on or off: Discord's switch row, as in its own settings. */
function Toggle({ label, note, checked, onChange, disabled }: { label: string; note?: string; checked: boolean; onChange(v: boolean): void; disabled?: boolean; }) {
    return <FormSwitch title={label} description={note} value={checked} disabled={disabled} onChange={onChange} className="vc-captions-switchrow" />;
}

export function Progress({ d, sizeMB, label }: { d: NonNullable<AppModel["download"]>; sizeMB: number; label: string; }) {
    const total = d.total || sizeMB * 1e6;
    const pct = Math.min(100, Math.round(d.received / total * 100));
    return (
        <div className="vc-captions-progress">
            <div className="vc-captions-bar" role="progressbar" aria-label={label} aria-valuenow={pct}>
                <div style={{ width: `${pct}%` }} />
            </div>
            <small>{d.unpacking ? "Unpacking…" : `${pct}% · ${mb(d.received)} of ${mb(total)}`}</small>
        </div>
    );
}

/** Connected? Old app? Token missing? Says what's wrong and offers the fix. */
export function AppStatus({ compact = false }: { compact?: boolean; }) {
    const app = useApp();
    const [starting, setStarting] = useState(false);
    if (!app.connected) {
        return (
            <Card className="vc-captions-card">
                <b>The VoiceCaptions app isn't running.</b>
                <span>It does the speech recognition. Start it, or install it from the Releases page.</span>
                <div className="vc-captions-actions">
                    <Btn variant="primary" size="medium" disabled={starting} onClick={async () => {
                        setStarting(true);
                        await actions.startApp();
                        setTimeout(() => setStarting(false), 8000);
                    }}>{starting ? "Starting…" : "Start VoiceCaptions"}</Btn>
                    <Btn size="medium" onClick={() => VencordNative.native.openExternal("https://github.com/PatrickL5420/vc-captions/releases")}>Download</Btn>
                </div>
            </Card>
        );
    }
    if (app.oldApp) {
        return (
            <Card className="vc-captions-card">
                <b>Update the VoiceCaptions app to use these settings here.</b>
                <span>This version of the app only has its own window for settings. Version 0.6 or newer adds them to Discord.</span>
            </Card>
        );
    }
    if (!app.authed) {
        return app.version ? (
            <Card className="vc-captions-card">
                <b>Discord couldn't unlock VoiceCaptions' settings.</b>
                <span>The app keeps a key in its data folder (plugin-token) and Discord couldn't read it. Restart the app, then Discord.</span>
            </Card>
        ) : <Card className="vc-captions-card"><span>Connecting to VoiceCaptions…</span></Card>;
    }
    if (compact) return null;
    const st = app.state;
    return (
        <div className="vc-captions-status">
            <i className={st?.state === "running" ? "on" : st?.state === "error" ? "err" : ""} />
            <span>
                VoiceCaptions {app.version} · {st?.state === "running" ? `captions on (${st.engine ?? ""})` : st?.state === "starting" ? "starting…" : st?.state === "error" ? st.error : "captions off"}
            </span>
        </div>
    );
}

/** The model's button: download, cancel, or delete; with its progress. */
function ModelActions({ m }: { m: AppModel; }) {
    const d = m.download;
    if (d && !d.error) {
        return (
            <div className="vc-captions-model-dl">
                <Progress d={d} sizeMB={m.downloadMB} label={`Downloading ${m.name}`} />
                <Btn onClick={() => void run("cancel", { id: m.id })}>Cancel</Btn>
            </div>
        );
    }
    return m.installed
        ? <Btn title="Delete this model from your PC" onClick={() => void run("remove", { id: m.id })}>Delete</Btn>
        : <Btn variant="primary" onClick={() => void run("download", { id: m.id })}>{d?.error ? "Retry" : `Download ${m.downloadMB} MB`}</Btn>;
}

function ExtraDownload({ kind }: { kind: AppModel["kind"]; }) {
    const m = useApp().models.find(x => x.kind === kind);
    if (!m?.download) return null;
    if (m.download.error) {
        return (
            <div className="vc-captions-inline-err">
                <small className="vc-captions-err">Download failed: {m.download.error}</small>
                <Btn onClick={() => void run("download", { id: m.id })}>Retry</Btn>
            </div>
        );
    }
    return <Progress d={m.download} sizeMB={m.downloadMB} label={`Downloading ${m.name}`} />;
}

/** An API key saved in the app: only whether it's there and its last four characters come back. */
function KeyField({ field, clearFlag, clearValue = true, hasKey, hint, placeholder, help }: { field: string; clearFlag: string; clearValue?: string | boolean; hasKey: boolean; hint: string; placeholder: string; help: string; }) {
    const [key, setKey] = useState("");
    const [editing, setEditing] = useState(!hasKey);
    if (hasKey && !editing) {
        return (
            <div className="vc-captions-row">
                <span className="vc-captions-row-text"><span>API key</span><small>Saved in the VoiceCaptions app, ending in {hint}</small></span>
                <span className="vc-captions-actions">
                    <Btn onClick={() => setEditing(true)}>Replace</Btn>
                    <Btn variant="dangerSecondary" onClick={() => void save({}, { [clearFlag]: clearValue })}>Remove</Btn>
                </span>
            </div>
        );
    }
    return (
        <form className="vc-captions-key" onSubmit={async e => {
            e.preventDefault();
            if (!key.trim()) return;
            const ok = await save({ [field]: key.trim() });
            if (ok) { setKey(""); setEditing(false); }
        }}>
            <TextInput type="password" placeholder={placeholder} value={key} onChange={v => setKey(v)} autoComplete="off" spellCheck={false} aria-label="API key" className="vc-captions-key-input" />
            <Btn type="submit" variant="primary" size="medium" disabled={!key.trim()}>Save</Btn>
            {hasKey && <Btn size="medium" onClick={() => setEditing(false)}>Cancel</Btn>}
            <small>{help}</small>
        </form>
    );
}

/** Recording voice: off unless turned on, with what it means and how long it's kept. */
function RecordingVoice() {
    const s = useApp().settings!;
    const supported = canRecord();
    const choose = (label: string, value: number, options: [number, string][], key: "audioKeepDays" | "audioMaxMB") => (
        <div className="vc-captions-row">
            <span className="vc-captions-row-text"><span>{label}</span></span>
            <div className="vc-captions-select-wrap">
                <Select
                    options={options.map(([v, l]) => ({ value: v, label: l }))}
                    isSelected={v => v === value}
                    select={v => void save({ [key]: Number(v) })}
                    serialize={v => String(v)}
                    isDisabled={!s.recordAudio}
                    closeOnSelect
                />
            </div>
        </div>
    );
    return (
        <>
            <Toggle
                label="Record voice to play back"
                note={supported
                    ? "Keeps each person's words as audio with the call, so you can play any caption back. It stays on this PC. Recording people can need their permission where you live: tell people in the call. A red dot on the Transcribe button shows while it's on."
                    : "This version of Discord can't compress audio for recording."}
                checked={!!s.recordAudio && supported}
                disabled={!supported}
                onChange={v => void save({ recordAudio: v })}
            />
            {choose("Keep recordings for", s.audioKeepDays ?? 30, [[7, "7 days"], [30, "30 days"], [90, "90 days"], [365, "A year"], [0, "Until there's no room"]], "audioKeepDays")}
            {choose("Room for recordings", s.audioMaxMB ?? 2048, [[512, "512 MB"], [1024, "1 GB"], [2048, "2 GB"], [5120, "5 GB"], [10240, "10 GB"]], "audioMaxMB")}
            <Paragraph size="sm" className="vc-captions-note">About 11 MB per hour of talking. Past these, the oldest calls' recordings are deleted first; their captions stay.</Paragraph>
        </>
    );
}

function DeepgramKey() {
    const s = useApp().settings!;
    return <KeyField field="deepgramKey" clearFlag="clearKey" hasKey={s.hasKey} hint={s.keyHint} placeholder="Paste a Deepgram API key"
        help="Get one with free credit at console.deepgram.com. It's stored by the app on this PC, not in Discord." />;
}

/* Recap's services: where to get a free key, and what to know about each. */
const RECAP_SERVICES = {
    groq: { name: "Groq", site: "console.groq.com", note: "Fast. Doesn't keep what you send by default. Free: about 100 recaps a day." },
    gemini: { name: "Gemini", site: "aistudio.google.com", note: "Free, and Google's newest small model writes good recaps, but on the free plan Google may use what you send to improve its products." },
} as const;

function RecapService() {
    const s = useApp().settings!;
    const id = s.recapProvider && s.recapProvider in RECAP_SERVICES ? s.recapProvider : "groq";
    const service = RECAP_SERVICES[id];
    const hint = s.recapKeys?.[id] ?? (id === "groq" ? s.recapKeyHint ?? "" : "");
    return (
        <>
            <RadioCards
                label="Recap service"
                value={id}
                onChange={k => void save({ recapProvider: k })}
                options={(Object.keys(RECAP_SERVICES) as (keyof typeof RECAP_SERVICES)[]).map(k => ({ value: k, name: RECAP_SERVICES[k].name, description: RECAP_SERVICES[k].note }))}
            />
            <KeyField key={id} field={`${id}Key`} clearFlag="clearRecapKey" clearValue={id} hasKey={!!hint} hint={hint} placeholder={`Paste a ${service.name} API key`}
                help={`Free: sign in at ${service.site} and create an API key. It's stored by the app on this PC, not in Discord.`} />
        </>
    );
}

function UpdateRow() {
    const u = useApp().update;
    const s = useApp().settings!;
    let status = "Up to date.";
    let button: ReactNode = <Btn disabled={u?.checking} onClick={() => void run("check-update")}>{u?.checking ? "Checking…" : "Check now"}</Btn>;
    if (u?.installing) {
        status = "Downloading the update…";
        button = null;
    } else if (u?.ready) {
        status = `Version ${u.info?.latest} is ready.`;
        button = <Btn variant="primary" onClick={() => actions.finishUpdate()}>Restart to update</Btn>;
    } else if (u?.info?.available) {
        status = u.needsPlugin ? `Version ${u.info.latest} needs plugin ${u.needsPlugin} or newer. Update the plugin first.` : `Version ${u.info.latest} is available.`;
        if (!u.needsPlugin) button = u.canSelfUpdate
            ? <Btn variant="primary" onClick={() => void run("install-update")}>Update</Btn>
            : <Btn onClick={() => void run("open-releases")}>Download</Btn>;
    } else if (!u?.info) status = "";
    return (
        <>
            <Toggle label="Check for updates" note={[status, u?.error].filter(Boolean).join(" ") || undefined} checked={s.checkUpdates} onChange={v => void save({ checkUpdates: v })} />
            {button && <div className="vc-captions-actions end">{button}</div>}
        </>
    );
}

function diagnostics() {
    const a = getApp();
    return [
        `VoiceCaptions app ${a.version || "(not connected)"}, plugin ${actions.pluginVersion}`,
        `Engine: ${a.settings?.engine ?? "?"} ${a.settings?.engine === "local" ? a.settings?.model : ""}, state: ${a.state?.state ?? "?"} ${a.state?.error ?? ""}`,
        `Models: ${a.models.filter(m => m.installed).map(m => m.id).join(", ") || "none"}`,
        "", ...a.log.slice(-60),
    ].join("\n");
}

/** A settings section's title, as in Discord's settings. */
const Section = ({ children, sub }: { children: ReactNode; sub?: boolean; }) =>
    <Heading tag={sub ? "h5" : "h3"} className={sub ? "vc-captions-subhead" : "vc-captions-section"}>{children}</Heading>;

/** The whole settings screen, in VoiceCaptions' plugin settings. */
export function AppSettingsPanel() {
    const app = useApp();
    const s = app.settings;
    if (!app.authed || !s) return <div className="vc-captions-settings"><AppStatus /></div>;
    const speech = app.models.filter(m => m.kind === "speech");
    return (
        <div className="vc-captions-settings">
            <DiscordTooltips />
            <AppStatus />

            <Section>Speech recognition</Section>
            <RadioCards
                label="Speech recognition"
                value={s.engine}
                onChange={e => void save({ engine: e })}
                options={[
                    { value: "local", name: "This PC", description: "Free and private: speech never leaves your PC." },
                    { value: "deepgram", name: "Deepgram", description: "More accurate and many languages. People's voices are sent to Deepgram's servers; tell people in the call." },
                ]}
            />
            {s.engine === "local"
                ? <>
                    <Section sub>Model</Section>
                    <RadioCards
                        label="Speech model"
                        value={s.model}
                        onChange={id => void save({ model: id })}
                        options={speech.map(m => ({
                            value: m.id,
                            name: m.name,
                            description: <>{m.description}{m.download?.error && <span className="vc-captions-err"> Download failed: {m.download.error}</span>}</>,
                            disabled: !m.installed,
                            after: <ModelActions m={m} />,
                        }))}
                    />
                    <Toggle label="Punctuation" note="Adds capitals, commas and full stops (31 MB extra download)." checked={s.punctuation !== false} onChange={v => void save({ punctuation: v })} />
                    <ExtraDownload kind="punctuation" />
                    <Toggle label="Accurate finals" note="NVIDIA Parakeet transcribes each finished sentence again: more accurate, a 488 MB download, and more work for the CPU." checked={!!s.accurateFinals} onChange={v => void save({ accurateFinals: v })} />
                    <ExtraDownload kind="refine" />
                </>
                : <DeepgramKey />}

            <Section>Recap</Section>
            <Paragraph size="sm" className="vc-captions-note">Recap writes a few short points about what you missed: click Recap on the "new messages" bar, or select some lines and click Recap. It uses a free cloud model, so the lines you recap are sent to the service you choose.</Paragraph>
            <RecapService />

            <Section>Recording voice</Section>
            <RecordingVoice />

            <Section>Sessions</Section>
            <Toggle label="Save sessions" note="Keeps each call's transcript on this PC, for the History tab." checked={s.saveSessions} onChange={v => void save({ saveSessions: v })} />
            <div className="vc-captions-actions">
                <Btn onClick={() => void openFolder("sessions").catch(e => showToast({ text: e.message, variant: "critical" }))}>Open sessions folder</Btn>
            </div>

            <Section>App</Section>
            <Toggle label="Captions on when the app starts" checked={s.autoStart} onChange={v => void save({ autoStart: v })} />
            <UpdateRow />
            <div className="vc-captions-actions">
                <Btn onClick={() => actions.testMic()}>Test microphone</Btn>
                <Btn onClick={() => void openFolder("logs").catch(e => showToast({ text: e.message, variant: "critical" }))}>Open log folder</Btn>
                <Btn onClick={() => void copyToClipboard(diagnostics()).then(() => showToast({ text: "Diagnostics copied", variant: "success" }))}>Copy diagnostics</Btn>
            </div>
        </div>
    );
}

/** In the Transcript panel: what to do when captions can't start yet. */
export function SetupCard({ onOpenSettings }: { onOpenSettings(): void; }) {
    const app = useApp();
    const s = app.settings;
    if (!app.connected || app.oldApp || !app.authed) return <AppStatus compact />;
    if (!s) return null;
    if (s.engine === "deepgram" && !s.hasKey) {
        return (
            <Card className="vc-captions-card">
                <b>Add a Deepgram API key to start captions.</b>
                <DeepgramKey />
                <Btn onClick={() => void save({ engine: "local" })}>Use this PC instead</Btn>
            </Card>
        );
    }
    if (s.engine === "local" && !app.models.some(m => m.kind === "speech" && m.installed)) {
        const m = app.models.find(x => x.id === "standard") ?? app.models.find(x => x.kind === "speech");
        return (
            <Card className="vc-captions-card">
                <b>Download a speech model to start captions.</b>
                <span>Captions are made on your PC, so it needs a model once. {m?.name} is a good choice for most PCs.</span>
                {m?.download && !m.download.error
                    ? <Progress d={m.download} sizeMB={m.downloadMB} label={`Downloading ${m.name}`} />
                    : <div className="vc-captions-actions">
                        {m && <Btn variant="primary" size="medium" onClick={() => void run("download", { id: m.id })}>{m.download?.error ? "Retry" : `Download ${m.name} (${m.downloadMB} MB)`}</Btn>}
                        <Btn size="medium" onClick={onOpenSettings}>Other options</Btn>
                    </div>}
            </Card>
        );
    }
    if (app.state?.state === "error" && app.state.error) {
        return (
            <Card className="vc-captions-card">
                <b>Captions couldn't start.</b>
                <span>{app.state.error}</span>
                <div className="vc-captions-actions"><Btn size="medium" onClick={onOpenSettings}>Settings</Btn></div>
            </Card>
        );
    }
    return null;
}
