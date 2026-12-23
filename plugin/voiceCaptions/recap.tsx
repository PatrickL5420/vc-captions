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
        <div className="vc-captions-recap vc-captions-ai" ref={box} role="region" aria-label="Recap" aria-busy={state.status === "loading"}>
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
 * Once a drag crosses into another line it switches to whole lines: the text highlight goes,
 * and every line from the first to the last sits in one glowing box with Recap on its corner.
 * The box stays after the mouse is let go (and while its recap is open): Shift+click extends
 * it, Ctrl+C copies its lines, Esc or a click elsewhere clears it.
 */
export function SelectionRecap({ scroller, lines, onRecap, format }: {
    scroller: { current: HTMLElement | null; };
    lines: RecapLine[];
    onRecap(lines: RecapLine[]): void;
    format(lines: RecapLine[]): string;
}) {
    // One line: where its Recap button goes. Several: the lines, and the box drawn around them.
    const [spot, setSpot] = useState<{ x: number; y: number; from: number; to: number; } | null>(null);
    const [range, setRange] = useState<{ from: number; to: number; } | null>(null);
    const [box, setBox] = useState<{ clip: DOMRect; top: number; height: number; } | null>(null);
    // These lines' recap was asked for: the box stays (showing what it covers), its button goes.
    const [recapped, setRecapped] = useState(false);
    useEffect(() => setRecapped(false), [range?.from, range?.to]);
    const linesRef = useRef(lines);
    linesRef.current = lines;
    const rangeRef = useRef(range);
    rangeRef.current = range;
    const formatRef = useRef(format);
    formatRef.current = format;

    // The box follows its lines as the transcript scrolls or changes.
    const measure = () => {
        const r = rangeRef.current, root = scroller.current;
        if (!r || !root) { setBox(null); return; }
        const body = (i: number) => {
            const row = root.querySelector<HTMLElement>(`[data-line-id="${CSS.escape(String(linesRef.current[i]?.key))}"]`);
            return row?.querySelector<HTMLElement>("[data-line-body]") ?? row;
        };
        const clip = root.getBoundingClientRect();
        const first = body(r.from)?.getBoundingClientRect(), last = body(r.to)?.getBoundingClientRect();
        // A line that isn't drawn (scrolled out of the drawn part) stretches the box off the edge.
        const top = first ? first.top : clip.top - 4000;
        const bottom = last ? last.bottom : clip.bottom + 4000;
        setBox({ clip, top: top - clip.top - 3, height: bottom - top + 6 });
    };
    useLayoutEffect(measure, [range, lines]);

    useEffect(() => {
        let dragging = false;
        let frame = 0;
        const root = () => scroller.current;
        const rowIndex = (node: Node | null) => {
            const el = node instanceof Element ? node : node?.parentElement;
            const row = el?.closest<HTMLElement>("[data-line-id]");
            if (!row || !root()?.contains(row)) return -1;
            return linesRef.current.findIndex(l => String(l.key) === row.dataset.lineId);
        };
        const setMode = (lines: boolean) => root()?.classList.toggle("vc-captions-linesel", lines);
        const place = () => {
            frame = 0;
            measure();
            const sel = window.getSelection();
            const area = root()?.getBoundingClientRect();
            if (!sel || sel.isCollapsed || !sel.rangeCount || !area) { setSpot(null); setMode(false); return; }
            const a = rowIndex(sel.anchorNode), b = rowIndex(sel.focusNode);
            if (a < 0 || b < 0) { setSpot(null); setMode(false); return; }
            if (a !== b) {
                // Across lines: whole lines.
                setMode(true);
                setSpot(null);
                setRange(r => r && r.from === Math.min(a, b) && r.to === Math.max(a, b) ? r : { from: Math.min(a, b), to: Math.max(a, b) });
                return;
            }
            setMode(false);
            if (!dragging) setRange(null);
            if (!sel.toString().trim()) { setSpot(null); return; }
            const rect = sel.getRangeAt(0).getBoundingClientRect();
            const x = Math.min(Math.max(rect.left + rect.width / 2, area.left + 48), area.right - 48);
            const y = Math.min(Math.max(rect.top, area.top + 36), area.bottom - 4);
            setSpot(s => s && s.x === x && s.y === y && s.from === a ? s : { x, y, from: a, to: a });
        };
        const soon = () => { if (!frame) frame = requestAnimationFrame(place); };
        const keep = (t: EventTarget | null) => !!(t as Element | null)?.closest?.(".vc-captions-selrecap, .vc-captions-linebox-recap, .vc-captions-recap, .vc-captions-recap-float");
        const down = (e: MouseEvent) => {
            if (keep(e.target)) return;
            const inside = !!root()?.contains(e.target as Node);
            // Shift+click: the box reaches to the clicked line.
            const r = rangeRef.current;
            const i = inside ? rowIndex(e.target as Node) : -1;
            if (e.shiftKey && r && i >= 0) {
                e.preventDefault();
                const anchor = i < r.from ? r.to : r.from;
                setRange({ from: Math.min(anchor, i), to: Math.max(anchor, i) });
                return;
            }
            dragging = inside;
            setSpot(null);
            setRange(null);
        };
        const up = () => {
            if (!dragging) return;
            dragging = false;
            // Whole lines picked: the box holds them, so the hidden text selection can go.
            if (root()?.classList.contains("vc-captions-linesel")) {
                window.getSelection()?.removeAllRanges();
                setMode(false);
            }
            soon();
        };
        const changed = () => soon();
        const key = (e: KeyboardEvent) => { if (e.key === "Escape" && rangeRef.current) setRange(null); };
        const copy = (e: ClipboardEvent) => {
            const r = rangeRef.current;
            const sel = window.getSelection();
            if (!r || (sel && !sel.isCollapsed && !root()?.classList.contains("vc-captions-linesel"))) return;
            e.preventDefault();
            e.clipboardData?.setData("text/plain", formatRef.current(linesRef.current.slice(r.from, r.to + 1)));
        };
        document.addEventListener("mousedown", down, true);
        document.addEventListener("mouseup", up, true);
        document.addEventListener("selectionchange", changed);
        document.addEventListener("keydown", key);
        document.addEventListener("copy", copy);
        window.addEventListener("resize", soon);
        const el = root();
        el?.addEventListener("scroll", soon, { passive: true });
        return () => {
            cancelAnimationFrame(frame);
            setMode(false);
            document.removeEventListener("mousedown", down, true);
            document.removeEventListener("mouseup", up, true);
            document.removeEventListener("selectionchange", changed);
            document.removeEventListener("keydown", key);
            document.removeEventListener("copy", copy);
            window.removeEventListener("resize", soon);
            el?.removeEventListener("scroll", soon);
        };
    }, []);

    if (range && box) {
        const picked = lines.slice(range.from, range.to + 1);
        const said = picked.filter(l => spoken(l) || !!l.message).length;
        // The box, clipped to the transcript; Recap on its top corner, kept in view.
        const btnTop = Math.min(Math.max(box.top, 8), box.clip.height - 40);
        return (
            <div className="vc-captions-linebox-clip" style={{ left: box.clip.left, top: box.clip.top, width: box.clip.width, height: box.clip.height }}>
                <div className="vc-captions-linebox" style={{ top: box.top, height: box.height }} />
                {said > 0 && !recapped && (
                    <button
                        type="button"
                        className="vc-captions-linebox-recap vc-captions-ai"
                        style={{ top: btnTop }}
                        onMouseDown={e => e.preventDefault()}
                        onClick={() => { setRecapped(true); onRecap(picked); }}
                        title="Recap these lines (Ctrl+C copies them, Esc clears)"
                    >
                        <SparkIcon /><span>Recap {said} line{said === 1 ? "" : "s"}</span>
                    </button>
                )}
            </div>
        );
    }
    if (!spot) return null;
    const picked = lines.slice(spot.from, spot.to + 1);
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
