/*
 * VoiceCaptions: what you've read in the Live tab ("last read"), for the NEW divider, the
 * "new messages since" bar, the unread dot on the title bar button, and (later) a
 * catch-up summary.
 *
 * A line counts as read only when it has been on screen in the Live tab for a moment
 * while you're paying attention to the panel:
 *   - the panel is open on the Live tab,
 *   - Discord is focused and visible, and you're not idle,
 *   - your last interaction (click, key, scroll, focus, or moving the mouse over the
 *     panel) was with the panel, not another part of Discord.
 * The floating caption box and call tiles never count. Your own speech and messages
 * are read already.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { useEffect, useState } from "@webpack/common";

import { captions, TranscriptLine } from "./captions";

const DWELL_MS = 800;
const IDLE_MS = 10 * 60_000;
const REPORT_MS = 3000;
/** Anything in the panel, and the title bar button that opens it. */
const INSIDE = ".vc-captions-panel, .vc-captions-header-btn";

let config: { myId(): string | null; reportRead(t: number): void; } | null = null;
export function configureRead(c: NonNullable<typeof config>) { config = c; }

const readIds = new Set<number>();
/**
 * Line id of the NEW divider. Like Discord, it only marks lines that arrived while you
 * weren't looking: while you are, it follows the first unread line (and goes once that's
 * read). It's pinned once there are unread lines while you're away, and stays until the
 * panel closes or you mark everything read.
 */
let dividerId: number | null = null;
let dividerPinned = false;
let panelLive = false;
let lastInside = 0;
let lastOutside = 0;
let lastAny = Date.now();
/** Lines on screen in the Live tab, and since when they've been seen while attending. */
const visible = new Map<number, number>();
let version = 0;
const listeners = new Set<() => void>();

function changed() {
    version++;
    listeners.forEach(l => l());
    scheduleReport();
}

const counts = (l: TranscriptLine) => !l.event && !l.presence && l.userId !== config?.myId();
export const isUnread = (l: TranscriptLine) => counts(l) && !readIds.has(l.id);
/*
 * The unread lines, worked out again only when the transcript or what's been read changes
 * (a long call has thousands of lines, and this is asked for on every redraw and tick).
 */
let readGen = 0;
let unreadCache: { key: string; lines: TranscriptLine[]; } = { key: "", lines: [] };
export function unreadLines() {
    const key = `${captions.transcriptVersion}:${readGen}`;
    if (unreadCache.key !== key) unreadCache = { key, lines: captions.transcript.filter(isUnread) };
    return unreadCache.lines;
}
export const getDivider = () => dividerId;

export function attending() {
    return panelLive
        && document.visibilityState === "visible"
        && document.hasFocus()
        && Date.now() - lastAny < IDLE_MS
        && lastInside >= lastOutside;
}

/** The panel says whether it's open on the Live tab. */
export function setPanelLive(on: boolean, closed = false) {
    if (panelLive === on && !closed) return;
    panelLive = on;
    if (on) {
        lastInside = Date.now(); // opening the panel is looking at it
        lastAny = lastInside;
    } else {
        visible.clear();
    }
    // Like Discord: the divider stays while you look, and goes when you leave.
    if (closed) {
        dividerPinned = false;
        dividerId = unreadLines()[0]?.id ?? null;
    }
    changed();
}

/** A Live tab row came into view (or left it). */
export function setRowVisible(id: number, on: boolean) {
    if (on) visible.set(id, attending() ? Date.now() : Infinity);
    else visible.delete(id);
}

export function markAllRead() {
    for (const l of captions.transcript) if (counts(l)) readIds.add(l.id);
    readGen++;
    dividerId = null;
    dividerPinned = false;
    changed();
}

/** Called when the transcript starts over (a new call). */
export function resetRead() {
    readIds.clear();
    readGen++;
    visible.clear();
    dividerId = null;
    dividerPinned = false;
    changed();
}

function tick() {
    const now = Date.now();
    const attend = attending();
    let marked = false;
    for (const [id, since] of visible) {
        if (!attend) { visible.set(id, Infinity); continue; } // dwell only counts while attending
        if (since === Infinity) { visible.set(id, now); continue; }
        if (now - since >= DWELL_MS && !readIds.has(id)) {
            readIds.add(id);
            readGen++;
            marked = true;
        }
    }
    const first = unreadLines()[0]?.id ?? null;
    if (!attend && first != null && !dividerPinned) {
        // New lines while you're away: pin the divider at the first one.
        dividerPinned = true;
        dividerId = first;
        marked = true;
    } else if (!dividerPinned && dividerId !== first) {
        dividerId = first;
        marked = true;
    }
    if (marked || attend !== lastAttend) {
        lastAttend = attend;
        changed();
    }
}
let lastAttend = false;

function onTranscript() {
    if (!dividerPinned) dividerId = unreadLines()[0]?.id ?? null;
    changed();
}

// The read position for the app: everything up to this time has been read.
let reportTimer: ReturnType<typeof setTimeout> | undefined;
let lastReported = 0;
function scheduleReport() {
    if (reportTimer || !config) return;
    reportTimer = setTimeout(() => {
        reportTimer = undefined;
        const lines = captions.transcript.filter(counts);
        const firstUnread = lines.findIndex(l => !readIds.has(l.id));
        const upTo = firstUnread === -1 ? lines.at(-1)?.t : firstUnread > 0 ? lines[firstUnread - 1].t : undefined;
        if (upTo && upTo > lastReported) {
            lastReported = upTo;
            config?.reportRead(upTo);
        }
    }, REPORT_MS);
}

function onInteract(e: Event) {
    const inside = !!(e.target as Element | null)?.closest?.(INSIDE);
    const now = Date.now();
    lastAny = now;
    if (inside) lastInside = now;
    else lastOutside = now;
}
function onPointerMove(e: PointerEvent) {
    lastAny = Date.now();
    // Moving the mouse over the panel is looking at it; elsewhere it doesn't count.
    if ((e.target as Element | null)?.closest?.(INSIDE)) lastInside = lastAny;
}
const onFocusChange = () => tick();

let tickTimer: ReturnType<typeof setInterval> | undefined;
let unsubscribe: (() => void) | undefined;
const INTERACTIONS = ["pointerdown", "keydown", "wheel", "focusin"] as const;

export function startReadTracking() {
    for (const t of INTERACTIONS) document.addEventListener(t, onInteract, true);
    document.addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
    window.addEventListener("focus", onFocusChange);
    window.addEventListener("blur", onFocusChange);
    document.addEventListener("visibilitychange", onFocusChange);
    tickTimer = setInterval(tick, 250);
    // Finished lines only: not every word being recognised or every speaking ring.
    unsubscribe = captions.subscribeTranscript(onTranscript);
}

export function stopReadTracking() {
    for (const t of INTERACTIONS) document.removeEventListener(t, onInteract, true);
    document.removeEventListener("pointermove", onPointerMove, true);
    window.removeEventListener("focus", onFocusChange);
    window.removeEventListener("blur", onFocusChange);
    document.removeEventListener("visibilitychange", onFocusChange);
    clearInterval(tickTimer);
    clearTimeout(reportTimer);
    reportTimer = undefined;
    unsubscribe?.();
}

export function useReadState() {
    const [, set] = useState(version);
    useEffect(() => {
        const l = () => set(version);
        listeners.add(l);
        return () => void listeners.delete(l);
    }, []);
    return { unread: unreadLines(), divider: dividerId, attending: attending() };
}
