/*
 * VoiceCaptions: chat messages in the Live transcript. Messages sent in the call's own
 * text chat (a voice channel's chat), and in channels you choose to watch, appear among
 * the captions as quoted boxes that link to the message.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { findGroupChildrenByChildId, NavContextMenuPatchCallback } from "@api/ContextMenu";
import { ChannelStore, GuildStore, Menu, SelectedChannelStore, useState } from "@webpack/common";

import { captions, ChatMessage, Who } from "./captions";

interface WatchConfig {
    /** Channel IDs, comma-separated (stored in the plugin's settings). */
    getWatched(): string;
    setWatched(ids: string): void;
    includeCallChat(): boolean;
    who(userId: string, guildId: string | null): Who;
    /** Hands a shown message to the app, to save with the call's session. */
    save(line: { at: number; userId: string; name: string; text: string; avatar: string | null; message: ChatMessage; }): void;
}

let config: WatchConfig | null = null;
export function configureWatch(c: WatchConfig) { config = c; }

const listListeners = new Set<() => void>();

export function watchedIds(): string[] {
    return (config?.getWatched() ?? "").split(",").map(s => s.trim()).filter(s => /^\d{17,20}$/.test(s));
}

function setWatched(ids: string[]) {
    config?.setWatched([...new Set(ids)].join(","));
    listListeners.forEach(l => l());
}

export const isWatched = (id: string) => watchedIds().includes(id);
export const toggleWatched = (id: string) => setWatched(isWatched(id) ? watchedIds().filter(x => x !== id) : [...watchedIds(), id]);

/** The channels whose messages show up now: the call's own chat and the watched ones. */
function activeChannels() {
    const set = new Set(watchedIds());
    const call = SelectedChannelStore.getVoiceChannelId();
    if (call && config?.includeCallChat()) set.add(call);
    return set;
}

function channelLabel(channelId: string) {
    const ch = ChannelStore.getChannel(channelId);
    if (!ch) return "a channel";
    if (ch.id === SelectedChannelStore.getVoiceChannelId()) return `${ch.name || "Call"} chat`;
    if (ch.name) return `#${ch.name}`;
    return "Direct message";
}

interface RawAttachment { filename?: string; url?: string; proxy_url?: string; content_type?: string; width?: number; }
interface RawMessage {
    id: string;
    channel_id: string;
    guild_id?: string;
    type?: number;
    content?: string;
    timestamp?: string;
    author?: { id: string; bot?: boolean; };
    attachments?: RawAttachment[];
}

// Normal messages and replies; not joins, pins, calls and other system messages.
const SHOWN_TYPES = new Set([0, 19]);

/** Flux MESSAGE_CREATE: a new message somewhere. */
export function onMessageCreate(action: { channelId?: string; guildId?: string; message?: RawMessage; optimistic?: boolean; }) {
    const m = action.message;
    if (!config || action.optimistic || !m?.author?.id) return;
    const channelId = action.channelId ?? m.channel_id;
    if (!activeChannels().has(channelId)) return;
    if (m.type != null && !SHOWN_TYPES.has(m.type)) return;
    const attachments = (m.attachments ?? []).map(a => ({
        name: a.filename ?? "file",
        url: a.proxy_url ?? a.url ?? "",
        image: /^image\//.test(a.content_type ?? "") || a.width != null,
    }));
    const content = m.content ?? "";
    if (!content.trim() && !attachments.length) return;
    const guildId = action.guildId ?? m.guild_id ?? ChannelStore.getChannel(channelId)?.guild_id ?? null;
    const message: ChatMessage = { id: m.id, channelId, guildId, channelName: channelLabel(channelId), content, attachments };
    const at = m.timestamp ? Date.parse(m.timestamp) || Date.now() : Date.now();
    const who = config.who(m.author.id, guildId);
    captions.chatMessage(m.author.id, who, message, at);
    config.save({ at, userId: m.author.id, name: who.name, text: content, avatar: who.avatar, message });
}

/** Right-click a text channel: "Show in VoiceCaptions". */
export const channelContextMenu: NavContextMenuPatchCallback = (children, { channel }) => {
    if (!channel?.id) return;
    const group = findGroupChildrenByChildId("mark-channel-read", children) ?? children;
    group.push(
        <Menu.MenuCheckboxItem
            id="vc-captions-watch"
            label="Show in VoiceCaptions"
            checked={isWatched(channel.id)}
            action={() => toggleWatched(channel.id)}
        />
    );
};

/** In the plugin's settings: the watched channels, with a way to remove each. */
export function WatchedChannels() {
    const [, rerender] = useState(0);
    useState(() => { const l = () => rerender(n => n + 1); listListeners.add(l); return l; });
    const ids = watchedIds();
    return (
        <div className="vc-captions-settings">
            <h3>Other channels in the Live tab</h3>
            <p className="vc-captions-note">Messages from these channels show up among the captions. Add a channel by right-clicking it and choosing <b>Show in VoiceCaptions</b>.</p>
            {!ids.length && <p className="vc-captions-note">None yet.</p>}
            {ids.map(id => {
                const ch = ChannelStore.getChannel(id);
                const guild = ch?.guild_id ? GuildStore.getGuild(ch.guild_id)?.name : null;
                return (
                    <div key={id} className="vc-captions-row">
                        <span className="vc-captions-row-text">
                            <span>{ch?.name ? `#${ch.name}` : ch ? "Direct message" : `Channel ${id}`}</span>
                            {guild && <small>{guild}</small>}
                        </span>
                        <button type="button" className="vc-captions-btn small" onClick={() => setWatched(ids.filter(x => x !== id))}>Remove</button>
                    </div>
                );
            })}
        </div>
    );
}
