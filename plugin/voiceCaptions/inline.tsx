/*
 * VoiceCaptions: captions inside Discord's own UI.
 *   - TileCaption: under each person's tile in the call view (and the pop-out/PiP call).
 *   - VoiceUserCaption: a faded line of each person's latest words under their name in
 *     the voice channel list, for following a call while you read a text channel.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import ErrorBoundary from "@components/ErrorBoundary";
import { useEffect, useState } from "@webpack/common";

import { Speaker, useSpeaker } from "./captions";

/** How long a caption stays on a tile or in the list after the last update. */
let lingerMs = () => 8000;
let tileCaptionsOn = () => true;
let listCaptionsOn = () => true;
export function configureInline(opts: { linger(): number; tiles(): boolean; list(): boolean; }) {
    lingerMs = opts.linger;
    tileCaptionsOn = opts.tiles;
    listCaptionsOn = opts.list;
}

// While call tiles show captions, the floating caption box hides.
let tilesMounted = 0;
const tileListeners = new Set<(n: number) => void>();
export function onTilesChanged(fn: (n: number) => void) {
    tileListeners.add(fn);
    return () => void tileListeners.delete(fn);
}
function setTiles(delta: number) {
    tilesMounted += delta;
    tileListeners.forEach(l => l(tilesMounted));
}

/** Keeps the newest words of a long sentence, like TV subtitles. */
function tail(text: string, max: number) {
    if (text.length <= max) return text;
    const cut = text.indexOf(" ", text.length - max);
    return "…" + text.slice(cut > 0 ? cut + 1 : text.length - max);
}

/** The newest words: the sentence being spoken, else the last finished one. */
function latest(s: Speaker | undefined) {
    if (!s) return null;
    if (s.interim) return { text: s.interim, live: true };
    const last = s.finals[s.finals.length - 1];
    return last ? { text: last, live: false } : null;
}

/** Re-renders once the caption is old enough to hide. */
function useFresh(s: Speaker | undefined) {
    const [, tick] = useState(0);
    const age = s ? Date.now() - s.updated : Infinity;
    const left = lingerMs() - age;
    useEffect(() => {
        if (left <= 0 || !Number.isFinite(left)) return;
        const t = setTimeout(() => tick(n => n + 1), left + 50);
        return () => clearTimeout(t);
    }, [s?.updated, left > 0]);
    return left > 0 || !!s?.interim;
}

function TileCaptionInner({ userId }: { userId: string; }) {
    const on = tileCaptionsOn();
    useEffect(() => {
        if (!on) return;
        setTiles(1);
        return () => setTiles(-1);
    }, [on]);
    const s = useSpeaker(on ? userId : undefined);
    const fresh = useFresh(s);
    const words = latest(s);
    if (!on || !words || !fresh) return null;
    return (
        <div className="vc-captions-tile" aria-live="polite">
            <div className="vc-captions-tile-text">
                <span className={words.live ? "vc-captions-tile-live" : undefined}>{tail(words.text, 110)}</span>
            </div>
        </div>
    );
}

function VoiceUserCaptionInner({ user, collapsed, isOverlay }: { user?: { id: string; }; collapsed?: boolean; isOverlay?: boolean; }) {
    const on = listCaptionsOn() && !collapsed && !isOverlay && !!user?.id;
    const s = useSpeaker(on ? user!.id : undefined);
    const fresh = useFresh(s);
    const words = latest(s);
    if (!on || !words || !fresh) return null;
    return (
        <div className={words.live ? "vc-captions-vu vc-captions-vu-live" : "vc-captions-vu"} title={words.text}>
            {tail(words.text, 48)}
        </div>
    );
}

export const TileCaption = ErrorBoundary.wrap(TileCaptionInner, { noop: true });
export const VoiceUserCaption = ErrorBoundary.wrap(VoiceUserCaptionInner, { noop: true });
