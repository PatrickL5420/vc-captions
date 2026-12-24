/*
 * VoiceCaptions: the Transcript button in Discord's title bar and the panel it opens,
 * docked on the right. Two tabs:
 *   - Live: this call's captions as Discord-style messages (and setup help when
 *     captions can't start yet).
 *   - History: past calls saved by the app, search across all of them, and a call's
 *     full transcript.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import ErrorBoundary from "@components/ErrorBoundary";
import { copyToClipboard } from "@utils/clipboard";
import { findComponentByCodeLazy, findCssClassesLazy } from "@webpack";
import { ChannelSectionStore, ContextMenuApi, FluxDispatcher, IconUtils, Menu, NavigationRouter, openMediaModal, Parser, ReactDOM, SelectedChannelStore, showToast, TextInput, Timestamp, useEffect, useLayoutEffect, useMemo, useRef, useState } from "@webpack/common";
import type { ReactNode } from "react";

import { ask, openFolder, SearchHit, SessionLine, SessionMeta, useApp } from "./appstate";
import { SetupCard } from "./appui";
import { ChatMessage, Presence, presenceText, useCaptions, useTranscript } from "./captions";
import { markAllRead, setPanelLive, setRowVisible, useReadState } from "./readstate";
import { channelOf, ChannelMessage, describeMessage, useDiscordMessage } from "./discordMessage";
import { confirmDelete, DayDivider, DiscordTooltips, openProfile, Spinner, thinScroller } from "./discordui";
import { Icon } from "./icons";
import { PLUGIN_VERSION } from "./version";
import { Clip, clipIn, indexClips, Part, partsFor, play, PlayItem, stopPlayback, useLiveClips, usePlayback } from "./voice";
import { jumpToLine, RecapBanner, RecapCard, RecapState, SelectionRecap, useRecap } from "./recap";

// The same title bar button Vencord's own toolbox uses.
const HeaderBarIcon = findComponentByCodeLazy(".HEADER_BAR_BADGE_BOTTOM,", 'position:"bottom"');
// Discord's main layout (server list, channel list, page). The panel docks like Discord's
// search panel: the page gets narrower, and the panel sits in the space it frees.
const Layout = findCssClassesLazy("base", "guilds", "sidebar", "panels", "page");
// Discord's own "NEW" divider and "new messages since" bar, so they look exactly the same.
const DividerCss = findCssClassesLazy("divider", "isUnread", "unreadPill", "unreadPillCap", "unreadPillCapStroke");
const BarCss = findCssClassesLazy("newMessagesBar", "barButtonMain", "barButtonAlt", "buttonWrapper", "markAsReadText", "barButtonIcon", "span");
/** Discord's classes, or "" if Discord renamed them (then our fallback styles apply). */
function cls<T extends object>(css: T, key: keyof T) {
    try { return (css[key] as unknown as string) ?? ""; } catch { return ""; }
}

// Discord's own message styles (the same lookups Vencord's ReviewDB uses), so caption lines and
// chat messages look exactly like a channel's messages. If Discord renames them, the panel's
// own look (drawn the same way) is used instead.
const MsgCss = findCssClassesLazy("avatar", "wrapper", "cozy", "clickable", "username") as Record<string, string>;
const RowCss = findCssClassesLazy("cozyMessage", "message", "groupStart", "buttons", "buttonsInner");
const MarkupCss = findCssClassesLazy("markup", "codeContainer");
const d = (key: string) => cls(MsgCss, key);
const discordStyled = () => !!(d("wrapper") && d("contents") && d("header") && d("messageContent"));

// The member list: hidden while the panel is open (it would squeeze the chat between two
// sidebars), and shown again when it closes. Uses Discord's own toggle, so Discord's
// member list button stays right. The "we hid it" flag is saved, so a quit or crash while
// the panel is open doesn't leave the member list hidden for good.
let panelConfig: {
    hidMembers(): boolean;
    setHidMembers(v: boolean): void;
    /** The name to show for someone in a saved call (see savedName in index.tsx). */
    nameFor?(userId: string, saved: string, channel: SessionMeta["channel"]): string;
} | null = null;
const nameIn = (userId: string | undefined, saved: string, channel: SessionMeta["channel"]) =>
    userId && panelConfig?.nameFor ? panelConfig.nameFor(userId, saved, channel) : saved;
export function configurePanel(c: NonNullable<typeof panelConfig>) { panelConfig = c; }

function membersOpen() {
    try {
        return !!(ChannelSectionStore as unknown as { getState(): { isMembersOpen?: boolean; }; }).getState().isMembersOpen;
    } catch {
        return false;
    }
}
const toggleMembers = () => FluxDispatcher.dispatch({ type: "CHANNEL_TOGGLE_MEMBERS_SECTION" });

/** Shows the member list again if the panel hid it. */
export function restoreMembers() {
    if (!panelConfig?.hidMembers()) return;
    if (!membersOpen()) toggleMembers();
    panelConfig.setHidMembers(false);
}

function useMembersHidden() {
    useEffect(() => {
        if (membersOpen()) {
            toggleMembers();
            panelConfig?.setHidMembers(true);
        }
        return restoreMembers;
    }, []);
}

/** Makes room for the panel while it's open. Without the layout classes it floats instead. */
function useDocked() {
    useEffect(() => {
        let page: string | undefined;
        try { page = Layout.page?.split(" ")[0]; } catch { /* Discord changed its layout */ }
        if (!page) return;
        const style = document.createElement("style");
        style.id = "vc-captions-dock";
        style.textContent = `.${page}{margin-inline-end:var(--vc-captions-panel-width)!important;width:calc(100% - var(--vc-captions-panel-width))!important}`;
        document.head.append(style);
        document.documentElement.classList.add("vc-captions-docked");
        return () => {
            style.remove();
            document.documentElement.classList.remove("vc-captions-docked");
        };
    }, []);
}

type Tab = "live" | "history";
let open = false;
let tab: Tab = "live";
const openListeners = new Set<() => void>();
export function setPanelOpen(on: boolean, which?: Tab) {
    open = on;
    if (which) tab = which;
    openListeners.forEach(l => l());
}
function setTab(t: Tab) {
    tab = t;
    openListeners.forEach(l => l());
}
function usePanel() {
    const [, set] = useState(0);
    useEffect(() => {
        const l = () => set(n => n + 1);
        openListeners.add(l);
        return () => void openListeners.delete(l);
    }, []);
    return { open, tab };
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const fullFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });
const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });

/** Discord's timestamp next to a name: "Today at 2:01 AM", "Yesterday at...", or the date. */
function calendarLabel(t: number) {
    const day = new Date(t).toDateString();
    if (day === new Date().toDateString()) return `Today at ${timeFmt.format(t)}`;
    if (day === new Date(Date.now() - 86_400_000).toDateString()) return `Yesterday at ${timeFmt.format(t)}`;
    return `${shortDateFmt.format(t)}, ${timeFmt.format(t)}`;
}
const shortDateFmt = new Intl.DateTimeFormat(undefined, { day: "2-digit", month: "2-digit", year: "numeric" });

function dayLabel(t: number) {
    const d = new Date(t).toDateString();
    if (d === new Date().toDateString()) return "Today";
    if (d === new Date(Date.now() - 86_400_000).toDateString()) return "Yesterday";
    return dayFmt.format(t);
}

function duration(ms: number) {
    const min = Math.round(ms / 60_000);
    return min < 60 ? `${Math.max(1, min)} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

function GearIcon() {
    return (
        <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
            <path fill="currentColor" d="M10.56 1.1c-.46.05-.7.53-.64.98.18 1.16-.19 2.2-.98 2.53-.8.33-1.79-.15-2.49-1.1-.27-.36-.78-.52-1.14-.24-.77.59-1.45 1.27-2.04 2.04-.28.36-.12.87.24 1.14.96.7 1.43 1.7 1.1 2.49-.33.8-1.37 1.16-2.53.98-.45-.07-.93.18-.99.64a11.1 11.1 0 0 0 0 2.88c.06.46.54.7.99.64 1.16-.18 2.2.19 2.53.98.33.8-.14 1.79-1.1 2.49-.36.27-.52.78-.24 1.14.59.77 1.27 1.45 2.04 2.04.36.28.87.12 1.14-.24.7-.96 1.7-1.43 2.49-1.1.8.33 1.16 1.37.98 2.53-.07.45.18.93.64.99a11.1 11.1 0 0 0 2.88 0c.46-.06.7-.54.64-.99-.18-1.16.19-2.2.98-2.53.8-.33 1.79.14 2.49 1.1.27.36.78.52 1.14.24.77-.59 1.45-1.27 2.04-2.04.28-.36.12-.87-.24-1.14-.96-.7-1.43-1.7-1.1-2.49.33-.8 1.37-1.16 2.53-.98.45.07.93-.18.99-.64a11.1 11.1 0 0 0 0-2.88c-.06-.46-.54-.7-.99-.64-1.16.18-2.2-.19-2.53-.98-.33-.8.14-1.79 1.1-2.49.36-.27.52-.78.24-1.14a11.07 11.07 0 0 0-2.04-2.04c-.36-.28-.87-.12-1.14.24-.7.96-1.7 1.43-2.49 1.1-.8-.33-1.16-1.37-.98-2.53.07-.45-.18-.93-.64-.99a11.1 11.1 0 0 0-2.88 0ZM16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z" />
        </svg>
    );
}

function CloseIcon() {
    return <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M17.3 5.3a1 1 0 1 1 1.4 1.4L13.42 12l5.3 5.3a1 1 0 0 1-1.42 1.4L12 13.42l-5.3 5.3a1 1 0 0 1-1.4-1.42L10.58 12l-5.3-5.3a1 1 0 0 1 1.42-1.4L12 10.58l5.3-5.3Z" /></svg>;
}

function highlight(text: string, query: string) {
    if (!query) return text;
    const parts: ReactNode[] = [];
    const lower = text.toLowerCase();
    const q = query.toLowerCase();
    let i = 0;
    let at: number;
    while ((at = lower.indexOf(q, i)) !== -1) {
        if (at > i) parts.push(text.slice(i, at));
        parts.push(<mark key={at} className="vc-captions-mark">{text.slice(at, at + q.length)}</mark>);
        i = at + q.length;
    }
    if (i < text.length) parts.push(text.slice(i));
    return parts;
}

function Avatar({ name, avatar }: { name: string; avatar?: string | null; }) {
    const [failed, setFailed] = useState(false);
    if (avatar && !failed) {
        return <img className="vc-captions-panel-avatar" src={avatar} alt="" draggable={false} onError={() => setFailed(true)} />;
    }
    const initials = name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => [...w][0]).join("").toUpperCase() || "?";
    return <div className="vc-captions-panel-avatar vc-captions-initials">{initials}</div>;
}

/**
 * A line as a Discord message: avatar, name and time when it starts a group (a new person, or
 * 5 minutes on), otherwise just the time in the margin on hover. children: what was said.
 */
function Row({ l, head, focused, heard, mark, tools, children, menu }: {
    l: Line; head: boolean; focused?: boolean; heard?: boolean; mark: string; tools?: ReactNode; children: ReactNode;
    /** Right-click: the line's menu (not over a chat message's own content: Discord has its own there). */
    menu?(e: React.MouseEvent): void;
}) {
    const onContextMenu = menu && ((e: React.MouseEvent) => {
        if ((e.target as Element).closest(".vc-captions-chatbox [class*='message_'], .vc-captions-chatbox a, .vc-captions-chatbox img")) return;
        menu(e);
    });
    const profile = l.userId ? () => openProfile(l.userId) : undefined;
    const states = [focused && "vc-captions-msg-focus", heard && "vc-captions-msg-playing"];
    if (!discordStyled()) {
        return (
            <div data-line-body onContextMenu={onContextMenu} className={["vc-captions-msg", head && "vc-captions-msg-head", ...states].filter(Boolean).join(" ")}>
                {tools}
                {head
                    ? <Avatar name={l.name} avatar={l.avatar} />
                    : <time className="vc-captions-msg-gutter" title={fullFmt.format(l.t)}>{timeFmt.format(l.t)}</time>}
                <div className="vc-captions-msg-body">
                    {head && (
                        <div className="vc-captions-msg-meta">
                            <span className="vc-captions-msg-name" style={{ color: l.color ?? undefined }}>{highlight(l.name, mark)}</span>
                            <time title={fullFmt.format(l.t)}>{timeFmt.format(l.t)}</time>
                        </div>
                    )}
                    {children}
                </div>
            </div>
        );
    }
    return (
        <div
            data-line-body
            role="article"
            onContextMenu={onContextMenu}
            className={[cls(RowCss, "message"), cls(RowCss, "cozyMessage"), head && cls(RowCss, "groupStart"), d("wrapper"), d("cozy"), d("zalgo"),
                "vc-captions-drow", head && "vc-captions-drow-head", ...states].filter(Boolean).join(" ")}
        >
            {tools}
            <div className={d("contents")}>
                {head
                    ? (
                        <>
                            <DiscordAvatar name={l.name} avatar={l.avatar} userId={l.userId} onClick={profile} />
                            <h3 className={d("header")}>
                                <span className={d("headerText")}>
                                    <span
                                        className={`${d("username")}${profile ? ` ${d("clickable")} vc-captions-name-link` : ""}`}
                                        style={{ color: l.color ?? undefined }}
                                        role={profile ? "button" : undefined}
                                        tabIndex={profile ? 0 : undefined}
                                        onClick={profile}
                                        onKeyDown={profile && (e => { if (e.key === "Enter") profile(); })}
                                    >{highlight(l.name, mark)}</span>
                                </span>
                                <Stamp t={l.t} />
                            </h3>
                        </>
                    )
                    : (
                        <Stamp t={l.t} gutter />
                    )}
                {children}
            </div>
        </div>
    );
}

/** Discord's timestamp (its text and its full-date tooltip); the panel's own if Discord renamed it. */
function Stamp({ t, gutter = false }: { t: number; gutter?: boolean; }) {
    const own = gutter
        ? <span className={`${d("timestamp")} ${d("timestampVisibleOnHover")} ${d("alt")}`}><time dateTime={new Date(t).toISOString()} title={fullFmt.format(t)}>{timeFmt.format(t)}</time></span>
        : <span className={`${d("timestamp")} ${d("timestampInline")}`}><time dateTime={new Date(t).toISOString()} title={fullFmt.format(t)}>{calendarLabel(t)}</time></span>;
    return (
        <ErrorBoundary noop fallback={() => own}>
            {gutter
                ? <Timestamp timestamp={new Date(t)} cozyAlt isVisibleOnlyOnHover />
                : <Timestamp timestamp={new Date(t)} />}
        </ErrorBoundary>
    );
}

function DiscordAvatar({ name, avatar, userId, onClick }: { name: string; avatar?: string | null; userId?: string; onClick?(): void; }) {
    // Their picture; failing that Discord's default avatar for them (as in chat); then initials.
    const [failed, setFailed] = useState<string[]>([]);
    const src = [avatar, defaultAvatar(userId)].find((u): u is string => !!u && !failed.includes(u));
    const look = `${d("avatar")}${onClick ? ` ${d("clickable")}` : ""} vc-captions-davatar`;
    if (src) return <img className={look} src={src} alt="" aria-hidden="true" draggable={false} onClick={onClick} onError={() => setFailed(f => [...f, src])} />;
    const initials = name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => [...w][0]).join("").toUpperCase() || "?";
    return <div className={`${look} vc-captions-initials`} aria-hidden="true" onClick={onClick}>{initials}</div>;
}

/** Discord's default avatar for someone (the coloured Discord logo), or null. */
function defaultAvatar(userId?: string | null) {
    if (!userId || !/^\d{15,22}$/.test(userId)) return null;
    try { return IconUtils.getDefaultAvatarURL(userId) ?? null; } catch { return null; }
}

/** Said text, styled as a Discord message's. */
const Said = ({ children }: { children: ReactNode; }) => <div className={`${cls(MarkupCss, "markup")} ${d("messageContent")} vc-captions-msg-text`}>{children}</div>;

interface Line { key: string | number; t: number; userId: string; name: string; text: string; from?: number; to?: number; color?: string | null; avatar?: string | null; message?: ChatMessage; event?: "started" | "stopped"; presence?: Presence; self?: boolean; }

/** Discord's red "NEW" divider, with its notched pill. */
function NewDivider() {
    return (
        <div className={`vc-captions-newdiv ${cls(DividerCss, "divider")} ${cls(DividerCss, "isUnread")}`} role="separator" aria-label="New messages">
            <span className={`vc-captions-newpill ${cls(DividerCss, "unreadPill")}`}>
                <svg className={cls(DividerCss, "unreadPillCap")} width="8" height="13" viewBox="0 0 8 13" aria-hidden="true">
                    <path className={cls(DividerCss, "unreadPillCapStroke")} stroke="currentColor" fill="transparent" d="M8.16639 0.5H9C10.933 0.5 12.5 2.067 12.5 4V9C12.5 10.933 10.933 12.5 9 12.5H8.16639C7.23921 12.5 6.34992 12.1321 5.69373 11.4771L0.707739 6.5L5.69373 1.52292C6.34992 0.86789 7.23921 0.5 8.16639 0.5Z" />
                </svg>
                New
            </span>
        </div>
    );
}

/** "Captions started" / "Captions stopped", between wavy lines. */
function WavyDivider({ event, t }: { event: "started" | "stopped"; t: number; }) {
    return (
        <div className={`vc-captions-wavy vc-captions-wavy-${event}`} role="separator">
            <span className="vc-captions-wave" />
            <span className="vc-captions-wavy-label" title={fullFmt.format(t)}>Captions {event} · {timeFmt.format(t)}</span>
            <span className="vc-captions-wave" />
        </div>
    );
}

/* Gutter icons (grey) for joins, leaves and voice changes; "off" ones are slashed. */
const ARROW_IN = "M13.3 4.3a1 1 0 0 1 1.4 0l7 7a1 1 0 0 1 0 1.4l-7 7a1 1 0 0 1-1.4-1.4L18.6 13H3a1 1 0 1 1 0-2h15.6l-5.3-5.3a1 1 0 0 1 0-1.4Z";
const ARROW_OUT = "M10.7 4.3a1 1 0 0 1 0 1.4L5.4 11H21a1 1 0 1 1 0 2H5.4l5.3 5.3a1 1 0 0 1-1.4 1.4l-7-7a1 1 0 0 1 0-1.4l7-7a1 1 0 0 1 1.4 0Z";
const MIC = "M12 2a4 4 0 0 0-4 4v5a4 4 0 0 0 8 0V6a4 4 0 0 0-4-4ZM6 11a1 1 0 1 0-2 0 8 8 0 0 0 7 7.9V21H8a1 1 0 1 0 0 2h8a1 1 0 1 0 0-2h-3v-2.1a8 8 0 0 0 7-7.9 1 1 0 1 0-2 0 6 6 0 0 1-12 0Z";
const HEADPHONES = "M12 3a9 9 0 0 0-9 9v5a3 3 0 0 0 3 3h1a2 2 0 0 0 2-2v-4a2 2 0 0 0-2-2H5a7 7 0 0 1 14 0h-2a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2h1a3 3 0 0 0 3-3v-5a9 9 0 0 0-9-9Z";
const SCREEN = "M4 3a3 3 0 0 0-3 3v9a3 3 0 0 0 3 3h7v2H8a1 1 0 1 0 0 2h8a1 1 0 1 0 0-2h-3v-2h7a3 3 0 0 0 3-3V6a3 3 0 0 0-3-3H4Z";
const CAMERA = "M4 5a3 3 0 0 0-3 3v8a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-1.4l4.4 2.9A1 1 0 0 0 23 16.6V7.4a1 1 0 0 0-1.6-.9L17 9.4V8a3 3 0 0 0-3-3H4Z";
const PRESENCE_LOOK: Record<Presence, { icon: string; tone: "on" | "off"; slash?: boolean; }> = {
    joined: { icon: ARROW_IN, tone: "on" },
    left: { icon: ARROW_OUT, tone: "off" },
    muted: { icon: MIC, tone: "off", slash: true },
    unmuted: { icon: MIC, tone: "on" },
    deafened: { icon: HEADPHONES, tone: "off", slash: true },
    undeafened: { icon: HEADPHONES, tone: "on" },
    streaming: { icon: SCREEN, tone: "on" },
    "stream-ended": { icon: SCREEN, tone: "off", slash: true },
    "camera-on": { icon: CAMERA, tone: "on" },
    "camera-off": { icon: CAMERA, tone: "off", slash: true },
};

/** "Mira joined the call", "Jo muted"..., like Discord's system messages: an icon in the gutter. */
function PresenceLine({ l, mark, focused }: { l: Line; mark: string; focused: boolean; }) {
    const kind = l.presence!;
    const look = PRESENCE_LOOK[kind] ?? PRESENCE_LOOK.joined;
    return (
        <div data-line-body className={`vc-captions-msg vc-captions-presence vc-captions-presence-${look.tone}${focused ? " vc-captions-msg-focus" : ""}`}>
            <span className="vc-captions-msg-gutter vc-captions-presence-icon" aria-hidden="true">
                <svg width="16" height="16" viewBox="0 0 24 24">
                    {look.slash && (
                        // A gap around the slash, like Discord's own muted icons.
                        <mask id="vc-captions-slash-gap">
                            <rect width="24" height="24" fill="white" />
                            <path d="M3 3 21 21" stroke="black" strokeWidth="6" strokeLinecap="round" />
                        </mask>
                    )}
                    <path fill="currentColor" d={look.icon} mask={look.slash ? "url(#vc-captions-slash-gap)" : undefined} />
                    {look.slash && <path d="M3 3 21 21" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />}
                </svg>
            </span>
            <div className="vc-captions-msg-body">
                <span className="vc-captions-presence-text">
                    {l.self
                        ? <b>You</b>
                        : <b style={{ color: l.color ?? undefined }}>{highlight(l.name, mark)}</b>}
                    {" "}{presenceText(kind, l.self)}
                </span>
                <time title={fullFmt.format(l.t)}>{timeFmt.format(l.t)}</time>
            </div>
        </div>
    );
}

/** Discord's "12 new messages since 3:42 PM" bar, with Mark As Read. */
function NewMessagesBar({ count, since, onJump, onRecap }: { count: number; since: number; onJump(): void; onRecap(): void; }) {
    const when = new Date(since).toDateString() === new Date().toDateString() ? timeFmt.format(since) : `${dayFmt.format(since)} ${timeFmt.format(since)}`;
    const text = `${count >= 50 ? "50+" : count} new message${count === 1 ? "" : "s"} since ${when}`;
    return (
        <div className={`vc-captions-newbar ${cls(BarCss, "newMessagesBar")}`}>
            <button type="button" className={`vc-captions-newbar-main ${cls(BarCss, "barButtonMain")}`} onClick={onJump} aria-label="Jump to the first new message">
                <span className={`vc-captions-newbar-text ${cls(BarCss, "span")}`}>{text}</span>
            </button>
            <div className={cls(BarCss, "buttonWrapper")}>
                <button type="button" className={`vc-captions-newbar-recap ${cls(BarCss, "barButtonAlt")}`} onClick={onRecap} title="Recap: a few short points about what you missed" aria-label="Recap what you missed">
                    <Icon name="sparkles" />
                    <span className={`vc-captions-newbar-label ${cls(BarCss, "markAsReadText")}`}>Recap</span>
                </button>
                <button type="button" className={`vc-captions-newbar-alt ${cls(BarCss, "barButtonAlt")}`} onClick={markAllRead} title="Mark As Read" aria-label="Mark As Read">
                    <span className={`vc-captions-newbar-label ${cls(BarCss, "markAsReadText")}`}>Mark As Read</span>
                    <svg className={`vc-captions-newbar-icon ${cls(BarCss, "barButtonIcon")}`} width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
                        <path fill="currentColor" d="M12.66 21.98c.4-.03.56-.51.28-.8l-.06-.06a3 3 0 1 1 4.24-4.24l.53.52c.2.2.5.2.7 0l2.53-2.52a3 3 0 0 1 .64-.5c.14-.07.24-.2.27-.34a10 10 0 1 0-18.24 3.32c.13.19.11.44-.04.61l-2.06 2.37A1 1 0 0 0 2.2 22H12c.22 0 .44 0 .66-.02Z" />
                        <path fill="currentColor" d="M23.7 17.7a1 1 0 0 0-1.4-1.4L18 20.58l-2.3-2.3a1 1 0 0 0-1.4 1.42l3 3a1 1 0 0 0 1.4 0l5-5Z" />
                    </svg>
                </button>
            </div>
        </div>
    );
}

function ChannelIcon() {
    return <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M10.99 3.16A1 1 0 1 0 9 2.84L8.15 8H4a1 1 0 0 0 0 2h3.82l-.67 4H3a1 1 0 1 0 0 2h3.82l-.8 4.84a1 1 0 0 0 1.97.32L8.85 16h4.97l-.8 4.84a1 1 0 0 0 1.97.32l.86-5.16H20a1 1 0 1 0 0-2h-3.82l.67-4H21a1 1 0 1 0 0-2h-3.82l.8-4.84a1 1 0 1 0-1.97-.32L15.15 8h-4.97l.8-4.84ZM14.15 14l.67-4H9.85l-.67 4h4.97Z" /></svg>;
}

function jumpTo(m: ChatMessage) {
    NavigationRouter.transitionTo(`/channels/${m.guildId ?? "@me"}/${m.channelId}/${m.id}`);
}

/**
 * A chat message line: part of its author's group like a caption (the header above it when
 * the person changes), in a box headed by its channel (click: go to it). Inside, the message as
 * Discord shows it (its text, attachments, image grids, link previews...), without Discord's own
 * avatar and name. Until Discord's copy arrives, or if it can't (deleted, no access any more),
 * or while searching (to highlight matches), the saved copy is shown instead.
 */
function ChatLine({ l, m, head, focused, divider, newDay, mark, focusRef, menu }: {
    l: Line; m: ChatMessage; head: boolean; focused: boolean; divider: boolean; newDay: boolean; mark: string;
    focusRef?: { current: HTMLDivElement | null; }; menu?(e: React.MouseEvent): void;
}) {
    const ref = useRef<HTMLDivElement | null>(null);
    const message = useDiscordMessage(m.channelId, m.id, ref);
    const channel = message ? channelOf(m.channelId) : null;
    const discord = !!message && !!channel && !mark;
    return (
        <div ref={el => { ref.current = el; if (focusRef) focusRef.current = el; }} data-line-id={l.key} className={divider ? "vc-captions-first-new" : undefined}>
            {newDay && <DayDivider>{dayLabel(l.t)}</DayDivider>}
            {divider && <NewDivider />}
            <Row l={l} head={head} focused={focused} mark={mark} menu={menu}>
                <div className="vc-captions-chatbox">
                    <button type="button" className="vc-captions-chatbox-head" onClick={() => jumpTo(m)} title="Go to this message">
                        <ChannelIcon /><span>{m.channelName}</span><span className="vc-captions-chatbox-jump">Jump</span>
                    </button>
                    {discord
                        ? (
                            <ErrorBoundary noop>
                                <ChannelMessage
                                    id={`vc-captions-${m.id}`}
                                    message={message}
                                    channel={channel}
                                    subscribeToComponentDispatch={false}
                                    compact={false}
                                />
                            </ErrorBoundary>
                        )
                        : <SavedMessage m={m} query={mark} />}
                </div>
            </Row>
        </div>
    );
}

/** The copy of a chat message saved with the call: its text, images and files. */
function SavedMessage({ m, query }: { m: ChatMessage; query: string; }) {
    // An image whose saved link no longer works (Discord's links expire) is listed by name.
    const [broken, setBroken] = useState<string[]>([]);
    const images = m.attachments.filter(a => a.image && a.url && !broken.includes(a.url));
    const files = m.attachments.filter(a => !(a.image && a.url) || broken.includes(a.url));
    // An image opens full screen in Discord's own viewer, at the one clicked.
    const openImages = (e: { stopPropagation(): void; currentTarget: HTMLImageElement; }, start: number) => {
        e.stopPropagation();
        const shown = [...(e.currentTarget.parentElement?.querySelectorAll("img") ?? [])];
        openMediaModal({
            items: images.slice(0, 4).map((a, i) => ({
                type: "IMAGE" as const,
                url: a.url,
                original: a.url,
                alt: a.name,
                width: shown[i]?.naturalWidth || undefined,
                height: shown[i]?.naturalHeight || undefined,
            })),
            startingIndex: start,
        });
    };
    const body = query
        ? highlight(m.content, query)
        : Parser.parse(m.content, true, { channelId: m.channelId, messageId: m.id, allowLinks: true, allowEmojiLinks: true, viewingChannelId: SelectedChannelStore.getChannelId() });
    return (
        <div className="vc-captions-chatbox-saved">
            {m.content && <Said>{body}</Said>}
            {images.length > 0 && (
                // Like Discord: one image at its own shape (up to 350 px tall), several in a grid.
                <div className={`vc-captions-quote-images${images.length > 1 ? " vc-captions-quote-grid" : ""}`}>
                    {images.slice(0, 4).map((a, i) => <img key={a.url} src={a.url} alt={a.name} loading="lazy" onClick={e => openImages(e, i)} onError={() => setBroken(b => [...b, a.url])} />)}
                </div>
            )}
            {(files.length > 0 || images.length > 4) && (
                <div className="vc-captions-quote-files">
                    {files.map((a, i) => <span key={i} className="vc-captions-quote-file">{a.name}</span>)}
                    {images.length > 4 && <span className="vc-captions-quote-file">+{images.length - 4} more</span>}
                </div>
            )}
        </div>
    );
}

/** Lines as chat messages: one header per person per 5 minutes, like Discord. query: the
 * lines are filtered by it (each gets a header); mark: highlighted without filtering.
 * focusKey: the line to show and scroll to. */
function Messages({ lines, query = "", mark = "", focus = null, focusKey = null, dividerKey = null, clips, onRecapFrom }: { lines: Line[]; query?: string; mark?: string; focus?: number | null; focusKey?: Line["key"] | null; dividerKey?: string | number | null; clips?: Clip[]; onRecapFrom?(lines: Line[]): void; }) {
    const focusRef = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => { focusRef.current?.scrollIntoView({ block: "center" }); }, [focus, focusKey, lines.length > 0]);
    const marked = query || mark;
    // Recorded voice: the clip each caption came from, for its play buttons.
    const playing = usePlayback();
    const clipIndex = useMemo(() => clips?.length ? indexClips(clips) : null, [clips]);
    // Each caption's clip and its part of it (a clip can hold several lines: someone talking
    // without a pause), and each clip's lines in order.
    const { partOf, linesOf } = useMemo(() => {
        const partOf = new Map<Line["key"], { clip: Clip; part: Part; }>();
        const linesOf = new Map<string, { clip: Clip; lines: Line[]; }>();
        if (!clipIndex) return { partOf, linesOf };
        for (const l of lines) {
            if (!l.userId || l.message || l.presence || l.event) continue;
            const c = clipIn(clipIndex, l.userId, l.t);
            if (!c) continue;
            const k = `${c.session}/${c.file}`;
            let g = linesOf.get(k);
            if (!g) linesOf.set(k, g = { clip: c, lines: [] });
            g.lines.push(l);
        }
        for (const { clip, lines: ls } of linesOf.values())
            for (const [key, part] of partsFor(clip, ls)) partOf.set(key, { clip, part });
        return { partOf, linesOf };
    }, [lines, clipIndex]);
    const failed = (e: unknown) => showToast({ text: `Couldn't play that: ${e instanceof Error ? e.message : e}`, variant: "critical" });
    const playLine = (l: Line) => {
        const p = partOf.get(l.key);
        if (p) void play([{ clip: p.clip, part: p.part, marks: [{ key: l.key, part: p.part }] }]).catch(failed);
    };
    // On from this line: the rest of its clip, then every later clip, the line being heard lit.
    const playFrom = (i: number) => {
        const items: PlayItem[] = [];
        const seen = new Set<string>();
        for (const l of lines.slice(i)) {
            const p = partOf.get(l.key);
            if (!p) continue;
            const k = `${p.clip.session}/${p.clip.file}`;
            if (seen.has(k)) continue;
            seen.add(k);
            const group = linesOf.get(k)!.lines;
            const rest = items.length ? group : group.slice(group.indexOf(l));
            items.push({
                clip: p.clip,
                part: items.length ? undefined : { ...p.part, b: Infinity },
                marks: rest.map(r => ({ key: r.key, part: partOf.get(r.key)!.part })),
            });
        }
        items.sort((a, b) => a.clip.start - b.clip.start);
        void play(items).catch(failed);
    };
    // Right-click on a line: Discord's own menu.
    const lineMenu = (e: React.MouseEvent, l: Line, i: number) => {
        const clip = partOf.get(l.key)?.clip;
        ContextMenuApi.openContextMenu(e, () => (
            <Menu.Menu navId="vc-captions-line" onClose={() => FluxDispatcher.dispatch({ type: "CONTEXT_MENU_CLOSE" })} aria-label="Caption line">
                <Menu.MenuItem id="vc-captions-copy-line" label="Copy Text" action={() => void copyToClipboard(asText([l])).then(() => showToast({ text: "Copied", variant: "success" }))} />
                {clip && <Menu.MenuItem id="vc-captions-play-line" label="Play" action={() => playLine(l)} />}
                {clip && <Menu.MenuItem id="vc-captions-play-from" label="Play From Here" action={() => playFrom(i)} />}
                {onRecapFrom && <Menu.MenuItem id="vc-captions-recap-from" label="Recap From Here" action={() => onRecapFrom(lines.slice(i))} />}
                {l.message && <Menu.MenuItem id="vc-captions-jump" label="Go To Message" action={() => jumpTo(l.message!)} />}
                {l.userId && /^\d{15,22}$/.test(l.userId) && <Menu.MenuSeparator />}
                {l.userId && /^\d{15,22}$/.test(l.userId) && <Menu.MenuItem id="vc-captions-profile" label="Profile" action={() => openProfile(l.userId)} />}
            </Menu.Menu>
        ));
    };
    let prevDay = "";
    return (
        <>
            {lines.map((l, i) => {
                const prev = lines[i - 1];
                const day = new Date(l.t).toDateString();
                const newDay = day !== prevDay;
                prevDay = day;
                const divider = dividerKey != null && l.key === dividerKey;
                if (l.event) {
                    return (
                        <div key={l.key}>
                            {newDay && <DayDivider>{dayLabel(l.t)}</DayDivider>}
                            <WavyDivider event={l.event} t={l.t} />
                        </div>
                    );
                }
                const focused = focusKey != null ? l.key === focusKey : focus != null && l.t === focus;
                if (l.presence) {
                    return (
                        <div key={l.key} ref={focused ? focusRef : undefined} data-line-id={l.key} className={divider ? "vc-captions-first-new" : undefined}>
                            {newDay && <DayDivider>{dayLabel(l.t)}</DayDivider>}
                            {divider && <NewDivider />}
                            <PresenceLine l={l} mark={marked} focused={focused} />
                        </div>
                    );
                }
                const head = !!query || newDay || divider || !prev || !!prev.event || !!prev.presence || prev.userId !== l.userId || l.t - prev.t > 5 * 60_000;
                // A chat message: Discord's own message, in a box (see ChatLine).
                if (l.message) {
                    return (
                        <ChatLine key={l.key} l={l} m={l.message} head={head} focused={focused} divider={divider} newDay={newDay} mark={marked}
                            focusRef={focused ? focusRef : undefined} menu={e => lineMenu(e, l, i)} />
                    );
                }
                const clip = partOf.get(l.key)?.clip ?? null;
                const heard = !!clip && !!playing && (playing.key != null ? playing.key === l.key : playing.clip.file === clip.file);
                return (
                    <div key={l.key} ref={focused ? focusRef : undefined} data-line-id={l.key} className={divider ? "vc-captions-first-new" : undefined}>
                        {newDay && <DayDivider>{dayLabel(l.t)}</DayDivider>}
                        {divider && <NewDivider />}
                        <Row l={l} head={head} focused={focused} heard={heard} mark={marked} menu={e => lineMenu(e, l, i)} tools={clip && (
                            <div className="vc-captions-msg-tools">
                                {heard
                                    ? <button type="button" className="vc-captions-icon-btn" title="Stop" aria-label="Stop playing" onClick={stopPlayback}><Icon name="stop" /></button>
                                    : <button type="button" className="vc-captions-icon-btn" title="Play" aria-label="Play this" onClick={() => playLine(l)}><Icon name="play" /></button>}
                                <button type="button" className="vc-captions-icon-btn" title="Play from here" aria-label="Play from here" onClick={() => playFrom(i)}><Icon name="playFrom" /></button>
                            </div>
                        )}>
                            <Said>{highlight(l.text, marked)}</Said>
                        </Row>
                    </div>
                );
            })}
        </>
    );
}

function asText(lines: Line[]) {
    return lines.map(l => l.presence ? `[${timeFmt.format(l.t)}] ${l.self ? "You" : l.name} ${presenceText(l.presence, l.self)}` : `[${timeFmt.format(l.t)}] ${l.name}${l.message ? ` (in ${l.message.channelName})` : ""}: ${l.message ? describeMessage(l.message, l.text) : l.text}`).join("\n");
}

function copy(lines: Line[]) {
    void copyToClipboard(asText(lines)).then(() => showToast({ text: "Transcript copied", variant: "success" }));
}

/** Scroller that stays at the bottom while new lines arrive, unless you scrolled up. */
function useStickyScroll(dep: unknown) {
    const ref = useRef<HTMLDivElement>(null);
    const stick = useRef(true);
    useLayoutEffect(() => {
        const el = ref.current;
        if (el && stick.current) el.scrollTop = el.scrollHeight;
    }, [dep]);
    const onScroll = (e: { currentTarget: HTMLDivElement; }) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    };
    /** Something below the lines grew (words being recognised): stay at the bottom. */
    const keep = () => {
        const el = ref.current;
        if (el && stick.current) el.scrollTop = el.scrollHeight;
    };
    return { ref, onScroll, keep };
}

/** Tells the read state which Live rows are on screen. */
function useRowVisibility(scroller: { current: HTMLDivElement | null; }) {
    const io = useRef<IntersectionObserver | null>(null);
    const seen = useRef(new WeakSet<Element>());
    useEffect(() => {
        const root = scroller.current;
        if (!root) return;
        io.current = new IntersectionObserver(entries => {
            for (const e of entries) {
                const id = Number((e.target as HTMLElement).dataset.lineId);
                if (Number.isFinite(id)) setRowVisible(id, e.isIntersecting);
            }
        }, { root, threshold: 0.6 });
        return () => {
            io.current?.disconnect();
            io.current = null;
            seen.current = new WeakSet();
        };
    }, []);
    // After each render, watch rows that are new.
    useLayoutEffect(() => {
        const root = scroller.current;
        if (!root || !io.current) return;
        for (const el of root.querySelectorAll("[data-line-id]")) {
            if (seen.current.has(el)) continue;
            seen.current.add(el);
            io.current.observe(el);
        }
    });
}

/** How many of a long call's lines the Live tab draws at first, and adds each time you go further up. */
const LIVE_WINDOW = 300;

/** Words still being recognised, under the lines: the only part that redraws for each of them. */
function LiveSpeaking({ empty, onGrow }: { empty: boolean; onGrow(): void; }) {
    const store = useCaptions();
    const live = [...store.speakers.values()].filter(s => s.interim);
    useLayoutEffect(onGrow);
    if (empty && !live.length) return <div className="vc-captions-panel-empty">Captions from this call will show up here.</div>;
    return (
        <>
            {live.map(s => (
                <div key={`live-${s.userId}`} className="vc-captions-msg vc-captions-msg-head vc-captions-msg-live">
                    <Avatar name={s.name} avatar={s.avatar} />
                    <div className="vc-captions-msg-body">
                        <div className="vc-captions-msg-meta">
                            <span className="vc-captions-msg-name" style={{ color: s.color ?? undefined }}>{s.name}</span>
                            <span className="vc-captions-typing">speaking…</span>
                        </div>
                        <div className="vc-captions-msg-text vc-captions-interim">{s.interim}</div>
                    </div>
                </div>
            ))}
        </>
    );
}

function LiveTab({ onOpenSettings, setCopy }: { onOpenSettings(): void; setCopy(lines: Line[] | null): void; }) {
    // Redraws for finished lines only; words still being recognised are LiveSpeaking's.
    const store = useTranscript();
    const read = useReadState();
    const [query, setQuery] = useState("");
    const q = query.trim().toLowerCase();
    const all = store.transcript;
    const shown: Line[] = useMemo(
        () => all.filter(l => !q || l.text.toLowerCase().includes(q) || l.name.toLowerCase().includes(q)).map(l => ({ ...l, key: l.id })),
        [store.transcriptVersion, q]
    );
    const liveClips = useLiveClips();
    // Keeps showing the newest lines; the divider and bar show what's new.
    const scroll = useStickyScroll(store.transcriptVersion);
    // A long call: only the newest lines are drawn, plus more as you go up (and always from a
    // little before the NEW divider). Searching looks through all of them.
    const [limit, setLimit] = useState(LIVE_WINDOW);
    const dividerAt = !q && read.divider != null ? shown.findIndex(l => l.key === read.divider) : -1;
    let from = Math.max(0, shown.length - limit);
    if (dividerAt >= 0 && dividerAt < from) from = Math.max(0, dividerAt - 20);
    const drawn = from ? shown.slice(from) : shown;
    const keepPlace = useRef<number | null>(null);
    const showEarlier = () => {
        const el = scroll.ref.current;
        if (!from || keepPlace.current != null) return;
        if (el) keepPlace.current = el.scrollHeight - el.scrollTop;
        setLimit(n => n + LIVE_WINDOW);
    };
    // The earlier lines go in above: keep what you were looking at where it was.
    useLayoutEffect(() => {
        const el = scroll.ref.current;
        if (el && keepPlace.current != null) el.scrollTop = el.scrollHeight - keepPlace.current;
        keepPlace.current = null;
    }, [limit]);
    useEffect(() => setLimit(LIVE_WINDOW), [q]);
    useRowVisibility(scroll.ref);
    useEffect(() => setCopy(shown.length ? shown.filter(l => !l.event) : null), [shown]);
    const jump = () => scroll.ref.current?.querySelector(".vc-captions-first-new")?.scrollIntoView({ block: "start", behavior: "smooth" });
    // Recap: what's new (from the NEW divider down), or lines you select.
    const recap = useRecap();
    const catchUp = () => {
        // From the NEW divider (or the first unread line) down, with everything in between:
        // events too, as Recap reads them for context.
        const firstUnread = read.unread[0]?.id;
        const from = shown.findIndex(l => l.key === (read.divider ?? firstUnread));
        const lines = from >= 0 ? shown.slice(from) : shown;
        recap.start(lines, `${read.unread.length >= 50 ? "50+" : read.unread.length} new message${read.unread.length === 1 ? "" : "s"}`);
    };
    const barShown = !q && read.unread.length > 0;

    return (
        <>
            <div className="vc-captions-panel-search">
                <Icon name="search" className="vc-captions-search-icon" />
                <TextInput type="search" clearable placeholder="Search" value={query} onChange={v => setQuery(v)} aria-label="Search this call" />
            </div>
            <div className="vc-captions-live">
            {barShown && <NewMessagesBar count={read.unread.length} since={read.unread[0].t} onJump={jump} onRecap={catchUp} />}
            {recap.state && (
                <div className={`vc-captions-recap-float${barShown ? " vc-captions-recap-below-bar" : ""}`}>
                    <RecapCard state={recap.state} onJump={k => jumpToLine(scroll.ref.current, k)} onRetry={recap.retry} onMore={recap.more} onClose={recap.close} onOpenSettings={onOpenSettings} />
                </div>
            )}
            <div className={`vc-captions-panel-scroller ${thinScroller()}`} ref={scroll.ref} onScroll={e => { scroll.onScroll(e); if (e.currentTarget.scrollTop < 80) showEarlier(); }}>
                {/* Inside the transcript, so the line box scrolls with its lines. */}
                <SelectionRecap scroller={scroll.ref} lines={drawn} format={l => asText(l as Line[])} onRecap={lines => recap.start(lines, `${lines.length} selected line${lines.length === 1 ? "" : "s"}`)} />
                <div className="vc-captions-panel-pad"><SetupCard onOpenSettings={onOpenSettings} /></div>
                {from > 0 && (
                    <div className="vc-captions-earlier">
                        <button type="button" className="vc-captions-btn small" onClick={showEarlier}>Show earlier lines ({from.toLocaleString()} more)</button>
                    </div>
                )}
                {!!all.length && q && !shown.length && <div className="vc-captions-panel-empty">Nothing matches “{query.trim()}”.</div>}
                <Messages lines={drawn} query={q} dividerKey={q ? null : read.divider} clips={liveClips} onRecapFrom={ls => recap.start(ls, "from the line you picked")} />
                {!q && <LiveSpeaking empty={!all.length} onGrow={scroll.keep} />}
            </div>
            </div>
        </>
    );
}

/** One past call, opened from History. */
function SessionView({ meta, focus, query = "", onBack, setCopy, onOpenSettings }: { meta: SessionMeta; focus: number | null; query?: string; onBack(): void; setCopy(lines: Line[] | null): void; onOpenSettings(): void; }) {
    const [lines, setLines] = useState<Line[] | null>(null);
    const [clips, setClips] = useState<Clip[]>([]);
    const scroller = useRef<HTMLDivElement>(null);
    const deleteAudio = () => confirmDelete("Delete this call's recordings?", "Its captions stay. The recorded voice can't be played back after this.", deleteAudioNow);
    const deleteAudioNow = () => {
        stopPlayback();
        void ask("delete-audio", { id: meta.id }).then(() => { setClips([]); showToast({ text: "Deleted this call's recordings", variant: "success" }); }, e => showToast({ text: e.message, variant: "critical" }));
    };
    // Recap: the whole call, or lines you select.
    // The whole-call recap is kept with the call (recap.json in its folder): it opens minimised
    // as a banner next time. A recap of selected lines is shown over it and isn't kept.
    const recap = useRecap();
    const picked = useRecap();
    const [minimized, setMinimized] = useState(false);
    const savedJson = useRef("");
    useEffect(() => {
        const s = recap.state;
        if (!s || s.status !== "done" || !s.parts.length) return;
        const keep = { style: s.style, title: s.title, covered: s.covered, total: s.total, parts: s.parts };
        const json = JSON.stringify(keep);
        if (json === savedJson.current) return;
        savedJson.current = json;
        void ask("save-recap", { id: meta.id, recap: keep }).catch(e => showToast({ text: `Couldn't save the recap: ${e instanceof Error ? e.message : e}`, variant: "critical" }));
    }, [recap.state]);
    const deleteRecap = () => confirmDelete("Delete this recap?", "You can write a new one any time with Recap.", deleteRecapNow);
    const deleteRecapNow = () => {
        recap.close();
        savedJson.current = "";
        void ask("delete-recap", { id: meta.id }).catch(() => { });
    };
    const wholeCall = () => {
        setMinimized(false);
        if (!recap.state && lines) recap.start(lines, "the whole call, in detail", "detailed");
    };
    // Find in this call: every match highlighted, one at a time shown and scrolled to.
    const [find, setFind] = useState(query);
    const [current, setCurrent] = useState(0);
    const f = find.trim().toLowerCase();
    const matches = useMemo(
        () => !f || !lines ? [] : lines.filter(l => !l.event && (l.text.toLowerCase().includes(f) || l.name.toLowerCase().includes(f))),
        [lines, f]
    );
    // A new search starts at the line you came from (a search hit), else at the first match.
    useEffect(() => {
        const from = focus != null ? matches.findIndex(l => l.t === focus) : -1;
        setCurrent(from >= 0 ? from : 0);
    }, [matches]);
    const step = (by: number) => matches.length && setCurrent(c => (c + by + matches.length) % matches.length);
    const onFindKey = (e: { key: string; shiftKey: boolean; preventDefault(): void; }) => {
        if (e.key === "Enter") { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
        else if (e.key === "Escape" && find) { e.preventDefault(); setFind(""); }
    };
    const focusKey = matches.length ? matches[Math.min(current, matches.length - 1)].key : null;
    const [divider, setDivider] = useState<string | number | null>(null);
    const [error, setError] = useState("");
    useEffect(() => {
        let gone = false;
        ask<{ meta: SessionMeta; lines: SessionLine[]; recap?: (Pick<RecapState, "title" | "style" | "parts" | "covered" | "total">) | null; clips?: Omit<Clip, "session">[]; }>("load-session", { id: meta.id }).then(
            r => {
                if (gone) return;
                const avatars = r.meta.avatars ?? {};
                const out: Line[] = r.lines.map((l, i) => ({
                    ...l,
                    key: i,
                    // Chat messages keep their author's name from where they were sent.
                    name: l.message ? l.name ?? "" : nameIn(l.userId, l.name ?? "", r.meta.channel),
                    text: l.text ?? "",
                    userId: l.userId ?? "",
                    avatar: l.userId ? avatars[l.userId] ?? null : null,
                    message: l.message ? { ...l.message, content: l.text ?? "" } : undefined,
                }));
                setLines(out);
                setClips((r.clips ?? []).map(c => ({ ...c, session: meta.id })));
                // A recap saved with the call: shown as a banner until you open it.
                if (r.recap?.parts?.length) {
                    savedJson.current = JSON.stringify({ style: r.recap.style, title: r.recap.title, covered: r.recap.covered, total: r.recap.total, parts: r.recap.parts });
                    recap.restore(r.recap, out);
                    setMinimized(true);
                }
                // Where you'd read up to: Discord's NEW divider before the first line after it.
                const readUpTo = (r.meta as { readUpTo?: number; }).readUpTo;
                setDivider(readUpTo ? out.find(l => !l.event && !l.presence && l.t > readUpTo)?.key ?? null : null);
                const content = out.filter(l => !l.event);
                setCopy(content.length ? content : null);
            },
            e => !gone && setError(e.message)
        );
        return () => { gone = true; setCopy(null); };
    }, [meta.id]);
    const end = meta.end ?? (meta as { lastLine?: number; }).lastLine ?? meta.start;
    return (
        <>
            <div className="vc-captions-session-head">
                <HeaderIcon tooltip="All calls" label="Back to all calls" onClick={onBack} icon={() => <Icon name="back" size={20} />} />
                <div className="vc-captions-row-text">
                    <span>{meta.title}</span>
                    <small>{dayFmt.format(meta.start)}, {timeFmt.format(meta.start)} · {duration(end - meta.start)} · {meta.lines} lines</small>
                </div>
                <HeaderIcon tooltip="Recap: every topic in this call" label="Recap this call" className="vc-captions-header-recap" onClick={() => { if (lines?.length) wholeCall(); }} icon={() => <Icon name="sparkles" size={20} />} />
                <HeaderIcon tooltip="Open this call's folder" label="Open this call's folder" onClick={() => void openFolder("session", meta.id).catch(e => showToast({ text: e.message, variant: "critical" }))} icon={() => <Icon name="folder" size={20} />} />
                {clips.length > 0 && <HeaderIcon tooltip="Delete this call's recordings (its captions stay)" label="Delete this call's recordings" className="vc-captions-header-danger" onClick={deleteAudio} icon={() => <Icon name="trash" size={20} />} />}
            </div>
            <div className="vc-captions-panel-search vc-captions-find">
                <Icon name="search" className="vc-captions-search-icon" />
                <TextInput type="search" clearable placeholder="Search" value={find} onChange={v => setFind(v)} onKeyDown={onFindKey} aria-label="Find in this call" />
                {f && <span className="vc-captions-find-count" aria-live="polite">{matches.length ? `${Math.min(current, matches.length - 1) + 1} of ${matches.length}` : "No matches"}</span>}
                <button type="button" className="vc-captions-icon-btn" title="Previous match (Shift+Enter)" aria-label="Previous match" disabled={!matches.length} onClick={() => step(-1)}>
                    <Icon name="chevronUp" />
                </button>
                <button type="button" className="vc-captions-icon-btn" title="Next match (Enter)" aria-label="Next match" disabled={!matches.length} onClick={() => step(1)}>
                    <Icon name="chevronDown" />
                </button>
            </div>
            <div className="vc-captions-live">
                {picked.state
                    ? (
                        <div className="vc-captions-recap-float">
                            <RecapCard state={picked.state} onJump={k => jumpToLine(scroller.current, k)} onRetry={picked.retry} onMore={picked.more} onClose={picked.close} onOpenSettings={onOpenSettings} />
                        </div>
                    )
                    : recap.state && (
                        // Minimised, it takes its own room above the transcript instead of covering it.
                        <div className={minimized ? "vc-captions-recap-bannerwrap" : "vc-captions-recap-float"}>
                            {minimized
                                ? <RecapBanner state={recap.state} onExpand={() => setMinimized(false)} onDelete={deleteRecap} />
                                : <RecapCard state={recap.state} onJump={k => jumpToLine(scroller.current, k)} onRetry={recap.retry} onMore={recap.more}
                                    onMinimize={() => setMinimized(true)} onDelete={deleteRecap} onOpenSettings={onOpenSettings} />}
                        </div>
                    )}
                <div className={`vc-captions-panel-scroller ${thinScroller()}`} ref={scroller}>
                    {lines && <SelectionRecap scroller={scroller} lines={lines} format={l => asText(l as Line[])} onRecap={sel => picked.start(sel, `${sel.length} selected line${sel.length === 1 ? "" : "s"}`)} />}
                    {error && <div className="vc-captions-panel-empty">{error}</div>}
                    {!lines && !error && <div className="vc-captions-panel-empty"><Spinner label="Loading the call" /></div>}
                    {lines && !lines.length && <div className="vc-captions-panel-empty">Nothing was said in this call.</div>}
                    {lines && <Messages lines={lines} mark={f} focus={f ? null : focus} focusKey={f ? focusKey : null} dividerKey={divider} clips={clips} onRecapFrom={ls => picked.start(ls, "from the line you picked")} />}
                </div>
            </div>
        </>
    );
}

function HistoryTab({ onOpenSettings, setCopy }: { onOpenSettings(): void; setCopy(lines: Line[] | null): void; }) {
    const app = useApp();
    const [query, setQuery] = useState("");
    const [hits, setHits] = useState<SearchHit[] | null>(null);
    const [opened, setOpened] = useState<{ meta: SessionMeta; focus: number | null; query?: string; } | null>(null);
    const q = query.trim();

    useEffect(() => { void ask("list-sessions").catch(() => { }); setCopy(null); }, []);
    useEffect(() => {
        if (!q) { setHits(null); return; }
        setHits(null);
        const t = setTimeout(() => {
            ask<SearchHit[] | null>("search", { query: q }).then(h => { if (h) setHits(h); }, () => setHits([]));
        }, 250);
        return () => clearTimeout(t);
    }, [q]);

    if (!app.authed) {
        return <div className={`vc-captions-panel-scroller ${thinScroller()}`}><div className="vc-captions-panel-pad"><SetupCard onOpenSettings={onOpenSettings} /></div></div>;
    }
    if (opened) return <SessionView meta={opened.meta} focus={opened.focus} query={opened.query} onBack={() => setOpened(null)} setCopy={setCopy} onOpenSettings={onOpenSettings} />;

    const sessions = app.sessions;
    const byId = new Map(sessions.map(s => [s.id, s]));
    let lastDay = "";
    return (
        <>
            <div className="vc-captions-panel-search">
                <Icon name="search" className="vc-captions-search-icon" />
                <TextInput type="search" clearable placeholder="Search" value={query} onChange={v => setQuery(v)} aria-label="Search all calls" />
            </div>
            <div className={`vc-captions-panel-scroller ${thinScroller()}`}>
                {q
                    ? <>
                        {hits === null && <div className="vc-captions-panel-empty">Searching…</div>}
                        {hits?.length === 0 && <div className="vc-captions-panel-empty">Nothing matches “{q}”.</div>}
                        {hits?.map((h, i) => (
                            <button key={i} type="button" className="vc-captions-hit" onClick={() => {
                                const meta = byId.get(h.session) ?? { id: h.session, title: h.title, start: h.start, end: null, lines: 0 };
                                setOpened({ meta, focus: h.t, query: q });
                            }}>
                                <small>{h.title} · {dayLabel(h.t)}, {timeFmt.format(h.t)}</small>
                                <span><b>{highlight(h.message ? h.name ?? "" : nameIn(h.userId, h.name ?? "", byId.get(h.session)?.channel), q)}</b> {highlight(h.text ?? "", q)}</span>
                            </button>
                        ))}
                    </>
                    : <>
                        {!sessions.length && (
                            <div className="vc-captions-panel-empty">
                                {app.settings?.saveSessions === false ? "Saving sessions is off, so calls aren't kept. Turn it on in VoiceCaptions' settings." : "Calls you caption are saved here."}
                            </div>
                        )}
                        {sessions.map(s => {
                            const day = dayLabel(s.start);
                            const showDay = day !== lastDay;
                            lastDay = day;
                            const live = app.session?.id === s.id && app.session.recording === true;
                            const end = s.end ?? (s as { lastLine?: number; }).lastLine ?? s.start;
                            const names = Object.entries(s.participants ?? {}).map(([id, n]) => nameIn(id, n, s.channel));
                            return (
                                <div key={s.id}>
                                    {showDay && <div className="vc-captions-history-day">{day}</div>}
                                    <button type="button" className="vc-captions-session" onClick={() => setOpened({ meta: s, focus: null })}>
                                        <span className="vc-captions-row-text">
                                            <span>{s.title}{live && <em className="vc-captions-live-badge">Live</em>}</span>
                                            <small>{timeFmt.format(s.start)} · {duration(end - s.start)} · {s.lines} lines{names.length ? ` · ${names.slice(0, 3).join(", ")}${names.length > 3 ? "…" : ""}` : ""}</small>
                                        </span>
                                    </button>
                                </div>
                            );
                        })}
                    </>}
            </div>
        </>
    );
}

function TranscriptPanel({ onOpenSettings }: { onOpenSettings(): void; }) {
    const { tab: current } = usePanel();
    useDocked();
    useMembersHidden();
    useEffect(() => { setPanelLive(current === "live"); }, [current]);
    useEffect(() => () => setPanelLive(false, true), []);
    const [copyLines, setCopy] = useState<Line[] | null>(null);

    useEffect(() => {
        const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) setPanelOpen(false); };
        document.addEventListener("keydown", onKey);
        return () => document.removeEventListener("keydown", onKey);
    }, []);

    return (
        <aside className="vc-captions-panel" aria-label="Captions">
            <DiscordTooltips />
            <header className="vc-captions-panel-head">
                {/* Discord's own title-bar icon buttons (with its tooltips), like the Captions button. */}
                <div className="vc-captions-tabs" role="tablist">
                    {(["live", "history"] as const).map(t => (
                        <HeaderIcon key={t} role="tab" selected={current === t} onClick={() => setTab(t)}
                            tooltip={t === "live" ? "Live: this call" : "History: saved calls"} label={t === "live" ? "Live" : "History"}
                            icon={() => <Icon name={t === "live" ? "captions" : "clock"} size={20} />} />
                    ))}
                </div>
                <div className="vc-captions-panel-actions">
                    <HeaderIcon tooltip="Copy transcript" label="Copy transcript" onClick={() => copyLines ? copy(copyLines) : showToast({ text: "Nothing to copy yet" })} icon={() => <Icon name="copy" size={20} />} />
                    <HeaderIcon tooltip="Settings" label="VoiceCaptions settings" onClick={onOpenSettings} icon={GearIcon} />
                    <HeaderIcon tooltip="Close" label="Close" onClick={() => setPanelOpen(false)} icon={CloseIcon} />
                </div>
            </header>
            {current === "live"
                ? <LiveTab onOpenSettings={onOpenSettings} setCopy={setCopy} />
                : <HistoryTab onOpenSettings={onOpenSettings} setCopy={setCopy} />}
        </aside>
    );
}

/** The title bar button's icon, with a red dot for unread. */
function CaptionsIcon({ unread }: { unread: boolean; }) {
    return (
        <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
            <mask id="vc-captions-dot-mask">
                <rect width="24" height="24" fill="white" />
                {unread && <circle cx="19" cy="5" r="6" fill="black" />}
            </mask>
            <path mask="url(#vc-captions-dot-mask)" fill="currentColor" d="M4 4h16a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H4a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3Zm0 2a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1V7a1 1 0 0 0-1-1H4Zm2 4.5A2.5 2.5 0 0 1 8.5 8h1a1 1 0 0 1 0 2h-1a.5.5 0 0 0-.5.5v3a.5.5 0 0 0 .5.5h1a1 1 0 1 1 0 2h-1A2.5 2.5 0 0 1 6 13.5v-3Zm7 0A2.5 2.5 0 0 1 15.5 8h1a1 1 0 1 1 0 2h-1a.5.5 0 0 0-.5.5v3a.5.5 0 0 0 .5.5h1a1 1 0 1 1 0 2h-1a2.5 2.5 0 0 1-2.5-2.5v-3Z" />
            {unread && <circle cx="19" cy="5" r="4" className="vc-captions-icon-dot" />}
        </svg>
    );
}

/** What the panel shows if it breaks: what went wrong, a way to copy the details, and close. */
function PanelError({ message, stack }: { message: string; stack: string; }) {
    return (
        <aside className="vc-captions-panel" aria-label="Captions">
            <header className="vc-captions-panel-head">
                <span className="vc-captions-panel-title">Captions</span>
                <div className="vc-captions-panel-actions">
                    <button type="button" className="vc-captions-panel-icon" onClick={() => setPanelOpen(false)} aria-label="Close" title="Close"><CloseIcon /></button>
                </div>
            </header>
            <div className="vc-captions-panel-pad">
                <div className="vc-captions-card">
                    <b>The captions panel hit a problem.</b>
                    <p>Close it and open it again. If it keeps happening, copy the details and send them along with what you were doing.</p>
                    <p className="vc-captions-panel-error">{message}</p>
                    <div className="vc-captions-actions">
                        <button type="button" className="vc-captions-btn small" onClick={() => void copyToClipboard(`VoiceCaptions ${PLUGIN_VERSION}\n${message}\n${stack}`).then(() => showToast({ text: "Details copied", variant: "success" }))}>Copy details</button>
                    </div>
                </div>
            </div>
        </aside>
    );
}

/** Discord's title-bar icon button (its look, hover, selected state and tooltip). */
function HeaderIcon({ tooltip, label, icon, onClick, selected, role, className }: { tooltip: string; label: string; icon: React.ComponentType; onClick(): void; selected?: boolean; role?: string; className?: string; }) {
    return <HeaderBarIcon className={`vc-captions-hicon${className ? ` ${className}` : ""}`} tooltip={tooltip} aria-label={label} icon={icon} onClick={onClick} selected={selected} role={role} aria-selected={role === "tab" ? !!selected : undefined} />;
}

/** The title bar button ("Captions"): opens and closes the panel. */
function TranscriptButtonInner({ onOpenSettings, visible }: { onOpenSettings(): void; visible: boolean; }) {
    const { open: isOpen } = usePanel();
    const read = useReadState();
    if (!visible && !isOpen) return null;
    const unread = read.unread.length > 0 && !read.attending;
    return (
        <>
            <HeaderBarIcon
                className="vc-captions-header-btn"
                onClick={() => setPanelOpen(!isOpen)}
                tooltip={isOpen ? "Hide captions" : unread ? `Captions: ${read.unread.length} new` : "Captions"}
                aria-label="Captions"
                icon={() => <CaptionsIcon unread={unread} />}
                selected={isOpen}
            />
            {isOpen && ReactDOM.createPortal(
                // If the panel breaks, it says so (with details to copy) instead of vanishing.
                <ErrorBoundary message="VoiceCaptions' panel hit a problem" fallback={PanelError}><TranscriptPanel onOpenSettings={onOpenSettings} /></ErrorBoundary>,
                document.body
            )}
        </>
    );
}

export const TranscriptButton = ErrorBoundary.wrap(TranscriptButtonInner, { noop: true });
