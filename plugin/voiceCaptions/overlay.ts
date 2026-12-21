/*
 * VoiceCaptions: the floating caption box. Plain DOM drawn from the caption store, styled
 * with Discord's own theme variables (styles.css) so it follows dark, light and custom
 * themes and Discord's font scaling.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { captions, Speaker } from "./captions";

export interface OverlayOptions {
    /** The "Show caption box" setting (off by default). */
    enabled: boolean;
    position: "bottom" | "top";
    fontSize: number;
    maxSpeakers: number;
    lingerSeconds: number;
    showInterim: boolean;
}

interface Line {
    el: HTMLDivElement;
    avatar: HTMLImageElement;
    initials: HTMLDivElement;
    avatarUrl: string;
    name: HTMLDivElement;
    final: HTMLSpanElement;
    stable: HTMLSpanElement;
    unstable: HTMLSpanElement;
    text: HTMLDivElement;
    inner: HTMLDivElement;
    /** Height of one line of text, measured once. */
    oneLine: number;
    tall: boolean;
    leaving: boolean;
}

const FADE_MS = 250;

function initialsOf(name: string) {
    return name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => [...w][0]).join("").toUpperCase() || "?";
}

export class CaptionOverlay {
    private root: HTMLDivElement;
    private lines = new Map<string, Line>();
    private timer: ReturnType<typeof setInterval>;
    private unsubscribe: () => void;
    /** Hidden while captions show on call tiles instead. */
    private suppressed = false;

    constructor(private opts: () => OverlayOptions) {
        this.root = document.createElement("div");
        this.root.className = "vc-captions-overlay";
        this.root.setAttribute("aria-live", "polite");
        document.body.appendChild(this.root);
        this.unsubscribe = captions.subscribe(() => this.render());
        this.timer = setInterval(() => this.render(), 1000);
        this.render();
    }

    setSuppressed(on: boolean) {
        if (this.suppressed === on) return;
        this.suppressed = on;
        this.render();
    }

    private render() {
        const opts = this.opts();
        this.root.dataset.position = opts.position;
        this.root.style.fontSize = `${opts.fontSize / 16}rem`;
        this.root.hidden = this.suppressed || !opts.enabled;

        const cutoff = Date.now() - opts.lingerSeconds * 1000;
        const visible = [...captions.speakers.values()]
            .filter(s => (s.finals.length || (opts.showInterim && s.interim)) && (s.updated >= cutoff || s.interim))
            .sort((a, b) => a.updated - b.updated)
            .slice(-opts.maxSpeakers);
        const ids = new Set(visible.map(s => s.userId));

        for (const [id, line] of this.lines) if (!ids.has(id)) this.leave(id, line);
        for (const s of visible) this.draw(s, opts);
    }

    private draw(s: Speaker, opts: OverlayOptions) {
        let line = this.lines.get(s.userId);
        if (!line || line.leaving) {
            line?.el.remove();
            line = this.createLine();
            this.lines.set(s.userId, line);
        }
        line.el.classList.toggle("vc-captions-speaking", captions.isSpeaking(s.userId));
        line.name.textContent = s.name;
        line.name.style.color = s.color ?? "";
        line.initials.textContent = initialsOf(s.name);
        if (s.avatar) {
            // A new URL gets a fresh try; a failed one stays on initials.
            if (line.avatarUrl !== s.avatar) {
                line.avatarUrl = s.avatar;
                line.avatar.src = s.avatar;
                line.avatar.hidden = false;
                line.initials.hidden = true;
            }
        } else {
            line.avatar.hidden = true;
            line.initials.hidden = false;
        }
        line.final.textContent = s.finals.slice(-3).join(" ");
        const interim = opts.showInterim ? s.interim : "";
        const stable = opts.showInterim ? s.stableInterim : "";
        const rest = interim.slice(stable.length).trim();
        line.stable.textContent = stable ? ` ${stable}` : "";
        line.unstable.textContent = rest ? ` ${rest}` : "";
        // Lines keep their place: moving an element restarts its animation and makes the
        // box jump. New speakers join at the end (closest to the call controls at the bottom).
        if (!line.el.isConnected) this.root.appendChild(line.el);
        // Once a caption needs two lines it keeps that height until it fades, so the box
        // doesn't bob up and down as words wrap and unwrap.
        if (!line.tall && line.inner.offsetHeight > line.oneLine * 1.5) {
            line.tall = true;
            line.el.classList.add("vc-captions-tall");
        }
    }

    private createLine(): Line {
        const el = document.createElement("div");
        // The slide-in plays once, when the line first appears.
        el.className = "vc-captions-line vc-captions-enter";
        el.addEventListener("animationend", () => el.classList.remove("vc-captions-enter"), { once: true });
        const pic = document.createElement("div");
        pic.className = "vc-captions-avatar";
        const avatar = document.createElement("img");
        avatar.alt = "";
        avatar.draggable = false;
        avatar.addEventListener("error", () => { avatar.hidden = true; initials.hidden = false; });
        const initials = document.createElement("div");
        initials.className = "vc-captions-initials";
        pic.append(avatar, initials);
        const body = document.createElement("div");
        body.className = "vc-captions-body";
        const name = document.createElement("div");
        name.className = "vc-captions-name";
        const text = document.createElement("div");
        text.className = "vc-captions-text";
        const inner = document.createElement("div");
        const final = document.createElement("span");
        const stable = document.createElement("span");
        stable.className = "vc-captions-interim";
        const unstable = document.createElement("span");
        unstable.className = "vc-captions-interim vc-captions-unstable";
        inner.append(final, stable, unstable);
        text.append(inner);
        body.append(name, text);
        el.append(pic, body);
        const oneLine = parseFloat(getComputedStyle(this.root).fontSize || "16") * 1.375;
        return { el, avatar, initials, avatarUrl: "", name, final, stable, unstable, text, inner, oneLine, tall: false, leaving: false };
    }

    private leave(id: string, line: Line) {
        if (line.leaving) return;
        line.leaving = true;
        line.el.classList.add("vc-captions-leaving");
        setTimeout(() => {
            line.el.remove();
            if (this.lines.get(id) === line) this.lines.delete(id);
        }, FADE_MS);
    }

    clear() {
        captions.clearLive();
    }

    destroy() {
        clearInterval(this.timer);
        this.unsubscribe();
        this.root.remove();
        this.lines.clear();
    }
}
