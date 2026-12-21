/*
 * VoiceCaptions: Recap. A few short points about a stretch of the call, written by a model on
 * Groq (through the app, which keeps the key). Started by hand only: Recap on the "new
 * messages" bar, Recap in a saved call, or the Recap button that appears over selected lines.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { copyToClipboard } from "@utils/clipboard";
import { showToast, useEffect, useRef, useState } from "@webpack/common";

import { ask } from "./appstate";

/** What Recap needs of a transcript line. */
export interface RecapLine {
    key: string | number;
    t: number;
    name: string;
    text: string;
    event?: string;
    presence?: string;
    self?: boolean;
    message?: { channelName: string; };
}

export interface RecapState {
    /** What it covers, e.g. "12 new messages" or "3 selected lines". */
    title: string;
    status: "loading" | "done" | "error";
    bullets: { text: string; keys: (string | number)[]; }[];
    error: string;
}

const spoken = (l: RecapLine) => !l.event && !l.presence && !!l.text.trim();

/** A recap of lines, kept in component state; start() can be called again to redo it. */
export function useRecap() {
    const [state, setState] = useState<RecapState | null>(null);
    const run = useRef(0);
    const last = useRef<[RecapLine[], string] | null>(null);
    const start = (lines: RecapLine[], title: string) => {
        const id = ++run.current;
        last.current = [lines, title];
        const sent = lines.filter(spoken);
        if (!sent.length) {
            setState({ title, status: "error", bullets: [], error: "There's nothing said to recap here." });
            return;
        }
        setState({ title, status: "loading", bullets: [], error: "" });
        ask<{ bullets: { text: string; lines: number[]; }[]; }>("recap", {
            lines: sent.map(l => ({ t: l.t, name: l.self ? "You" : l.name, text: l.text, channel: l.message?.channelName })),
        }).then(
            r => {
                if (id !== run.current) return;
                setState({ title, status: "done", error: "", bullets: r.bullets.map(b => ({ text: b.text, keys: b.lines.map(i => sent[i]?.key).filter(k => k != null) })) });
            },
            e => id === run.current && setState({ title, status: "error", bullets: [], error: e instanceof Error ? e.message : String(e) })
        );
    };
    const close = () => { run.current++; setState(null); };
    const retry = () => { if (last.current) start(...last.current); };
    return { state, start, close, retry };
}

function SparkIcon() {
    return (
        <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
            <path fill="currentColor" d="M10 2.5a1 1 0 0 1 .95.68l1.3 3.9a5 5 0 0 0 3.17 3.17l3.9 1.3a1 1 0 0 1 0 1.9l-3.9 1.3a5 5 0 0 0-3.17 3.17l-1.3 3.9a1 1 0 0 1-1.9 0l-1.3-3.9a5 5 0 0 0-3.17-3.17l-3.9-1.3a1 1 0 0 1 0-1.9l3.9-1.3a5 5 0 0 0 3.17-3.17l1.3-3.9A1 1 0 0 1 10 2.5Zm9-1a.75.75 0 0 1 .7.5l.4 1.1a1.5 1.5 0 0 0 .9.9l1.1.4a.75.75 0 0 1 0 1.4l-1.1.4a1.5 1.5 0 0 0-.9.9l-.4 1.1a.75.75 0 0 1-1.4 0l-.4-1.1a1.5 1.5 0 0 0-.9-.9l-1.1-.4a.75.75 0 0 1 0-1.4l1.1-.4a1.5 1.5 0 0 0 .9-.9l.4-1.1a.75.75 0 0 1 .7-.5Z" />
        </svg>
    );
}

/** The recap: its points (click one to go to where it was said), with Copy, Again and ✕. */
export function RecapCard({ state, onJump, onRetry, onClose, onOpenSettings }: { state: RecapState; onJump(key: string | number): void; onRetry(): void; onClose(): void; onOpenSettings?(): void; }) {
    const needsKey = state.status === "error" && /Groq API key|refused the API key/.test(state.error);
    return (
        <div className="vc-captions-recap" role="region" aria-label="Recap" aria-busy={state.status === "loading"}>
            <div className="vc-captions-recap-head">
                <SparkIcon />
                <b>Recap</b>
                <span className="vc-captions-recap-title">{state.title}</span>
                <span className="vc-captions-recap-actions">
                    {state.status === "done" && (
                        <button type="button" className="vc-captions-icon-btn" title="Copy" aria-label="Copy the recap" onClick={() => void copyToClipboard(state.bullets.map(b => `• ${b.text}`).join("\n")).then(() => showToast({ text: "Recap copied", variant: "success" }))}>
                            <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M3 16a1 1 0 0 1-1-1V4a2 2 0 0 1 2-2h11a1 1 0 1 1 0 2H4v11a1 1 0 0 1-1 1Z" /><path fill="currentColor" d="M8 6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2H8Z" /></svg>
                        </button>
                    )}
                    {state.status !== "loading" && !needsKey && (
                        <button type="button" className="vc-captions-icon-btn" title="Recap again" aria-label="Recap again" onClick={onRetry}>
                            <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M4 12a8 8 0 0 1 14.3-4.9L16 7a1 1 0 0 0 0 2h5a1 1 0 0 0 1-1V3a1 1 0 1 0-2 0v2.3A10 10 0 1 0 22 12a1 1 0 1 0-2 0 8 8 0 1 1-16 0Z" /></svg>
                        </button>
                    )}
                    <button type="button" className="vc-captions-icon-btn" title="Close" aria-label="Close the recap" onClick={onClose}>
                        <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M17.3 18.7a1 1 0 0 0 1.4-1.4L13.42 12l5.3-5.3a1 1 0 0 0-1.42-1.4L12 10.58l-5.3-5.3a1 1 0 0 0-1.4 1.42L10.58 12l-5.3 5.3a1 1 0 1 0 1.42 1.4L12 13.42l5.3 5.3Z" /></svg>
                    </button>
                </span>
            </div>
            {state.status === "loading" && (
                <div className="vc-captions-recap-loading" aria-label="Writing the recap">
                    <span /><span /><span />
                </div>
            )}
            {state.status === "error" && (
                <div className="vc-captions-recap-error">
                    <span>{state.error}</span>
                    {needsKey && onOpenSettings && <button type="button" className="vc-captions-btn small primary" onClick={onOpenSettings}>Open settings</button>}
                </div>
            )}
            {state.status === "done" && (
                <ul className="vc-captions-recap-list">
                    {state.bullets.map((b, i) => (
                        <li key={i}>
                            {b.keys.length
                                ? <button type="button" className="vc-captions-recap-point" title="Go to where this was said" onClick={() => onJump(b.keys[0])}>{b.text}</button>
                                : <span className="vc-captions-recap-point">{b.text}</span>}
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}

/** Scrolls to a line and flashes it. */
export function jumpToLine(scroller: HTMLElement | null, key: string | number) {
    const row = scroller?.querySelector<HTMLElement>(`[data-line-id="${CSS.escape(String(key))}"]`);
    if (!row) return;
    row.scrollIntoView({ block: "center", behavior: "smooth" });
    row.classList.remove("vc-captions-flash");
    void row.offsetWidth;
    row.classList.add("vc-captions-flash");
}

/**
 * Select text across some lines in the scroller, and a small Recap button appears above the
 * selection. It recaps the whole lines the selection touches.
 */
export function SelectionRecap({ scroller, lines, onRecap }: { scroller: { current: HTMLElement | null; }; lines: RecapLine[]; onRecap(lines: RecapLine[]): void; }) {
    const [spot, setSpot] = useState<{ x: number; y: number; from: number; to: number; } | null>(null);
    const linesRef = useRef(lines);
    linesRef.current = lines;
    useEffect(() => {
        const rowIndex = (node: Node | null) => {
            const el = node instanceof Element ? node : node?.parentElement;
            const row = el?.closest<HTMLElement>("[data-line-id]");
            if (!row || !scroller.current?.contains(row)) return -1;
            return linesRef.current.findIndex(l => String(l.key) === row.dataset.lineId);
        };
        const check = () => {
            const sel = window.getSelection();
            if (!sel || sel.isCollapsed || !sel.rangeCount || !sel.toString().trim()) { setSpot(null); return; }
            const a = rowIndex(sel.anchorNode), b = rowIndex(sel.focusNode);
            if (a < 0 || b < 0) { setSpot(null); return; }
            const rect = sel.getRangeAt(0).getBoundingClientRect();
            setSpot({ x: rect.left + rect.width / 2, y: rect.top, from: Math.min(a, b), to: Math.max(a, b) });
        };
        const hide = () => setSpot(null);
        document.addEventListener("selectionchange", check);
        const el = scroller.current;
        el?.addEventListener("scroll", hide, { passive: true });
        return () => {
            document.removeEventListener("selectionchange", check);
            el?.removeEventListener("scroll", hide);
        };
    }, []);
    if (!spot) return null;
    const picked = lines.slice(spot.from, spot.to + 1);
    if (!picked.some(spoken)) return null;
    return (
        <button
            type="button"
            className="vc-captions-selrecap"
            style={{ left: spot.x, top: spot.y }}
            // Keep the selection when the button is pressed.
            onMouseDown={e => e.preventDefault()}
            onClick={() => {
                setSpot(null);
                window.getSelection()?.removeAllRanges();
                onRecap(picked);
            }}
        >
            <SparkIcon /><span>Recap</span>
        </button>
    );
}
