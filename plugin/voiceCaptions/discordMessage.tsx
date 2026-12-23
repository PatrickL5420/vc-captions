/*
 * VoiceCaptions: chat messages in the transcript, drawn exactly as Discord draws them in a
 * text channel (its own message component: text, attachments, image grids, link previews,
 * videos, stickers...), like Vencord's MessageLinkEmbeds does.
 *
 * The message is Discord's current copy: from Discord's cache, or fetched when its line comes
 * into view (one request at a time, a little apart, so a long history doesn't send a burst).
 * Fetching also means images in old calls work: Discord's image links expire after a while,
 * and a fetched message comes with fresh ones.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { Message } from "@vencord/discord-types";
import { findComponentByCodeLazy } from "@webpack";
import { ChannelStore, Constants, MessageStore, RestAPI, useEffect, useRef, useState } from "@webpack/common";

/** Discord's message, as in a channel (the same component MessageLinkEmbeds uses). */
export const ChannelMessage = findComponentByCodeLazy("childrenExecutedCommand:", ".hideAccessories");

/** A message, or null if it couldn't be had (asked again after RETRY_MS: it may have been a
 * passing problem, like Discord's rate limit, rather than a deleted message). */
type Entry = { message: Message | null; at: number; } | "loading";
const RETRY_MS = 60_000;
const cache = new Map<string, Entry>();
const listeners = new Map<string, Set<() => void>>();
const queue: { channelId: string; id: string; }[] = [];
let busy = false;
const GAP_MS = 350;

const keyOf = (channelId: string, id: string) => `${channelId}:${id}`;

function settle(key: string, message: Message | null) {
    cache.set(key, { message, at: Date.now() });
    listeners.get(key)?.forEach(l => l());
}

async function pump() {
    if (busy) return;
    busy = true;
    while (queue.length) {
        const { channelId, id } = queue.shift()!;
        const key = keyOf(channelId, id);
        let message: Message | null = null;
        try {
            const res = await RestAPI.get({ url: Constants.Endpoints.MESSAGES(channelId), query: { limit: 1, around: id }, retries: 1 });
            const raw = res?.body?.[0];
            if (raw?.id === id) message = MessageStore.getMessages(channelId).receiveMessage(raw).get(id) ?? null;
        } catch { /* deleted, or no access any more: the saved copy is shown */ }
        settle(key, message);
        await new Promise(r => setTimeout(r, GAP_MS));
    }
    busy = false;
}

/** Discord's message, fetched once it's wanted (null if it can't be had; undefined while loading). */
function request(channelId: string, id: string) {
    const key = keyOf(channelId, id);
    const had = cache.get(key);
    if (had === "loading" || (had && (had.message || Date.now() - had.at < RETRY_MS))) return;
    const cached = MessageStore.getMessage(channelId, id);
    if (cached) { cache.set(key, { message: cached, at: Date.now() }); return; }
    cache.set(key, "loading");
    queue.push({ channelId, id });
    void pump();
}

/**
 * The message for a transcript line: from the cache straight away, or fetched when `el` comes
 * into view. Returns the message, null if Discord doesn't have it, or undefined while unknown.
 */
export function useDiscordMessage(channelId: string, id: string, el: { current: Element | null; }) {
    const key = keyOf(channelId, id);
    const read = () => {
        const cached = MessageStore.getMessage(channelId, id);
        if (cached) return cached;
        const e = cache.get(key);
        // A failure that's due a retry reads as unknown, so its line asks again.
        if (e === "loading" || !e || (!e.message && Date.now() - e.at >= RETRY_MS)) return undefined;
        return e.message;
    };
    const [message, setMessage] = useState<Message | null | undefined>(read);
    useEffect(() => {
        const l = () => setMessage(read());
        let set = listeners.get(key);
        if (!set) listeners.set(key, set = new Set());
        set.add(l);
        if (message !== undefined) return () => void set!.delete(l);
        // Only fetched when its line is near the screen.
        const io = new IntersectionObserver(entries => {
            if (!entries.some(e => e.isIntersecting)) return;
            io.disconnect();
            request(channelId, id);
            l();
        }, { rootMargin: "400px 0px" });
        if (el.current) io.observe(el.current);
        return () => { io.disconnect(); set!.delete(l); };
    }, [key]);
    return message;
}

/** The channel a message is in, if Discord has it. */
export const channelOf = (channelId: string) => ChannelStore.getChannel(channelId) ?? null;

/** Is the line's element on screen? For the caller's ref. */
export const useLineRef = () => useRef<HTMLDivElement>(null);

const VIDEO = /\.(mp4|webm|mov|mkv|avi)$/i;
const AUDIO = /\.(mp3|ogg|wav|m4a|flac|opus)$/i;

/**
 * A chat message as text for Recap: what was typed, then what was posted, in brackets, e.g.
 * "look [image] [link: "Some article"]". From Discord's copy when it has one (attachments,
 * link previews, stickers), otherwise from the copy saved with the call.
 */
export function describeMessage(m: { id: string; channelId: string; content?: string; attachments?: { name: string; image: boolean; }[]; }, text = m.content ?? "") {
    const tags: string[] = [];
    const fetched = cache.get(keyOf(m.channelId, m.id));
    const live = (MessageStore.getMessage(m.channelId, m.id) ?? (fetched && fetched !== "loading" ? fetched.message : null)) as any;
    if (live) {
        for (const a of live.attachments ?? []) {
            const name = String(a.filename ?? String(a.url ?? "").split(/[?#]/)[0].split("/").pop() ?? "file");
            const type = String(a.content_type ?? "");
            if (type === "image/gif" || /\.gif$/i.test(name)) tags.push("[gif]");
            else if (type.startsWith("image/") || /\.(png|jpe?g|webp|avif|bmp)$/i.test(name)) tags.push("[image]");
            else if (type.startsWith("video/") || VIDEO.test(name)) tags.push(`[video: ${name}]`);
            else if (type.startsWith("audio/") || AUDIO.test(name)) tags.push(`[audio: ${name}]`);
            else tags.push(`[file: ${name}]`);
        }
        for (const e of live.embeds ?? []) {
            const kind = String(e.type ?? "");
            const title = String(e.rawTitle ?? e.title ?? e.provider?.name ?? "").trim();
            if (kind === "image") tags.push("[image]");
            else if (kind === "gifv") tags.push("[gif]");
            else if (kind === "video") tags.push(title ? `[video: "${title}"]` : "[video]");
            else if (title) tags.push(`[link: "${title}"]`);
            else if (e.url) { try { tags.push(`[link: ${new URL(e.url).hostname}]`); } catch { tags.push("[link]"); } }
        }
        for (const st of live.stickerItems ?? live.sticker_items ?? []) tags.push(`[sticker: ${st.name ?? "sticker"}]`);
    } else {
        for (const a of m.attachments ?? []) {
            if (/\.gif$/i.test(a.name)) tags.push("[gif]");
            else if (a.image) tags.push("[image]");
            else if (VIDEO.test(a.name)) tags.push(`[video: ${a.name}]`);
            else if (AUDIO.test(a.name)) tags.push(`[audio: ${a.name}]`);
            else tags.push(`[file: ${a.name}]`);
        }
    }
    return [text.trim(), ...tags].filter(Boolean).join(" ");
}
