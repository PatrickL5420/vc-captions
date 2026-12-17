/*
 * VoiceCaptions: live, per-speaker captions for Discord voice calls (Vesktop).
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * How it works:
 *   - On web and Vesktop, Discord plays each person through their own MediaStream,
 *     found in MediaEngineStore connection "outputs" and keyed by user ID.
 *   - We tap each stream (Discord's playback is untouched), downsample to 16 kHz,
 *     gate on speech, and send PCM tagged with the user ID to native.ts.
 *   - native.ts forwards it to the VoiceCaptions app (Deepgram or sherpa-onnx), and
 *     captions come back labeled with the same user ID.
 */

import { definePluginSettings } from "@api/Settings";
import ErrorBoundary from "@components/ErrorBoundary";
import { Logger } from "@utils/Logger";
import definePlugin, { makeRange, OptionType, PluginNative } from "@utils/types";
import { findComponentByCodeLazy } from "@webpack";
import { ChannelStore, GuildMemberStore, GuildStore, MediaEngineStore, SelectedChannelStore, showToast, useEffect, UserStore, useState } from "@webpack/common";

import { GateOptions, SpeakerTap } from "./audio";
import { CaptionOverlay } from "./overlay";

const Native = VencordNative.pluginHelpers.VoiceCaptions as PluginNative<typeof import("./native")>;
const logger = new Logger("VoiceCaptions");

const settings = definePluginSettings({
    appPort: {
        type: OptionType.NUMBER,
        description: "Port of the VoiceCaptions app",
        default: 7317,
    },
    showButton: {
        type: OptionType.BOOLEAN,
        description: "Show a Transcribe button next to Mute and Deafen",
        default: true,
    },
    appPath: {
        type: OptionType.STRING,
        description: "Path to VoiceCaptions.cmd, if you didn't install it in the usual place",
        default: "",
    },
    captionSelf: {
        type: OptionType.BOOLEAN,
        description: "Also caption your own microphone (opens a second mic capture; skipped while you're muted)",
        default: false,
    },
    thresholdDb: {
        type: OptionType.SLIDER,
        description: "Speech threshold in dBFS. Raise it if background noise gets captioned; lower it if quiet speakers are missed.",
        markers: makeRange(-70, -20, 5),
        default: -50,
        stickToMarkers: false,
    },
    showInterim: {
        type: OptionType.BOOLEAN,
        description: "Show words as they're recognized, before the sentence is final",
        default: true,
    },
    position: {
        type: OptionType.SELECT,
        description: "Caption position",
        options: [
            { label: "Bottom", value: "bottom", default: true },
            { label: "Top", value: "top" },
        ],
    },
    fontSize: {
        type: OptionType.SLIDER,
        description: "Caption font size (px)",
        markers: makeRange(12, 32, 2),
        default: 18,
        stickToMarkers: true,
    },
    maxSpeakers: {
        type: OptionType.SLIDER,
        description: "Speakers shown at once",
        markers: makeRange(1, 6, 1),
        default: 3,
        stickToMarkers: true,
    },
    lingerSeconds: {
        type: OptionType.SLIDER,
        description: "Seconds a speaker's captions stay after they stop talking",
        markers: makeRange(2, 20, 2),
        default: 8,
        stickToMarkers: true,
    },
});

/** Shape of Discord's per-user playback object (see Vencord's VolumeBooster). */
interface VoiceOutput {
    id: string;
    stream: MediaStream;
    _mute?: boolean;
}

const SNOWFLAKE = /^\d{17,20}$/;
const SELF_KEY = "self";

let running = false;
let ctx: AudioContext | null = null;
let overlay: CaptionOverlay | null = null;
let scanTimer: ReturnType<typeof setInterval> | undefined;
let drainTimer: ReturnType<typeof setInterval> | undefined;
let lastConnectAttempt = 0;
let appConnected = false;
/** The app tells us whether captions are on; audio is only captured and sent while they are. */
let captionsOn = false;
let lastVoiceKey: string | undefined;
/** When the Transcribe button asked for captions and is still waiting for the app, else 0. */
let pendingStart = 0;
const START_TIMEOUT = 90_000;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(l => l());
let selfStream: MediaStream | null = null;
let selfStreamPending = false;
const taps = new Map<string, { tap: SpeakerTap; userId: string; }>();
const namesSent = new Set<string>();

const gateOptions = (): GateOptions => ({
    thresholdDb: settings.store.thresholdDb,
    hangoverChunks: 8,
    prerollChunks: 3,
});

function voiceOutputs(): VoiceOutput[] {
    const engine = MediaEngineStore.getMediaEngine();
    return [...engine.connections]
        .filter(c => c.context === "default")
        .flatMap(c => Object.values((c as unknown as { outputs?: Record<string, VoiceOutput>; }).outputs ?? {}));
}

function displayName(userId: string) {
    const user = UserStore.getUser(userId);
    const channelId = SelectedChannelStore.getVoiceChannelId();
    const guildId = channelId ? ChannelStore.getChannel(channelId)?.guild_id : undefined;
    const nick = guildId ? GuildMemberStore.getNick(guildId, userId) : null;
    return nick || user?.globalName || user?.username || userId;
}

/** The speaker's avatar (their server avatar if they have one), for the app's transcript. */
function avatarUrl(userId: string) {
    try {
        const channelId = SelectedChannelStore.getVoiceChannelId();
        const guildId = channelId ? ChannelStore.getChannel(channelId)?.guild_id : null;
        return UserStore.getUser(userId)?.getAvatarURL(guildId ?? null, 80, false) ?? null;
    } catch {
        return null;
    }
}

/** The call you're in, for the app's status and session names. */
function voiceChannel() {
    const id = SelectedChannelStore.getVoiceChannelId();
    if (!id) return null;
    const channel = ChannelStore.getChannel(id);
    const guildId = channel?.guild_id || null;
    let name = channel?.name || "";
    if (!name && channel?.recipients?.length) {
        name = channel.recipients
            .map(r => UserStore.getUser(r))
            .map(u => u?.globalName || u?.username)
            .filter(Boolean)
            .join(", ");
    }
    return {
        id,
        name: name || "Direct call",
        guildId,
        guildName: guildId ? GuildStore.getGuild(guildId)?.name ?? null : null,
    };
}

function reportVoice() {
    if (!appConnected) return;
    const voice = voiceChannel();
    const key = JSON.stringify(voice);
    if (key === lastVoiceKey) return;
    lastVoiceKey = key;
    void Native.sendControl({ type: "voice", channel: voice });
}

function startTap(key: string, userId: string, stream: MediaStream, track: MediaStreamTrack) {
    if (!ctx) return;
    const tap = new SpeakerTap(ctx, stream, track, gateOptions, {
        onAudio: pcm => {
            if (!appConnected) return;
            if (!namesSent.has(userId)) {
                namesSent.add(userId);
                void Native.sendControl({ type: "name", userId, name: displayName(userId), avatar: avatarUrl(userId) });
            }
            void Native.sendAudio(userId, new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
        },
        onUtteranceEnd: () => {
            if (appConnected) void Native.sendControl({ type: "utterance-end", userId });
        },
    });
    taps.set(key, { tap, userId });
}

function stopTap(key: string) {
    const entry = taps.get(key);
    if (!entry) return;
    entry.tap.close();
    taps.delete(key);
    if (appConnected) void Native.sendControl({ type: "user-left", userId: entry.userId });
}

function liveTrack(stream: MediaStream) {
    return stream.getAudioTracks().find(t => t.readyState === "live");
}

async function ensureSelfStream() {
    if (selfStream || selfStreamPending) return;
    selfStreamPending = true;
    try {
        const deviceId = MediaEngineStore.getInputDeviceId();
        selfStream = await navigator.mediaDevices.getUserMedia({
            audio: {
                deviceId: deviceId && deviceId !== "default" ? { ideal: deviceId } : undefined,
                echoCancellation: true,
                noiseSuppression: true,
            },
        });
    } catch (e) {
        logger.error("Could not open microphone for self captions", e);
    } finally {
        selfStreamPending = false;
    }
}

function releaseSelfStream() {
    stopTap(SELF_KEY);
    selfStream?.getTracks().forEach(t => t.stop());
    selfStream = null;
}

function scan() {
    if (!running) return;
    const inCall = !!SelectedChannelStore.getVoiceChannelId();

    if (pendingStart && Date.now() - pendingStart > START_TIMEOUT) {
        pendingStart = 0;
        notify();
        showToast({ text: "VoiceCaptions didn't start. Open it from the Start menu to see what's wrong.", variant: "critical" });
    }

    if (Date.now() - lastConnectAttempt > (pendingStart ? 1000 : 3000) && !appConnected) {
        lastConnectAttempt = Date.now();
        void Native.connect(settings.store.appPort);
    }

    reportVoice();

    const wanted = new Map<string, { userId: string; stream: MediaStream; track: MediaStreamTrack; }>();

    if (inCall && captionsOn) {
        try {
            for (const out of voiceOutputs()) {
                if (!SNOWFLAKE.test(out.id) || !out.stream || out._mute) continue;
                const track = liveTrack(out.stream);
                if (track) wanted.set(out.id, { userId: out.id, stream: out.stream, track });
            }
        } catch (e) {
            logger.error("Could not read voice outputs", e);
        }

        if (settings.store.captionSelf && !MediaEngineStore.isSelfMute()) {
            void ensureSelfStream();
            const track = selfStream && liveTrack(selfStream);
            const me = UserStore.getCurrentUser();
            if (track && me) wanted.set(SELF_KEY, { userId: me.id, stream: selfStream!, track });
        }
    }

    if (!settings.store.captionSelf || !inCall || !captionsOn) {
        if (selfStream) releaseSelfStream();
    }

    for (const [key, entry] of taps) {
        const want = wanted.get(key);
        if (!want || want.stream !== entry.tap.stream || want.track.id !== entry.tap.trackId) stopTap(key);
    }
    for (const [key, want] of wanted) {
        if (!taps.has(key)) startTap(key, want.userId, want.stream, want.track);
    }

    if (!inCall) overlay?.clear();
    if (ctx?.state === "suspended" && taps.size) void ctx.resume();
}

interface AppMessage {
    type: string;
    on?: boolean;
    state?: string;
    error?: string;
    userId?: string;
    text?: string;
    final?: boolean;
    message?: string;
}

async function drain() {
    if (!running) return;
    const { connected, lastError, messages } = await Native.drain();
    const before = `${appConnected}${captionsOn}`;
    if (connected && !appConnected) {
        namesSent.clear();
        lastVoiceKey = undefined;
        if (pendingStart) void Native.sendControl({ type: "set-captions", on: true });
    }
    if (!connected) captionsOn = false;
    appConnected = connected;
    overlay?.setStatus(connected ? "" : `VoiceCaptions app isn't running (port ${settings.store.appPort}${lastError ? `, ${lastError}` : ""})`);
    if (!connected && !SelectedChannelStore.getVoiceChannelId()) overlay?.setStatus("");

    for (const raw of messages as AppMessage[]) {
        if (raw.type === "captions") {
            captionsOn = !!raw.on;
            if (!captionsOn) overlay?.clear();
            if (pendingStart && captionsOn) {
                pendingStart = 0;
                notify();
            } else if (pendingStart && raw.state === "error") {
                pendingStart = 0;
                notify();
                showToast({ text: `VoiceCaptions: ${raw.error || "captions couldn't start"}`, variant: "critical" });
            }
        } else if (raw.type === "caption" && raw.userId && raw.text) {
            overlay?.caption(raw.userId, displayName(raw.userId), raw.text, !!raw.final);
        } else if (raw.type === "error") {
            logger.error("VoiceCaptions app:", raw.message);
        }
    }
    if (`${appConnected}${captionsOn}` !== before) notify();
}

/* The Transcribe button, next to Mute and Deafen. */

const PanelButton = findComponentByCodeLazy(".GREEN,positionKeyStemOverride:");

async function toggleTranscribe() {
    if (captionsOn) {
        pendingStart = 0;
        void Native.sendControl({ type: "set-captions", on: false });
        notify();
        return;
    }
    pendingStart = Date.now();
    notify();
    if (appConnected) {
        void Native.sendControl({ type: "set-captions", on: true });
        return;
    }
    // Not running: start it. The connection loop asks for captions once it's up.
    const error = await Native.launchApp(settings.store.appPath);
    if (error) {
        pendingStart = 0;
        notify();
        showToast({ text: error, variant: "critical" });
    } else {
        lastConnectAttempt = 0;
    }
}

function TranscribeIcon({ on, busy }: { on: boolean; busy: boolean; }) {
    return (
        <svg width="20" height="20" viewBox="0 0 24 24" style={{ opacity: busy ? 0.55 : 1 }}>
            <path
                fill={on ? "var(--status-positive)" : "currentColor"}
                d="M4 4h16a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H4a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3Zm0 2a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1V7a1 1 0 0 0-1-1H4Zm2 4.5A2.5 2.5 0 0 1 8.5 8h1a1 1 0 0 1 0 2h-1a.5.5 0 0 0-.5.5v3a.5.5 0 0 0 .5.5h1a1 1 0 1 1 0 2h-1A2.5 2.5 0 0 1 6 13.5v-3Zm7 0A2.5 2.5 0 0 1 15.5 8h1a1 1 0 1 1 0 2h-1a.5.5 0 0 0-.5.5v3a.5.5 0 0 0 .5.5h1a1 1 0 1 1 0 2h-1a2.5 2.5 0 0 1-2.5-2.5v-3Z"
            />
        </svg>
    );
}

function TranscribeButton(props: { nameplate?: unknown; }) {
    const [, rerender] = useState(0);
    useEffect(() => {
        const listener = () => rerender(n => n + 1);
        listeners.add(listener);
        return () => void listeners.delete(listener);
    }, []);
    const { showButton } = settings.use(["showButton"]);
    if (!running || !showButton) return null;

    const busy = !!pendingStart && !captionsOn;
    return (
        <PanelButton
            tooltipText={captionsOn ? "Stop transcribing" : busy ? (appConnected ? "Starting captions…" : "Opening VoiceCaptions…") : "Transcribe"}
            icon={() => <TranscribeIcon on={captionsOn} busy={busy} />}
            role="switch"
            aria-checked={captionsOn}
            plated={props?.nameplate != null}
            onClick={() => void toggleTranscribe()}
        />
    );
}

export default definePlugin({
    name: "VoiceCaptions",
    description: "Live captions for each person in a voice call, using the VoiceCaptions app (Deepgram or on-device), with a Transcribe button next to Mute. Vesktop/web only.",
    authors: [{ name: "you", id: 0n }],
    settings,

    patches: [
        {
            // The account panel at the bottom left, where Mute and Deafen are.
            find: "#{intl::USER_PROFILE_ACCOUNT_POPOUT_BUTTON_A11Y_LABEL}",
            replacement: {
                // Tolerates buttons other plugins (e.g. GameActivityToggle) put in the same spot.
                match: /children:\[(?=(?:\$self\.\w+\(arguments\[0\]\),)*.{0,25}?accountContainerRef)/,
                replace: "children:[$self.TranscribeButton(arguments[0]),"
            }
        }
    ],

    TranscribeButton: ErrorBoundary.wrap(TranscribeButton, { noop: true }),

    start() {
        if (IS_DISCORD_DESKTOP) {
            logger.warn("The official desktop app plays voice natively, so per-user streams aren't available. Use Vesktop.");
            return;
        }
        // Older versions called this setting helperPort.
        const old = (settings.store as { helperPort?: number; }).helperPort;
        if (old != null) {
            if (old !== 7317) settings.store.appPort = old;
            delete (settings.store as { helperPort?: number; }).helperPort;
        }
        running = true;
        ctx = new AudioContext();
        overlay = new CaptionOverlay(() => ({
            position: settings.store.position as "bottom" | "top",
            fontSize: settings.store.fontSize,
            maxSpeakers: settings.store.maxSpeakers,
            lingerSeconds: settings.store.lingerSeconds,
            showInterim: settings.store.showInterim,
        }));
        scanTimer = setInterval(scan, 1000);
        drainTimer = setInterval(() => void drain().catch(e => logger.error("drain failed", e)), 150);
    },

    stop() {
        running = false;
        clearInterval(scanTimer);
        clearInterval(drainTimer);
        for (const key of [...taps.keys()]) stopTap(key);
        releaseSelfStream();
        void Native.disconnect();
        appConnected = false;
        captionsOn = false;
        pendingStart = 0;
        notify();
        lastVoiceKey = undefined;
        namesSent.clear();
        overlay?.destroy();
        overlay = null;
        void ctx?.close();
        ctx = null;
    },
});
