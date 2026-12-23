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

import "./styles.css";

import { showNotification } from "@api/Notifications";
import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { openPluginModal } from "@components/settings/tabs/plugins/PluginModal";
import { Logger } from "@utils/Logger";
import { relaunch } from "@utils/native";
import definePlugin, { makeRange, OptionType, PluginNative } from "@utils/types";
import { findComponentByCodeLazy } from "@webpack";
import { ChannelStore, GuildMemberStore, GuildStore, MediaEngineStore, SelectedChannelStore, showToast, useEffect, UserStore, useState, useStateFromStores, VoiceStateStore } from "@webpack/common";

import { GateOptions, SpeakerTap } from "./audio";
import { getApp, handleAppMessage, setConnected, setFolderOpener, setRequester, useApp } from "./appstate";
import { actions, AppSettingsPanel } from "./appui";
import { captions, Presence, Who } from "./captions";
import { channelContextMenu, configureWatch, onMessageCreate, WatchedChannels } from "./messages";
import { CaptionOverlay } from "./overlay";
import { configureRead, resetRead, startReadTracking, stopReadTracking } from "./readstate";
import { configureInline, onTilesChanged, TileCaption } from "./inline";
import { canRecord, endUtterance, recordAudio, stopPlayback, stopRecording } from "./voice";
import { configurePanel, restoreMembers, setPanelOpen, TranscriptButton } from "./panel";
import { PLUGIN_VERSION } from "./version";

const Native = VencordNative.pluginHelpers.VoiceCaptions as PluginNative<typeof import("./native")>;
const logger = new Logger("VoiceCaptions");

const settings = definePluginSettings({
    app: {
        type: OptionType.COMPONENT,
        description: "The VoiceCaptions app's settings",
        component: () => <ErrorBoundary noop><AppSettingsPanel /></ErrorBoundary>,
    },
    titleBarButton: {
        type: OptionType.BOOLEAN,
        description: "Show the VoiceCaptions button (Live captions and History) in Discord's title bar",
        default: true,
    },
    showJoins: {
        type: OptionType.BOOLEAN,
        description: "Show when people join or leave the call (you too) in the Live tab",
        default: true,
    },
    showVoiceChanges: {
        type: OptionType.BOOLEAN,
        description: "Show when people mute, deafen, stream or turn their camera on or off (you too) in the Live tab",
        default: true,
    },
    includeCallChat: {
        type: OptionType.BOOLEAN,
        description: "Show messages from the call's own text chat in the Live tab",
        default: true,
    },
    watched: {
        type: OptionType.COMPONENT,
        description: "Other channels whose messages show in the Live tab",
        component: () => <ErrorBoundary noop><WatchedChannels /></ErrorBoundary>,
    },
    watchedChannels: {
        type: OptionType.STRING,
        description: "Channel IDs shown in the Live tab",
        default: "",
        hidden: true,
    },
    hidMembers: {
        type: OptionType.BOOLEAN,
        description: "The panel hid Discord's member list (and shows it again when it closes)",
        default: false,
        hidden: true,
    },
    lastPluginNotice: {
        type: OptionType.STRING,
        description: "Newest plugin version you were told about",
        default: "",
        hidden: true,
    },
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
    tileCaptions: {
        type: OptionType.BOOLEAN,
        description: "Show captions on each person's tile in the call view (the floating box hides while tiles are on screen)",
        default: true,
    },
    showCaptionBox: {
        type: OptionType.BOOLEAN,
        description: "Show the floating caption box over Discord (the Captions panel and call tiles have the captions too)",
        default: false,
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
let stopTilesWatch: (() => void) | undefined;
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
/** The name and avatar last sent to the app for each person, so a change (another server's
 * call, a new nickname) is sent again; the app saves sessions with what it was sent. */
const namesSent = new Map<string, string>();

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

/** The server of the call you're in, for nicknames, role colours and server avatars. */
function callGuildId() {
    const channelId = SelectedChannelStore.getVoiceChannelId();
    return channelId ? ChannelStore.getChannel(channelId)?.guild_id ?? null : null;
}

function displayName(userId: string, guildId = callGuildId()) {
    const user = UserStore.getUser(userId);
    const nick = guildId ? GuildMemberStore.getNick(guildId, userId) : null;
    return nick || user?.globalName || user?.username || userId;
}

/**
 * The name to show for someone in a saved call: as in that call's server now. Before 2.7.0 a
 * session could be saved with someone's nickname from another server, so this corrects it when
 * Discord has them loaded for that server; otherwise it keeps the saved name.
 */
function savedName(userId: string, saved: string, channel: { guildId?: string | null; } | null | undefined) {
    if (!userId || !channel) return saved;
    const user = UserStore.getUser(userId);
    if (!channel.guildId) return user?.globalName || user?.username || saved; // a DM or group call
    if (!GuildMemberStore.getMember(channel.guildId, userId)) return saved;
    return GuildMemberStore.getNick(channel.guildId, userId) || user?.globalName || user?.username || saved;
}

/** Role colour in the server, like names in chat. */
function roleColor(userId: string, guildId = callGuildId()) {
    try {
        return guildId ? GuildMemberStore.getMember(guildId, userId)?.colorString ?? null : null;
    } catch {
        return null;
    }
}

/** Their avatar (their server avatar if they have one). */
function avatarUrl(userId: string, guildId = callGuildId()) {
    try {
        return UserStore.getUser(userId)?.getAvatarURL(guildId ?? null, 80, false) ?? null;
    } catch {
        return null;
    }
}

/** Recording voice: turned on in the app's settings, captions on, and this Discord can encode Opus. */
function recordingVoice() {
    const app = getApp();
    return captionsOn && app.authed && app.settings?.recordAudio === true && canRecord();
}

/** Name, role colour and avatar, looked up at most every few seconds per person and server. */
const whoCache = new Map<string, { at: number; who: Who; }>();
function who(userId: string, guildId = callGuildId()): Who {
    const key = `${guildId ?? "@me"}:${userId}`;
    const hit = whoCache.get(key);
    if (hit && Date.now() - hit.at < 5000) return hit.who;
    const value = { name: displayName(userId, guildId), color: roleColor(userId, guildId), avatar: avatarUrl(userId, guildId) };
    whoCache.set(key, { at: Date.now(), who: value });
    return value;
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
            const w = who(userId);
            captions.speaking(userId, w);
            const sent = `${w.name}\n${w.avatar ?? ""}`;
            if (namesSent.get(userId) !== sent) {
                namesSent.set(userId, sent);
                void Native.sendControl({ type: "name", userId, name: w.name, avatar: w.avatar });
            }
            const at: Promise<number | null> = Native.sendAudio(userId, new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
            // Recording voice (opt-in): the same audio, kept as a clip per utterance (placed
            // in the person's audio by where its first part went, as caption lines are).
            if (recordingVoice()) recordAudio(key, userId, pcm, at);
        },
        onUtteranceEnd: () => {
            endUtterance(key);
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
    endUtterance(key);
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
        void Native.connect(settings.store.appPort, PLUGIN_VERSION);
    }

    presenceLeave(SelectedChannelStore.getVoiceChannelId() ?? null);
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
    }

    // Your own mic: "Caption yourself" in a call, or the microphone test anywhere.
    const testingMic = micTestUntil > Date.now();
    if (captionsOn && (testingMic || (inCall && settings.store.captionSelf && !MediaEngineStore.isSelfMute()))) {
        void ensureSelfStream();
        const track = selfStream && liveTrack(selfStream);
        const me = UserStore.getCurrentUser();
        if (track && me) wanted.set(SELF_KEY, { userId: me.id, stream: selfStream!, track });
    }

    if (!testingMic && (!settings.store.captionSelf || !inCall || !captionsOn)) {
        if (selfStream) releaseSelfStream();
    }

    for (const [key, entry] of taps) {
        const want = wanted.get(key);
        if (!want || want.stream !== entry.tap.stream || want.track.id !== entry.tap.trackId) stopTap(key);
    }
    for (const [key, want] of wanted) {
        if (!taps.has(key)) startTap(key, want.userId, want.stream, want.track);
    }

    if (!inCall && !testingMic) captions.clearLive();
    if (micTestUntil && !testingMic) finishMicTest(inCall);
    // The Live tab starts over for a new call, but not for the channel you left less than
    // 10 minutes ago (the app keeps that in the same session too).
    const callId = SelectedChannelStore.getVoiceChannelId() ?? null;
    if (callId !== lastCallId) {
        if (lastCallId) { leftCallId = lastCallId; leftAt = Date.now(); }
        if (callId && !(callId === leftCallId && Date.now() - leftAt < MERGE_MS)) {
            captions.clearTranscript();
            resetRead();
            whoCache.clear();
        }
        lastCallId = callId;
    }
    presenceUpdate(callId);
    // "Captions started" / "Captions stopped" dividers: captions on while you're in a call.
    const recording = !!callId && captionsOn;
    if (recording !== segmentOpen) {
        segmentOpen = recording;
        captions.event(recording ? "started" : "stopped");
    }
    checkNotRunning(inCall);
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
    /** A finished caption's place in the person's audio, in samples. */
    from?: number;
    to?: number;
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
    if (!connected && captionsOn && appConnected) {
        captions.clearLive();
        showToast({ text: "Lost connection to VoiceCaptions. Captions stopped.", variant: "critical" });
    }
    if (!connected) captionsOn = false;
    appConnected = connected;
    setConnected(connected);
    lastAppError = lastError ?? "";

    for (const raw of messages as AppMessage[]) {
        if (raw.type === "captions") {
            captionsOn = !!raw.on;
            if (!captionsOn) captions.clearLive();
            if (pendingStart && captionsOn) {
                pendingStart = 0;
                notify();
            } else if (pendingStart && raw.state === "error") {
                pendingStart = 0;
                notify();
                showToast({ text: `VoiceCaptions: ${raw.error || "captions couldn't start"}`, variant: "critical" });
            }
        } else if (raw.type === "caption" && raw.userId && raw.text) {
            captions.caption(raw.userId, who(raw.userId), raw.text, !!raw.final, typeof raw.from === "number" && typeof raw.to === "number" ? { from: raw.from, to: raw.to } : undefined);
        } else if (raw.type === "error") {
            logger.error("VoiceCaptions app:", raw.message);
        } else if (raw.type === "hello" || raw.type === "app") {
            handleAppMessage(raw as never);
        }
    }
    if (`${appConnected}${captionsOn}` !== before) notify();
}

/* Microphone test (from VoiceCaptions' settings): your mic is captioned for 15 seconds,
   in the caption box and the panel's Live tab, in a call or not. */

let micTestUntil = 0;
let micTestStartedCaptions = false;

async function testMic() {
    if (!appConnected) {
        showToast({ text: "Start the VoiceCaptions app first.", variant: "critical" });
        return;
    }
    micTestUntil = Date.now() + 15_000;
    micTestStartedCaptions = !captionsOn;
    if (!captionsOn) void Native.sendControl({ type: "set-captions", on: true });
    setPanelOpen(true, "live");
    showToast({ text: "Say something: your microphone is captioned for 15 seconds.", variant: "default" });
}

function finishMicTest(inCall: boolean) {
    micTestUntil = 0;
    stopTap(SELF_KEY);
    // Turn captions back off if the test turned them on and you're not in a call.
    if (micTestStartedCaptions && !inCall && captionsOn) void Native.sendControl({ type: "set-captions", on: false });
    micTestStartedCaptions = false;
}

/* Notices: app updates (once per version), and new plugin releases (checked twice a day). */

const notified = new Set<string>();
function noticeOnce(key: string, show: () => void) {
    if (notified.has(key)) return;
    notified.add(key);
    show();
}

/*
 * One-click updates. The app downloads an update by itself; one click restarts the app
 * into it, the new app puts the matching plugin build in place for Vesktop, and once it's
 * back, Discord restarts into the new plugin.
 */
let relaunchAskedAt = 0;

function finishUpdate() {
    if (getApp().managed) relaunchAskedAt = Date.now();
    void Native.request("restart", {});
}

/** The app has put a newer plugin build in place: restart Discord to load it. */
function checkRelaunch() {
    const a = getApp();
    if (!a.managed || !a.pluginBuild || !newer(a.pluginBuild, PLUGIN_VERSION)) return;
    if (relaunchAskedAt && Date.now() - relaunchAskedAt < 5 * 60_000) {
        relaunchAskedAt = 0;
        relaunch();
        return;
    }
    noticeOnce(`relaunch-${a.pluginBuild}`, () => showNotification({
        title: "Restart Discord to finish updating",
        body: `VoiceCaptions ${a.pluginBuild} is installed. Click to restart Discord.`,
        onClick: () => relaunch(),
        noPersist: true,
    }));
}

/** A plugin set up by hand, next to an app that could keep it up to date: offer that once. */
function checkAdopt() {
    const a = getApp();
    if (!a.authed || a.managed || !a.pluginBuild) return;
    noticeOnce("adopt", () => showNotification({
        title: "Let VoiceCaptions keep this plugin up to date?",
        body: "Click to switch Vesktop to the plugin VoiceCaptions installed. Discord restarts once; after that, app and plugin update together with one click.",
        onClick: () => void Native.request("adopt-vesktop", {}),
        noPersist: true,
    }));
}

function checkAppNotices() {
    checkRelaunch();
    checkAdopt();
    const u = getApp().update;
    if (!u?.info?.available) return;
    const v = u.info.latest;
    if (u.ready) {
        const managed = getApp().managed;
        noticeOnce(`ready-${v}`, () => showNotification({
            title: `VoiceCaptions ${v} is ready`,
            body: managed ? "Click to restart VoiceCaptions and Discord and finish updating." : "Click to restart the app and finish updating.",
            onClick: finishUpdate,
            noPersist: true,
        }));
    } else if (u.needsPlugin) {
        noticeOnce(`needs-${v}`, () => showNotification({
            title: `VoiceCaptions ${v} needs a newer plugin`,
            body: `Update the Discord plugin to ${u.needsPlugin} or newer, then the app can update. Click for the download.`,
            onClick: () => VencordNative.native.openExternal("https://github.com/PatrickL5420/vc-captions/releases"),
            noPersist: true,
        }));
    } else if (!u.installing && u.canSelfUpdate) {
        noticeOnce(`available-${v}`, () => showNotification({
            title: `VoiceCaptions ${v} is available`,
            body: "Click to download it. You'll be asked to restart the app when it's ready.",
            onClick: () => void Native.request("install-update", {}),
            noPersist: true,
        }));
    }
}

const newer = (a: string, b: string) => {
    const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
    for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
    return false;
};

async function checkPluginUpdate() {
    // The app updates a plugin it manages; this is for plugins installed by hand.
    if (getApp().managed) return;
    const latest = await Native.latestPluginRelease();
    if (!latest || !newer(latest.version, PLUGIN_VERSION) || settings.store.lastPluginNotice === latest.version) return;
    settings.store.lastPluginNotice = latest.version;
    showNotification({
        title: `VoiceCaptions plugin ${latest.version} is available`,
        body: `You have ${PLUGIN_VERSION}. Click for the download; replace your Vencord folder with it and restart Vesktop.`,
        onClick: () => VencordNative.native.openExternal(latest.url || "https://github.com/PatrickL5420/vc-captions/releases"),
    });
}

let noticeTimer: ReturnType<typeof setInterval> | undefined;
let pluginCheckTimer: ReturnType<typeof setInterval> | undefined;

/* Telling you when the app isn't running, once per Discord session, while you're in a call. */

let lastCallId: string | null = null;
let leftCallId: string | null = null;
let leftAt = 0;
let segmentOpen = false;
const MERGE_MS = 10 * 60_000;

/* Joins and leaves: who's in your call, compared at each scan. */
let presenceStarted = false;
let presenceCall: string | null = null;
let presenceGuild: string | null = null;
/** What we track of each person in the call. */
interface VoiceLook { muted: boolean; deaf: boolean; streaming: boolean; camera: boolean; }
let presenceMembers = new Map<string, VoiceLook>();

function voiceLooks(callId: string | null) {
    const out = new Map<string, VoiceLook>();
    if (!callId) return out;
    const states = (VoiceStateStore.getVoiceStatesForChannel(callId) ?? {}) as Record<string, { selfMute?: boolean; mute?: boolean; selfDeaf?: boolean; deaf?: boolean; selfStream?: boolean; selfVideo?: boolean; }>;
    for (const [id, v] of Object.entries(states)) {
        out.set(id, { muted: !!(v.selfMute || v.mute), deaf: !!(v.selfDeaf || v.deaf), streaming: !!v.selfStream, camera: !!v.selfVideo });
    }
    return out;
}

function addPresence(userId: string, presence: Presence, self: boolean) {
    const joinOrLeave = presence === "joined" || presence === "left";
    if (!(joinOrLeave ? settings.store.showJoins : settings.store.showVoiceChanges)) return;
    const w = who(userId, presenceGuild);
    const at = Date.now();
    captions.presence(userId, w, presence, self, at);
    // Saved with the call's session by the app.
    if (getApp().authed) void Native.request("add-presence", { at, userId, name: w.name, avatar: w.avatar, presence, self });
}

/** Before the app hears you left: "You left the call", so it's saved with that call. */
function presenceLeave(callId: string | null) {
    if (!presenceCall || presenceCall === callId) return;
    const me = UserStore.getCurrentUser()?.id;
    if (me) addPresence(me, "left", true);
    presenceCall = null;
    presenceMembers = new Map();
}

/** After the app hears which call you're in: "You joined the call", then others coming and
 * going, and anyone (you too) muting, deafening, streaming or turning their camera on or off. */
function presenceUpdate(callId: string | null) {
    const ids = voiceLooks(callId);
    // When the plugin starts, whoever's there already isn't news.
    if (!presenceStarted) {
        presenceStarted = true;
        presenceCall = callId;
        presenceGuild = callGuildId();
        presenceMembers = ids;
        return;
    }
    if (!callId) return;
    const me = UserStore.getCurrentUser()?.id;
    if (presenceCall !== callId) {
        presenceCall = callId;
        presenceGuild = callGuildId();
        presenceMembers = ids;
        if (me) addPresence(me, "joined", true);
        return;
    }
    for (const [id, now] of ids) {
        const before = presenceMembers.get(id);
        if (!before) {
            if (id !== me) addPresence(id, "joined", false);
            continue;
        }
        const self = id === me;
        // Deafening mutes you too: say "deafened", not also "muted".
        if (now.deaf !== before.deaf) addPresence(id, now.deaf ? "deafened" : "undeafened", self);
        else if (now.muted !== before.muted) addPresence(id, now.muted ? "muted" : "unmuted", self);
        if (now.streaming !== before.streaming) addPresence(id, now.streaming ? "streaming" : "stream-ended", self);
        if (now.camera !== before.camera) addPresence(id, now.camera ? "camera-on" : "camera-off", self);
    }
    for (const id of presenceMembers.keys()) if (id !== me && !ids.has(id)) addPresence(id, "left", false);
    presenceMembers = ids;
}
let lastAppError = "";
let notRunningSince = 0;
let notifiedNotRunning = false;

function checkNotRunning(inCall: boolean) {
    if (appConnected || !inCall || pendingStart || notifiedNotRunning || !settings.store.showButton) {
        notRunningSince = 0;
        return;
    }
    notRunningSince ||= Date.now();
    if (Date.now() - notRunningSince < 5000) return;
    notifiedNotRunning = true;
    showNotification({
        title: "VoiceCaptions isn't running",
        body: "Start it to get captions in this call.",
        richBody: (
            <div className="vc-captions-notice">
                <span>Start it to get captions in this call.{lastAppError ? ` (${lastAppError})` : ""}</span>
                <Button size="small" onClick={() => void toggleTranscribe()}>Start captions</Button>
            </div>
        ),
        onClick: () => void toggleTranscribe(),
        noPersist: true,
    });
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

/** The Transcribe button's icon: green while captions are on, with a red dot while voice is recorded. */
function TranscribeIcon({ on, busy, rec }: { on: boolean; busy: boolean; rec: boolean; }) {
    return (
        <svg width="20" height="20" viewBox="0 0 24 24" style={{ opacity: busy ? 0.55 : 1 }}>
            {rec && (
                <mask id="vc-captions-rec-mask">
                    <rect width="24" height="24" fill="white" />
                    <circle cx="20" cy="4" r="5.5" fill="black" />
                </mask>
            )}
            {rec && <circle cx="20" cy="4" r="3.75" fill="var(--status-danger, #f23f43)" />}
            <path
                mask={rec ? "url(#vc-captions-rec-mask)" : undefined}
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
    useApp();
    if (!running || !showButton) return null;

    const busy = !!pendingStart && !captionsOn;
    const rec = recordingVoice();
    return (
        <PanelButton
            tooltipText={captionsOn ? (rec ? "Stop transcribing (recording voice)" : "Stop transcribing") : busy ? (appConnected ? "Starting captions…" : "Opening VoiceCaptions…") : "Transcribe"}
            icon={() => <TranscribeIcon on={captionsOn} busy={busy} rec={rec} />}
            role="switch"
            aria-checked={captionsOn}
            plated={props?.nameplate != null}
            onClick={() => void toggleTranscribe()}
        />
    );
}

function openSettings() {
    openPluginModal(Vencord.Plugins.plugins.VoiceCaptions);
}

/** Always shown (unless turned off), and in a call even if it is. */
function TitleBarButton() {
    const { titleBarButton } = settings.use(["titleBarButton"]);
    const inCall = useStateFromStores([SelectedChannelStore], () => !!SelectedChannelStore.getVoiceChannelId());
    useApp();
    return <TranscriptButton onOpenSettings={openSettings} visible={titleBarButton || inCall} />;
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
                // Right after Deafen (before Settings). GameActivityToggle inserts before Mute
                // and needs nothing between the row's start and Mute, so both keep working.
                match: /(?<=\(0,\i\.jsx\)\(\i,\{selfDeaf:[^{}]{0,400}?\}\))(?=,)/,
                replace: ",$self.TranscribeButton(arguments[0])"
            }
        },
        {
            // Discord's title bar: the Transcript button joins the buttons on the right.
            // Inserts into the children list, so it works alongside VencordToolbox's patch here.
            find: '?"BACK_FORWARD_NAVIGATION":',
            replacement: {
                match: /(?<=trailing:.{0,120}?\{children:\[)/,
                replace: "$self.TranscriptButton(),"
            }
        },
        {
            // Each tile in the call view (and the pop-out call): captions under the person.
            // VoiceBackground (usrbg) patches the start of this function; this adds a child.
            find: '"data-selenium-video-tile":',
            replacement: {
                match: /("data-selenium-video-tile":(\i),"data-call-tile":"",children:)(\i)(?=\})/,
                replace: "$1[$3,$self.TileCaption($2)]"
            }
        },
    ],

    TranscribeButton: ErrorBoundary.wrap(TranscribeButton, { noop: true }),

    flux: {
        MESSAGE_CREATE(action: Parameters<typeof onMessageCreate>[0]) {
            if (running) onMessageCreate(action);
        },
    },

    contextMenus: {
        "channel-context": channelContextMenu,
        "thread-context": channelContextMenu,
        "gdm-context": channelContextMenu,
    },

    TileCaption(userId: unknown) {
        if (!running || typeof userId !== "string") return null;
        return <TileCaption key="vc-captions" userId={userId} />;
    },

    TranscriptButton() {
        if (!running) return null;
        return <TitleBarButton />;
    },

    start() {
        // Vencord's patch tester (reporter) runs every plugin on the web, without native.ts.
        if (IS_REPORTER || !Native) return;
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
            enabled: settings.store.showCaptionBox,
        }));
        configureInline({
            linger: () => settings.store.lingerSeconds * 1000,
            tiles: () => settings.store.tileCaptions,
        });
        stopTilesWatch = onTilesChanged(n => overlay?.setSuppressed(n > 0));
        setRequester((cmd, args) => Native.request(cmd, args ?? {}));
        setFolderOpener(path => Native.openFolder(path));
        configureWatch({
            getWatched: () => settings.store.watchedChannels,
            setWatched: ids => { settings.store.watchedChannels = ids; },
            includeCallChat: () => settings.store.includeCallChat,
            who,
            // Saved with the call's session by the app, while captions are recording.
            save: line => { if (getApp().authed) void Native.request("add-message", line); },
        });
        configureRead({
            myId: () => UserStore.getCurrentUser()?.id ?? null,
            reportRead: t => { if (getApp().authed) void Native.request("mark-read", { t }); },
        });
        startReadTracking();
        configurePanel({
            hidMembers: () => settings.store.hidMembers,
            setHidMembers: v => { settings.store.hidMembers = v; },
            nameFor: savedName,
        });
        // The panel was open when Discord last closed: show the member list again.
        restoreMembers();
        actions.startApp = async () => {
            const error = await Native.launchApp(settings.store.appPath);
            if (error) showToast({ text: error, variant: "critical" });
            else lastConnectAttempt = 0;
        };
        actions.testMic = () => void testMic();
        actions.finishUpdate = finishUpdate;
        actions.pluginVersion = PLUGIN_VERSION;
        noticeTimer = setInterval(checkAppNotices, 5000);
        setTimeout(() => void checkPluginUpdate(), 15_000);
        pluginCheckTimer = setInterval(() => void checkPluginUpdate(), 12 * 3600_000);
        scanTimer = setInterval(scan, 1000);
        drainTimer = setInterval(() => void drain().catch(e => logger.error("drain failed", e)), 150);
    },

    stop() {
        if (!running) return;
        running = false;
        stopRecording();
        stopPlayback();
        clearInterval(scanTimer);
        clearInterval(drainTimer);
        clearInterval(noticeTimer);
        stopReadTracking();
        segmentOpen = false;
        presenceStarted = false;
        presenceCall = null;
        presenceMembers = new Map();
        clearInterval(pluginCheckTimer);
        micTestUntil = 0;
        setConnected(false);
        for (const key of [...taps.keys()]) stopTap(key);
        releaseSelfStream();
        void Native.disconnect();
        appConnected = false;
        captionsOn = false;
        pendingStart = 0;
        notify();
        lastVoiceKey = undefined;
        namesSent.clear();
        whoCache.clear();
        captions.clearLive();
        notRunningSince = 0;
        setPanelOpen(false);
        stopTilesWatch?.();
        overlay?.destroy();
        overlay = null;
        void ctx?.close();
        ctx = null;
    },
});
