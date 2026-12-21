/*
 * VoiceCaptions: Recap. A few short points about a stretch of the call, written by a model on
 * Groq or Gemini (through the app, which keeps the key). Started by hand only: Recap on the "new
 * messages" bar, Recap in a saved call, or the Recap button that appears over selected lines.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { copyToClipboard } from "@utils/clipboard";
import { showToast, useEffect, useRef, useState } from "@webpack/common";

import { ask } from "./appstate";
import { Icon } from "./icons";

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

/* Events sent along as context: who joined or left, streams, and where captions were off.
   (Mutes, deafens and cameras would mostly be noise.) */
const CONTEXT_PRESENCE: Record<string, string> = {
    joined: "joined the call",
    left: "left the call",
    streaming: "started streaming",
    "stream-ended": "stopped streaming",
};

/** The note an event line is sent as, or null if it isn't sent. */
function noteFor(l: RecapLine) {
    if (l.presence) return CONTEXT_PRESENCE[l.presence] ? `${l.self ? "You" : l.name} ${CONTEXT_PRESENCE[l.presence]}` : null;
    if (l.event === "stopped") return "captions were turned off: nothing was captured until they're back on";
    if (l.event === "started") return "captions back on";
    return null;
}

/**
 * The lines a recap reads: what was said, plus notes for joins, leaves, streams and caption
 * gaps. Captions starting before anything was said, or stopping after the last thing, aren't
 * gaps, so those are left out.
 */
function recapLines(lines: RecapLine[]) {
    const firstSaid = lines.findIndex(spoken);
    let lastSaid = -1;
    lines.forEach((l, i) => { if (spoken(l)) lastSaid = i; });
    return lines.filter((l, i) => {
        if (spoken(l)) return true;
        if (l.event) return i > firstSaid && i < lastSaid && firstSaid >= 0;
        return noteFor(l) != null;
    });
}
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
            lines: rest.map(l => {
                const note = spoken(l) ? null : noteFor(l);
                return note ? { t: l.t, note } : { t: l.t, name: l.self ? "You" : l.name, text: l.text, channel: l.message?.channelName };
            }),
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
        const sent = recapLines(lines);
        last.current = { lines, title, sent, style };
        if (!sent.some(spoken)) {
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
        last.current = { lines, title: saved.title, sent: recapLines(lines), style: saved.style };
        setState({ ...saved, status: "done", error: "" });
    };
    const close = () => { run.current++; setState(null); };
    const retry = () => { if (last.current) start(last.current.lines, last.current.title, last.current.style); };
    return { state, start, more, close, retry, restore };
}

function SparkIcon() {
    return <Icon name="sparkles" />;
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
                            <Icon name="copy" />
                        </button>
                    )}
                    {state.status !== "loading" && !needsKey && (
                        <button type="button" className="vc-captions-icon-btn" title="Recap again" aria-label="Recap again" onClick={onRetry}>
                            <Icon name="refresh" />
                        </button>
                    )}
                    {onDelete && state.status !== "loading" && (
                        <button type="button" className="vc-captions-icon-btn vc-captions-icon-danger" title="Delete this recap" aria-label="Delete this recap" onClick={onDelete}>
                            <BinIcon />
                        </button>
                    )}
                    {onMinimize && (
                        <button type="button" className="vc-captions-icon-btn" title="Minimise" aria-label="Minimise the recap" onClick={onMinimize}>
                            <Icon name="chevronUp" />
                        </button>
                    )}
                    {onClose && (
                        <button type="button" className="vc-captions-icon-btn" title="Close" aria-label="Close the recap" onClick={onClose}>
                            <Icon name="close" />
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
    return <Icon name="trash" />;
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
                <Icon name="chevronDown" />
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
