/*
 * VoiceCaptions: Recap. A few short points about a stretch of the call, written by a model on
 * Groq or Gemini (through the app, which keeps the key). Started by hand only: Recap on the "new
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

/** One request's points, and the stretch it covered. */
export interface RecapPart {
    bullets: { text: string; keys: (string | number)[]; }[];
    from: number;
    to: number;
}

export interface RecapState {
    /** What it covers, e.g. "12 new messages" or "3 selected lines". */
    title: string;
    style: RecapStyle;
    /** The latest request: writing, done, or failed (with error). */
    status: "loading" | "done" | "error";
    error: string;
    /** A long stretch is recapped from the start, a part at a time (Continue adds the next). */
    parts: RecapPart[];
    /** Lines said in the stretch, and how many of them the parts cover so far. */
    total: number;
    covered: number;
}

/** brief: a few short points, to catch up mid-call. detailed: every topic, to read afterwards. */
export type RecapStyle = "brief" | "detailed";

const spoken = (l: RecapLine) => !l.event && !l.presence && !!l.text.trim();
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

/** A recap of lines, kept in component state: start() (again to redo), more() for the next part. */
export function useRecap() {
    const [state, setState] = useState<RecapState | null>(null);
    const run = useRef(0);
    const last = useRef<{ lines: RecapLine[]; title: string; sent: RecapLine[]; style: RecapStyle; } | null>(null);

    // Recaps sent[from...], as far as one request goes, and adds it as a part.
    const request = (id: number, sent: RecapLine[], from: number, style: RecapStyle, before: string[] = []) => {
        const rest = sent.slice(from);
        ask<{ bullets: { text: string; lines: number[]; }[]; next: number | null; }>("recap", {
            style,
            // Continue: what's been recapped so far, so the next part has context.
            before,
            lines: rest.map(l => ({ t: l.t, name: l.self ? "You" : l.name, text: l.text, channel: l.message?.channelName })),
        }).then(
            r => {
                if (id !== run.current) return;
                const done = r.next == null ? rest.length : Math.max(1, r.next);
                setState(s => s && {
                    ...s,
                    status: "done",
                    error: "",
                    covered: from + done,
                    parts: [...s.parts, {
                        from: rest[0].t,
                        to: rest[done - 1].t,
                        bullets: r.bullets.map(b => ({ text: b.text, keys: b.lines.map(i => rest[i]?.key).filter(k => k != null) })),
                    }],
                });
            },
            e => id === run.current && setState(s => s && { ...s, status: "error", error: errorText(e) })
        );
    };

    const start = (lines: RecapLine[], title: string, style: RecapStyle = "brief") => {
        const id = ++run.current;
        const sent = lines.filter(spoken);
        last.current = { lines, title, sent, style };
        if (!sent.length) {
            setState({ title, style, status: "error", error: "There's nothing said to recap here.", parts: [], total: 0, covered: 0 });
            return;
        }
        setState({ title, style, status: "loading", error: "", parts: [], total: sent.length, covered: 0 });
        request(id, sent, 0, style);
    };
    /** Continue: recap the next stretch, added under what's there. */
    const more = () => {
        if (!state || !last.current || state.status === "loading" || state.covered >= state.total) return;
        setState({ ...state, status: "loading", error: "" });
        request(run.current, last.current.sent, state.covered, last.current.style, state.parts.flatMap(p => p.bullets.map(b => b.text)));
    };
    /** A recap saved with a call, shown again; Continue and Again work on it as on a new one. */
    const restore = (saved: Pick<RecapState, "title" | "style" | "parts" | "covered" | "total">, lines: RecapLine[]) => {
        run.current++;
        last.current = { lines, title: saved.title, sent: lines.filter(spoken), style: saved.style };
        setState({ ...saved, status: "done", error: "" });
    };
    const close = () => { run.current++; setState(null); };
    const retry = () => { if (last.current) start(last.current.lines, last.current.title, last.current.style); };
    return { state, start, more, close, retry, restore };
}

function SparkIcon() {
    return (
        <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
            <path fill="currentColor" d="M10 2.5a1 1 0 0 1 .95.68l1.3 3.9a5 5 0 0 0 3.17 3.17l3.9 1.3a1 1 0 0 1 0 1.9l-3.9 1.3a5 5 0 0 0-3.17 3.17l-1.3 3.9a1 1 0 0 1-1.9 0l-1.3-3.9a5 5 0 0 0-3.17-3.17l-3.9-1.3a1 1 0 0 1 0-1.9l3.9-1.3a5 5 0 0 0 3.17-3.17l1.3-3.9A1 1 0 0 1 10 2.5Zm9-1a.75.75 0 0 1 .7.5l.4 1.1a1.5 1.5 0 0 0 .9.9l1.1.4a.75.75 0 0 1 0 1.4l-1.1.4a1.5 1.5 0 0 0-.9.9l-.4 1.1a.75.75 0 0 1-1.4 0l-.4-1.1a1.5 1.5 0 0 0-.9-.9l-1.1-.4a.75.75 0 0 1 0-1.4l1.1-.4a1.5 1.5 0 0 0 .9-.9l.4-1.1a.75.75 0 0 1 .7-.5Z" />
        </svg>
    );
}

/** The recap: its points (click one to go to where it was said), with Copy, Again and ✕, and
 * Continue for a long stretch that one request didn't cover. */
export function RecapCard({ state, onJump, onRetry, onMore, onClose, onMinimize, onDelete, onOpenSettings }: {
    state: RecapState;
    onJump(key: string | number): void;
    onRetry(): void;
    onMore(): void;
    /** ✕ (a recap that isn't kept). */
    onClose?(): void;
    /** For a recap kept with a saved call: fold it into a banner, or delete it. */
    onMinimize?(): void;
    onDelete?(): void;
    onOpenSettings?(): void;
}) {
    const needsKey = state.status === "error" && /API key/.test(state.error);
    const box = useRef<HTMLDivElement>(null);
    const end = useRef<HTMLDivElement>(null);
    // When Continue adds a part (or starts writing one), show it.
    useEffect(() => {
        if (state.parts.length > 1 || (state.parts.length && state.status === "loading")) end.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }, [state.parts.length, state.status]);
    const allPoints = state.parts.flatMap(p => p.bullets.map(b => `• ${b.text}`));
    const partial = state.covered > 0 && state.covered < state.total;
    const lastTo = state.parts.at(-1)?.to;
    return (
        <div className="vc-captions-recap" ref={box} role="region" aria-label="Recap" aria-busy={state.status === "loading"}>
            <div className="vc-captions-recap-head">
                <SparkIcon />
                <b>Recap</b>
                <span className="vc-captions-recap-title">{state.title}</span>
                <span className="vc-captions-recap-actions">
                    {allPoints.length > 0 && (
                        <button type="button" className="vc-captions-icon-btn" title="Copy" aria-label="Copy the recap" onClick={() => void copyToClipboard(allPoints.join("\n")).then(() => showToast({ text: "Recap copied", variant: "success" }))}>
                            <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M3 16a1 1 0 0 1-1-1V4a2 2 0 0 1 2-2h11a1 1 0 1 1 0 2H4v11a1 1 0 0 1-1 1Z" /><path fill="currentColor" d="M8 6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2H8Z" /></svg>
                        </button>
                    )}
                    {state.status !== "loading" && !needsKey && (
                        <button type="button" className="vc-captions-icon-btn" title="Recap again" aria-label="Recap again" onClick={onRetry}>
                            <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M4 12a8 8 0 0 1 14.3-4.9L16 7a1 1 0 0 0 0 2h5a1 1 0 0 0 1-1V3a1 1 0 1 0-2 0v2.3A10 10 0 1 0 22 12a1 1 0 1 0-2 0 8 8 0 1 1-16 0Z" /></svg>
                        </button>
                    )}
                    {onDelete && state.status !== "loading" && (
                        <button type="button" className="vc-captions-icon-btn vc-captions-icon-danger" title="Delete this recap" aria-label="Delete this recap" onClick={onDelete}>
                            <BinIcon />
                        </button>
                    )}
                    {onMinimize && (
                        <button type="button" className="vc-captions-icon-btn" title="Minimise" aria-label="Minimise the recap" onClick={onMinimize}>
                            <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 7.6 4.7 14.9a1 1 0 0 0 1.4 1.4L12 10.4l5.9 5.9a1 1 0 0 0 1.4-1.4L12 7.6Z" /></svg>
                        </button>
                    )}
                    {onClose && (
                        <button type="button" className="vc-captions-icon-btn" title="Close" aria-label="Close the recap" onClick={onClose}>
                            <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M17.3 18.7a1 1 0 0 0 1.4-1.4L13.42 12l5.3-5.3a1 1 0 0 0-1.42-1.4L12 10.58l-5.3-5.3a1 1 0 0 0-1.4 1.42L10.58 12l-5.3 5.3a1 1 0 1 0 1.42 1.4L12 13.42l5.3 5.3Z" /></svg>
                        </button>
                    )}
                </span>
            </div>
            {state.parts.map((p, n) => (
                <div key={n} className="vc-captions-recap-part">
                    {state.parts.length > 1 && <div className="vc-captions-recap-from">{timeFmt.format(p.from)} – {timeFmt.format(p.to)}</div>}
                    {!p.bullets.length && <div className="vc-captions-recap-none">Nothing much worth recapping here.</div>}
                    <ul className="vc-captions-recap-list">
                        {p.bullets.map((b, i) => (
                            <li key={i}>
                                {b.keys.length
                                    ? <button type="button" className="vc-captions-recap-point" title="Go to where this was said" onClick={() => onJump(b.keys[0])}>{b.text}</button>
                                    : <span className="vc-captions-recap-point">{b.text}</span>}
                            </li>
                        ))}
                    </ul>
                </div>
            ))}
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
            {partial && state.status !== "loading" && (
                <div className="vc-captions-recap-more">
                    <span>Covers the first {state.covered.toLocaleString()} of {state.total.toLocaleString()} lines{lastTo ? `, up to ${timeFmt.format(lastTo)}` : ""}.</span>
                    <button type="button" className="vc-captions-btn small" onClick={onMore}>Continue</button>
                </div>
            )}
            <div ref={end} />
        </div>
    );
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

function BinIcon() {
    return (
        <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
            <path fill="currentColor" d="M14.25 1c.41 0 .75.34.75.75V3h5.25c.41 0 .75.34.75.75v.5c0 .41-.34.75-.75.75H3.75A.75.75 0 0 1 3 4.25v-.5c0-.41.34-.75.75-.75H9V1.75c0-.41.34-.75.75-.75h4.5Z" />
            <path fill="currentColor" fillRule="evenodd" d="M5.06 7a1 1 0 0 0-1 1.06l.76 12.13a3 3 0 0 0 3 2.81h8.36a3 3 0 0 0 3-2.81l.75-12.13a1 1 0 0 0-1-1.06H5.07ZM11 12a1 1 0 1 0-2 0v6a1 1 0 1 0 2 0v-6Zm3-1a1 1 0 0 1 1 1v6a1 1 0 1 1-2 0v-6a1 1 0 0 1 1-1Z" clipRule="evenodd" />
        </svg>
    );
}

/** A kept recap, minimised: a banner at the top of the call. Click it to open the recap again. */
export function RecapBanner({ state, onExpand, onDelete }: { state: RecapState; onExpand(): void; onDelete(): void; }) {
    const points = state.parts.reduce((n, p) => n + p.bullets.length, 0);
    const partial = state.covered > 0 && state.covered < state.total;
    return (
        <div className="vc-captions-recap-banner">
            <button type="button" className="vc-captions-recap-banner-main" onClick={onExpand} aria-label="Show the recap">
                <SparkIcon />
                <b>Recap</b>
                <span>{points} point{points === 1 ? "" : "s"}{partial ? ` · first ${state.covered.toLocaleString()} of ${state.total.toLocaleString()} lines` : ""}</span>
                <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 16.4 4.7 9.1a1 1 0 0 1 1.4-1.4l5.9 5.9 5.9-5.9a1 1 0 0 1 1.4 1.4L12 16.4Z" /></svg>
            </button>
            <button type="button" className="vc-captions-icon-btn vc-captions-icon-danger" title="Delete this recap" aria-label="Delete this recap" onClick={onDelete}>
                <BinIcon />
            </button>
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
 * selection. It recaps the whole lines the selection touches. It shows once you let go (not
 * while dragging), follows the selection as the transcript scrolls (held at the edge when the
 * selection is out of view), and stays until the selection goes.
 */
export function SelectionRecap({ scroller, lines, onRecap }: { scroller: { current: HTMLElement | null; }; lines: RecapLine[]; onRecap(lines: RecapLine[]): void; }) {
    const [spot, setSpot] = useState<{ x: number; y: number; from: number; to: number; } | null>(null);
    const linesRef = useRef(lines);
    linesRef.current = lines;
    useEffect(() => {
        let dragging = false;
        let frame = 0;
        const rowIndex = (node: Node | null) => {
            const el = node instanceof Element ? node : node?.parentElement;
            const row = el?.closest<HTMLElement>("[data-line-id]");
            if (!row || !scroller.current?.contains(row)) return -1;
            return linesRef.current.findIndex(l => String(l.key) === row.dataset.lineId);
        };
        const place = () => {
            frame = 0;
            const sel = window.getSelection();
            const box = scroller.current?.getBoundingClientRect();
            if (!sel || sel.isCollapsed || !sel.rangeCount || !sel.toString().trim() || !box) { setSpot(null); return; }
            const a = rowIndex(sel.anchorNode), b = rowIndex(sel.focusNode);
            if (a < 0 || b < 0) { setSpot(null); return; }
            const rect = sel.getRangeAt(0).getBoundingClientRect();
            // Above the selection, kept inside the transcript when the selection scrolls away.
            const x = Math.min(Math.max(rect.left + rect.width / 2, box.left + 48), box.right - 48);
            const y = Math.min(Math.max(rect.top, box.top + 36), box.bottom - 4);
            setSpot(s => s && s.x === x && s.y === y && s.from === Math.min(a, b) && s.to === Math.max(a, b) ? s : { x, y, from: Math.min(a, b), to: Math.max(a, b) });
        };
        const soon = () => { if (!frame) frame = requestAnimationFrame(place); };
        const down = (e: MouseEvent) => {
            if ((e.target as Element | null)?.closest?.(".vc-captions-selrecap")) return;
            dragging = !!scroller.current?.contains(e.target as Node);
            if (dragging) setSpot(null);
        };
        const up = () => { if (dragging) { dragging = false; soon(); } };
        // Keyboard selections, double-clicks, and the selection being cleared.
        const changed = () => { if (!dragging) soon(); };
        document.addEventListener("mousedown", down, true);
        document.addEventListener("mouseup", up, true);
        document.addEventListener("selectionchange", changed);
        window.addEventListener("resize", soon);
        const el = scroller.current;
        el?.addEventListener("scroll", soon, { passive: true });
        return () => {
            cancelAnimationFrame(frame);
            document.removeEventListener("mousedown", down, true);
            document.removeEventListener("mouseup", up, true);
            document.removeEventListener("selectionchange", changed);
            window.removeEventListener("resize", soon);
            el?.removeEventListener("scroll", soon);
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
            <SparkIcon /><span>{picked.filter(spoken).length > 1 ? `Recap ${picked.filter(spoken).length} lines` : "Recap"}</span>
        </button>
    );
}
