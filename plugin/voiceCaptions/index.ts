/*
 * VoiceCaptions: live, per-speaker captions for Discord voice calls (Vesktop).
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * How it works:
 *   - On web and Vesktop, Discord plays each person through their own MediaStream,
 *     found in MediaEngineStore connection "outputs" and keyed by user ID.
 *   - We tap each stream (Discord's playback is untouched), downsample to 16 kHz,
 *     gate on speech, and send PCM tagged with the user ID to native.ts.
 *   - native.ts forwards it to the local helper (Deepgram or sherpa-onnx), and
 *     captions come back labeled with the same user ID.
 */

import { definePluginSettings } from "@api/Settings";
import { Logger } from "@utils/Logger";
import definePlugin, { makeRange, OptionType, PluginNative } from "@utils/types";
import { ChannelStore, GuildMemberStore, MediaEngineStore, SelectedChannelStore, UserStore } from "@webpack/common";

import { GateOptions, SpeakerTap } from "./audio";
import { CaptionOverlay } from "./overlay";

const Native = VencordNative.pluginHelpers.VoiceCaptions as PluginNative<typeof import("./native")>;
const logger = new Logger("VoiceCaptions");

const settings = definePluginSettings({
    helperPort: {
        type: OptionType.NUMBER,
        description: "Port of the local captions helper",
        default: 7317,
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
let helperConnected = false;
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

function startTap(key: string, userId: string, stream: MediaStream, track: MediaStreamTrack) {
    if (!ctx) return;
    const tap = new SpeakerTap(ctx, stream, track, gateOptions, {
        onAudio: pcm => {
            if (!helperConnected) return;
            if (!namesSent.has(userId)) {
                namesSent.add(userId);
                void Native.sendControl({ type: "name", userId, name: displayName(userId) });
            }
            void Native.sendAudio(userId, new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
        },
        onUtteranceEnd: () => {
            if (helperConnected) void Native.sendControl({ type: "utterance-end", userId });
        },
    });
    taps.set(key, { tap, userId });
}

function stopTap(key: string) {
    const entry = taps.get(key);
    if (!entry) return;
    entry.tap.close();
    taps.delete(key);
    if (helperConnected) void Native.sendControl({ type: "user-left", userId: entry.userId });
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

    if (Date.now() - lastConnectAttempt > 3000 && !helperConnected) {
        lastConnectAttempt = Date.now();
        void Native.connect(settings.store.helperPort);
    }

    const wanted = new Map<string, { userId: string; stream: MediaStream; track: MediaStreamTrack; }>();

    if (inCall) {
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

    if (!settings.store.captionSelf || !inCall) {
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

interface HelperMessage {
    type: string;
    userId?: string;
    text?: string;
    final?: boolean;
    message?: string;
}

async function drain() {
    if (!running) return;
    const { connected, lastError, messages } = await Native.drain();
    if (connected && !helperConnected) namesSent.clear();
    helperConnected = connected;
    overlay?.setStatus(connected ? "" : `Captions helper not reachable on port ${settings.store.helperPort}${lastError ? ` (${lastError})` : ""}`);
    if (!connected && !SelectedChannelStore.getVoiceChannelId()) overlay?.setStatus("");

    for (const raw of messages as HelperMessage[]) {
        if (raw.type === "caption" && raw.userId && raw.text) {
            overlay?.caption(raw.userId, displayName(raw.userId), raw.text, !!raw.final);
        } else if (raw.type === "error") {
            logger.error("Helper:", raw.message);
        }
    }
}

export default definePlugin({
    name: "VoiceCaptions",
    description: "Live captions for each person in a voice call, using a local helper (Deepgram or sherpa-onnx). Vesktop/web only.",
    authors: [{ name: "you", id: 0n }],
    settings,

    start() {
        if (IS_DISCORD_DESKTOP) {
            logger.warn("The official desktop app plays voice natively, so per-user streams aren't available. Use Vesktop.");
            return;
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
        helperConnected = false;
        namesSent.clear();
        overlay?.destroy();
        overlay = null;
        void ctx?.close();
        ctx = null;
    },
});
