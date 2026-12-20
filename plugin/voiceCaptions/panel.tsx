/*
 * VoiceCaptions: the Transcript button in Discord's title bar and the panel it opens,
 * docked on the right: this call's captions as Discord-style messages, with search,
 * copy, and a link to the app for older calls.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import ErrorBoundary from "@components/ErrorBoundary";
import { copyToClipboard } from "@utils/clipboard";
import { findComponentByCodeLazy } from "@webpack";
import { ReactDOM, SelectedChannelStore, showToast, useEffect, useLayoutEffect, useMemo, useRef, useState, useStateFromStores } from "@webpack/common";

import type { ReactNode } from "react";

import { captions, TranscriptLine, useCaptions } from "./captions";

// The same title bar button Vencord's own toolbox uses.
const HeaderBarIcon = findComponentByCodeLazy(".HEADER_BAR_BADGE_BOTTOM,", 'position:"bottom"');

let open = false;
const openListeners = new Set<() => void>();
export function setPanelOpen(on: boolean) {
    open = on;
    openListeners.forEach(l => l());
}
function usePanelOpen() {
    const [, set] = useState(0);
    useEffect(() => {
        const l = () => set(n => n + 1);
        openListeners.add(l);
        return () => void openListeners.delete(l);
    }, []);
    return open;
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const fullFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });

function TranscriptIcon() {
    return (
        <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
            <path fill="currentColor" d="M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm0 2v14h14V5H5Zm2 3h10v2H7V8Zm0 4h10v2H7v-2Zm0 4h6v2H7v-2Z" />
        </svg>
    );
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

function Avatar({ line }: { line: Pick<TranscriptLine, "avatar" | "name">; }) {
    const [failed, setFailed] = useState(false);
    if (line.avatar && !failed) {
        return <img className="vc-captions-panel-avatar" src={line.avatar} alt="" draggable={false} onError={() => setFailed(true)} />;
    }
    const initials = line.name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => [...w][0]).join("").toUpperCase() || "?";
    return <div className="vc-captions-panel-avatar vc-captions-initials">{initials}</div>;
}

/** Consecutive lines from one person within 5 minutes share a header, as in chat. */
function grouped(lines: TranscriptLine[], searching: boolean) {
    return lines.map((l, i) => {
        const prev = lines[i - 1];
        const head = searching || !prev || prev.userId !== l.userId || l.t - prev.t > 5 * 60_000;
        return { l, head };
    });
}

function TranscriptPanel({ onOpenApp }: { onOpenApp(): void; }) {
    const store = useCaptions();
    const [query, setQuery] = useState("");
    const scroller = useRef<HTMLDivElement>(null);
    const stick = useRef(true);
    const q = query.trim();

    const lines = store.transcript;
    const shown = useMemo(
        () => q ? lines.filter(l => l.text.toLowerCase().includes(q.toLowerCase()) || l.name.toLowerCase().includes(q.toLowerCase())) : lines,
        [lines.length, lines[lines.length - 1], q]
    );
    const live = [...store.speakers.values()].filter(s => s.interim);

    // Stay at the bottom while new captions arrive, unless you scrolled up to read.
    useLayoutEffect(() => {
        const el = scroller.current;
        if (el && stick.current) el.scrollTop = el.scrollHeight;
    });

    useEffect(() => {
        const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setPanelOpen(false); };
        document.addEventListener("keydown", onKey);
        return () => document.removeEventListener("keydown", onKey);
    }, []);

    const copy = () => {
        const text = shown.map(l => `[${timeFmt.format(l.t)}] ${l.name}: ${l.text}`).join("\n");
        void copyToClipboard(text).then(() => showToast({ text: "Transcript copied", variant: "success" }));
    };

    return (
        <aside className="vc-captions-panel" aria-label="Call transcript">
            <header className="vc-captions-panel-head">
                <TranscriptIcon />
                <h2>Transcript</h2>
                <div className="vc-captions-panel-actions">
                    <button type="button" onClick={copy} disabled={!shown.length} title="Copy transcript">Copy</button>
                    <button type="button" onClick={onOpenApp} title="All calls, saved by the VoiceCaptions app">Open app</button>
                    <button type="button" className="vc-captions-panel-close" onClick={() => setPanelOpen(false)} aria-label="Close transcript" title="Close">
                        <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M17.3 5.3a1 1 0 1 1 1.4 1.4L13.42 12l5.3 5.3a1 1 0 0 1-1.42 1.4L12 13.42l-5.3 5.3a1 1 0 0 1-1.4-1.42L10.58 12l-5.3-5.3a1 1 0 0 1 1.42-1.4L12 10.58l5.3-5.3Z" /></svg>
                    </button>
                </div>
            </header>
            <div className="vc-captions-panel-search">
                <input type="search" placeholder="Search this call" value={query} onChange={e => setQuery(e.currentTarget.value)} aria-label="Search transcript" />
            </div>
            <div
                className="vc-captions-panel-scroller"
                ref={scroller}
                onScroll={e => {
                    const el = e.currentTarget;
                    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
                }}
            >
                {!lines.length && !live.length && (
                    <div className="vc-captions-panel-empty">Captions from this call will show up here.</div>
                )}
                {!!lines.length && q && !shown.length && <div className="vc-captions-panel-empty">Nothing matches “{q}”.</div>}
                {grouped(shown, !!q).map(({ l, head }) => (
                    <div key={l.id} className={head ? "vc-captions-msg vc-captions-msg-head" : "vc-captions-msg"}>
                        {head
                            ? <Avatar line={l} />
                            : <time className="vc-captions-msg-gutter" title={fullFmt.format(l.t)}>{timeFmt.format(l.t)}</time>}
                        <div className="vc-captions-msg-body">
                            {head && (
                                <div className="vc-captions-msg-meta">
                                    <span className="vc-captions-msg-name" style={{ color: l.color ?? undefined }}>{highlight(l.name, q)}</span>
                                    <time title={fullFmt.format(l.t)}>{timeFmt.format(l.t)}</time>
                                </div>
                            )}
                            <div className="vc-captions-msg-text">{highlight(l.text, q)}</div>
                        </div>
                    </div>
                ))}
                {!q && live.map(s => (
                    <div key={`live-${s.userId}`} className="vc-captions-msg vc-captions-msg-head vc-captions-msg-live">
                        <Avatar line={s} />
                        <div className="vc-captions-msg-body">
                            <div className="vc-captions-msg-meta">
                                <span className="vc-captions-msg-name" style={{ color: s.color ?? undefined }}>{s.name}</span>
                                <span className="vc-captions-typing">speaking…</span>
                            </div>
                            <div className="vc-captions-msg-text vc-captions-interim">{s.interim}</div>
                        </div>
                    </div>
                ))}
            </div>
        </aside>
    );
}

/** The title bar button. Shown only while you're in a call; opens and closes the panel. */
function TranscriptButtonInner({ onOpenApp }: { onOpenApp(): void; }) {
    const isOpen = usePanelOpen();
    const inCall = useStateFromStores([SelectedChannelStore], () => !!SelectedChannelStore.getVoiceChannelId());
    useEffect(() => {
        if (!inCall && !captions.transcript.length) setPanelOpen(false);
    }, [inCall]);
    if (!inCall && !isOpen) return null;
    return (
        <>
            <HeaderBarIcon
                className="vc-captions-header-btn"
                onClick={() => setPanelOpen(!isOpen)}
                tooltip={isOpen ? "Hide transcript" : "Transcript"}
                icon={TranscriptIcon}
                selected={isOpen}
            />
            {isOpen && ReactDOM.createPortal(
                <ErrorBoundary noop><TranscriptPanel onOpenApp={onOpenApp} /></ErrorBoundary>,
                document.body
            )}
        </>
    );
}

export const TranscriptButton = ErrorBoundary.wrap(TranscriptButtonInner, { noop: true });
