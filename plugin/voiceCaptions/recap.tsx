/*
 * VoiceCaptions: Recap. A few short points about a stretch of the call, written by a model on
 * Groq or Gemini (through the app, which keeps the key). Started by hand only: Recap on the "new
 * messages" bar, Recap in a saved call, or the Recap button that appears over selected lines.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { copyToClipboard } from "@utils/clipboard";
import { showToast, useEffect, useLayoutEffect, useRef, useState } from "@webpack/common";

import { ask } from "./appstate";
import { describeMessage } from "./discordMessage";
import { thinScroller } from "./discordui";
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
    message?: { id: string; channelId: string; channelName: string; content?: string; attachments?: { name: string; image: boolean; }[]; };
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

/** Chat messages read as what was typed plus what was posted ("[image]"...), so a message
 * that's only a picture or a link still counts. */
const withPosts = (lines: RecapLine[]) => lines.map(l => l.message ? { ...l, text: describeMessage(l.message, l.text) } : l);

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
        const sent = recapLines(withPosts(lines));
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
        last.current = { lines, title: saved.title, sent: recapLines(withPosts(lines)), style: saved.style };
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
        <div className={`vc-captions-recap vc-captions-ai ${thinScroller()}`} ref={box} role="region" aria-label="Recap" aria-busy={state.status === "loading"}>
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
        <div className="vc-captions-recap-banner vc-captions-ai">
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
 * Selecting lines. Within one line it's ordinary text selection, with a Recap button over it.
 * Once a drag reaches another line it switches to whole lines, following the mouse (not the text
 * selection, which skips about in the gaps between messages): text selection is off for the rest
 * of the drag, and every line from the first to the one under the mouse sits in one glowing box.
 * The box stays after letting go (and while its recap is open), with Copy and Recap at its
 * bottom right: Shift+click extends it, Ctrl+C copies its lines, Esc or a click elsewhere clears it.
 */
export function SelectionRecap({ scroller, lines, onRecap, format }: {
    scroller: { current: HTMLElement | null; };
    lines: RecapLine[];
    onRecap(lines: RecapLine[]): void;
    format(lines: RecapLine[]): string;
}) {
    // One line: where its Recap button goes. Several: the lines, and the box drawn around them.
    const [spot, setSpot] = useState<{ x: number; y: number; at: number; } | null>(null);
    const [range, setRange] = useState<{ from: number; to: number; } | null>(null);
    // The box's place in the transcript's content (it's inside the scroller, so it scrolls with
    // the lines by itself: nothing to work out while scrolling).
    const [box, setBox] = useState<{ top: number; height: number; } | null>(null);
    // These lines' recap was asked for: the box stays (showing what it covers), Recap goes.
    const [recapped, setRecapped] = useState(false);
    useEffect(() => setRecapped(false), [range?.from, range?.to]);
    const linesRef = useRef(lines);
    linesRef.current = lines;
    const rangeRef = useRef(range);
    rangeRef.current = range;

    const rowOf = (key: string | number) => scroller.current?.querySelector<HTMLElement>(`[data-line-id="${CSS.escape(String(key))}"]`) ?? null;
    // The box follows its lines (measured only when they, or the scroll, change).
    const measure = () => {
        const r = rangeRef.current, root = scroller.current;
        if (!r || !root) { setBox(null); return; }
        const body = (i: number) => { const row = rowOf(linesRef.current[i]?.key); return row?.querySelector<HTMLElement>("[data-line-body]") ?? row; };
        const area = root.getBoundingClientRect();
        const first = body(r.from)?.getBoundingClientRect(), last = body(r.to)?.getBoundingClientRect();
        // In content coordinates. A line that isn't drawn stretches the box to the content's edge.
        const top = first ? first.top - area.top + root.scrollTop - 3 : 0;
        const bottom = last ? last.bottom - area.top + root.scrollTop + 3 : root.scrollHeight;
        const next = { top: Math.round(top), height: Math.round(bottom - top) };
        setBox(b => b && b.top === next.top && b.height === next.height ? b : next);
    };
    useLayoutEffect(measure, [range, lines]);

    useEffect(() => {
        const root = () => scroller.current;
        let drag: { start: number; lines: boolean; x: number; y: number; } | null = null;
        let frame = 0;
        let scrollFrame = 0;
        const indexOfRow = (row: Element | null) => {
            const id = (row as HTMLElement | null)?.dataset?.lineId;
            return id == null ? -1 : linesRef.current.findIndex(l => String(l.key) === id);
        };
        const rowAt = (target: EventTarget | null) => indexOfRow((target as Element | null)?.closest?.("[data-line-id]") ?? null);
        // The line under a point: the row there, or (in a gap between rows) the nearest one above.
        const lineAt = (x: number, y: number) => {
            const area = root()?.getBoundingClientRect();
            if (!area) return -1;
            const cy = Math.min(Math.max(y, area.top + 2), area.bottom - 2);
            const cx = Math.min(Math.max(x, area.left + 60), area.right - 20);
            for (let dy = 0; dy <= 40; dy += 4) {
                const hit = rowAt(document.elementFromPoint(cx, cy - dy));
                if (hit >= 0) return hit;
            }
            return -1;
        };
        const setMode = (on: boolean) => root()?.classList.toggle("vc-captions-linesel", on);

        // A single line's text selection: its Recap button (after a drag, or a keyboard selection).
        const placeSpot = () => {
            frame = 0;
            if (drag?.lines || rangeRef.current) { setSpot(null); return; }
            const sel = window.getSelection();
            const area = root()?.getBoundingClientRect();
            if (!sel || sel.isCollapsed || !sel.rangeCount || !area || !sel.toString().trim()) { setSpot(null); return; }
            const a = rowAt(sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement ?? null);
            const b = rowAt(sel.focusNode instanceof Element ? sel.focusNode : sel.focusNode?.parentElement ?? null);
            if (a < 0 || b < 0) { setSpot(null); return; }
            if (a !== b) {
                // Across lines by keyboard (Shift+arrows) or a triple-click: whole lines too.
                setSpot(null);
                setRange({ from: Math.min(a, b), to: Math.max(a, b) });
                sel.removeAllRanges();
                return;
            }
            const rect = sel.getRangeAt(0).getBoundingClientRect();
            const x = Math.min(Math.max(rect.left + rect.width / 2, area.left + 48), area.right - 48);
            const y = Math.min(Math.max(rect.top, area.top + 36), area.bottom - 4);
            setSpot(s => s && s.x === x && s.y === y && s.at === a ? s : { x, y, at: a });
        };
        const soon = () => { if (!frame) frame = requestAnimationFrame(placeSpot); };

        // Dragging near the top or bottom scrolls, as text selection does.
        const edgeScroll = () => {
            scrollFrame = 0;
            const el = root();
            if (!drag?.lines || !el) return;
            const area = el.getBoundingClientRect();
            const step = drag.y < area.top + 32 ? -Math.ceil((area.top + 32 - drag.y) / 3) : drag.y > area.bottom - 32 ? Math.ceil((drag.y - area.bottom + 32) / 3) : 0;
            if (!step) return;
            el.scrollTop += step;
            extend();
            scrollFrame = requestAnimationFrame(edgeScroll);
        };
        const extend = () => {
            if (!drag) return;
            const at = lineAt(drag.x, drag.y);
            if (at < 0) return;
            const from = Math.min(drag.start, at), to = Math.max(drag.start, at);
            setRange(r => r && r.from === from && r.to === to ? r : { from, to });
        };

        const keep = (t: EventTarget | null) => !!(t as Element | null)?.closest?.(".vc-captions-selrecap, .vc-captions-linebox-tools, .vc-captions-recap, .vc-captions-recap-float");
        const down = (e: MouseEvent) => {
            if (e.button !== 0 || keep(e.target)) return;
            const inside = !!root()?.contains(e.target as Node);
            const i = inside ? rowAt(e.target) : -1;
            const r = rangeRef.current;
            // Shift+click: the box reaches to the clicked line.
            if (e.shiftKey && r && i >= 0) {
                e.preventDefault();
                const anchor = i < r.from ? r.to : r.from;
                setRange({ from: Math.min(anchor, i), to: Math.max(anchor, i) });
                return;
            }
            setSpot(null);
            setRange(null);
            drag = inside && i >= 0 ? { start: i, lines: false, x: e.clientX, y: e.clientY } : null;
        };
        const move = (e: MouseEvent) => {
            if (!drag || !(e.buttons & 1)) return;
            drag.x = e.clientX;
            drag.y = e.clientY;
            if (!drag.lines) {
                const at = lineAt(e.clientX, e.clientY);
                if (at < 0 || at === drag.start) return;
                // Into another line: whole lines from here on.
                drag.lines = true;
                setMode(true);
                window.getSelection()?.removeAllRanges();
            }
            extend();
            if (!scrollFrame) scrollFrame = requestAnimationFrame(edgeScroll);
        };
        const up = () => {
            if (!drag) return;
            const wasLines = drag.lines;
            drag = null;
            cancelAnimationFrame(scrollFrame);
            scrollFrame = 0;
            if (wasLines) {
                setMode(false);
                window.getSelection()?.removeAllRanges();
            } else soon();
        };
        const changed = () => { if (!drag) soon(); };
        const key = (e: KeyboardEvent) => { if (e.key === "Escape" && rangeRef.current) setRange(null); };
        const copy = (e: ClipboardEvent) => {
            const r = rangeRef.current;
            const sel = window.getSelection();
            if (!r || (sel && !sel.isCollapsed)) return;
            e.preventDefault();
            e.clipboardData?.setData("text/plain", formatRef.current(linesRef.current.slice(r.from, r.to + 1)));
        };
        const onScroll = () => soon();
        // Lines changing height (a picture loading, the window resizing) move the box.
        const resized = new ResizeObserver(() => measure());
        const content = root();
        if (content) for (const child of content.children) resized.observe(child);
        document.addEventListener("mousedown", down, true);
        document.addEventListener("mousemove", move, true);
        document.addEventListener("mouseup", up, true);
        document.addEventListener("selectionchange", changed);
        document.addEventListener("keydown", key);
        document.addEventListener("copy", copy);
        window.addEventListener("resize", onScroll);
        const el = root();
        el?.addEventListener("scroll", onScroll, { passive: true });
        return () => {
            cancelAnimationFrame(frame);
            cancelAnimationFrame(scrollFrame);
            setMode(false);
            document.removeEventListener("mousedown", down, true);
            document.removeEventListener("mousemove", move, true);
            document.removeEventListener("mouseup", up, true);
            document.removeEventListener("selectionchange", changed);
            document.removeEventListener("keydown", key);
            document.removeEventListener("copy", copy);
            window.removeEventListener("resize", onScroll);
            el?.removeEventListener("scroll", onScroll);
            resized.disconnect();
        };
    }, []);
    const formatRef = useRef(format);
    formatRef.current = format;

    if (range && box) {
        const picked = lines.slice(range.from, range.to + 1);
        const said = picked.filter(l => spoken(l) || !!l.message).length;
        // Copy and Recap at the box's bottom right; when the box is taller than the view they
        // stick to its visible edge.
        return (
            <div className="vc-captions-linebox" style={{ top: box.top, height: box.height }}>
                <div className="vc-captions-linebox-tools" onMouseDown={e => e.preventDefault()}>
                    <button
                        type="button"
                        className="vc-captions-linebox-copy"
                        title="Copy these lines (Ctrl+C)"
                        aria-label={`Copy ${picked.length} line${picked.length === 1 ? "" : "s"}`}
                        onClick={() => void copyToClipboard(format(picked)).then(() => showToast({ text: `Copied ${picked.length} line${picked.length === 1 ? "" : "s"}`, variant: "success" }))}
                    >
                        <Icon name="copy" />
                    </button>
                    {said > 0 && !recapped && (
                        <button
                            type="button"
                            className="vc-captions-linebox-recap vc-captions-ai"
                            onClick={() => { setRecapped(true); onRecap(picked); }}
                            title="Recap these lines (Esc clears the selection)"
                        >
                            <SparkIcon /><span>Recap {said} line{said === 1 ? "" : "s"}</span>
                        </button>
                    )}
                </div>
            </div>
        );
    }
    if (!spot) return null;
    const picked = lines.slice(spot.at, spot.at + 1);
    if (!picked.some(l => spoken(l) || !!l.message)) return null;
    return (
        <button
            type="button"
            className="vc-captions-selrecap vc-captions-ai"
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
