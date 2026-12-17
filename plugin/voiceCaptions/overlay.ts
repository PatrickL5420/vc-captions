/*
 * VoiceCaptions: on-screen caption box (plain DOM, no Discord components).
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export interface OverlayOptions {
    position: "bottom" | "top";
    fontSize: number;
    maxSpeakers: number;
    lingerSeconds: number;
    showInterim: boolean;
}

interface Line {
    el: HTMLDivElement;
    name: HTMLSpanElement;
    final: HTMLSpanElement;
    interim: HTMLSpanElement;
    finalText: string;
    updated: number;
}

const MAX_CHARS = 220;

export class CaptionOverlay {
    private root: HTMLDivElement;
    private status: HTMLDivElement;
    private lines = new Map<string, Line>();
    private timer: ReturnType<typeof setInterval>;

    constructor(private opts: () => OverlayOptions) {
        this.root = document.createElement("div");
        this.root.id = "vc-captions-overlay";
        Object.assign(this.root.style, {
            position: "fixed",
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: "10000",
            maxWidth: "min(900px, 80vw)",
            pointerEvents: "none",
            display: "flex",
            flexDirection: "column",
            gap: "4px",
            fontFamily: "var(--font-primary, sans-serif)",
        } satisfies Partial<CSSStyleDeclaration>);
        this.status = document.createElement("div");
        Object.assign(this.status.style, { fontSize: "12px", opacity: "0.7", color: "#fff", textAlign: "center", textShadow: "0 1px 2px #000" });
        this.root.appendChild(this.status);
        document.body.appendChild(this.root);
        this.applyLayout();
        this.timer = setInterval(() => this.expire(), 1000);
    }

    private applyLayout() {
        const { position } = this.opts();
        this.root.style.top = position === "top" ? "48px" : "";
        this.root.style.bottom = position === "bottom" ? "96px" : "";
    }

    setStatus(text: string) {
        this.status.textContent = text;
        this.status.style.display = text ? "" : "none";
    }

    caption(userId: string, name: string, text: string, isFinal: boolean) {
        const opts = this.opts();
        this.applyLayout();
        let line = this.lines.get(userId);
        if (!line) {
            line = this.createLine();
            this.lines.set(userId, line);
        }
        line.name.textContent = `${name}: `;
        if (isFinal) {
            line.finalText = `${line.finalText} ${text}`.trim();
            if (line.finalText.length > MAX_CHARS) line.finalText = "…" + line.finalText.slice(-MAX_CHARS);
            line.interim.textContent = "";
        } else if (opts.showInterim) {
            line.interim.textContent = ` ${text}`;
        }
        line.final.textContent = line.finalText;
        line.updated = Date.now();
        line.el.style.fontSize = `${opts.fontSize}px`;
        // Most recent speaker goes last (closest to the call controls).
        this.root.appendChild(line.el);

        while (this.lines.size > opts.maxSpeakers) {
            const [oldest] = [...this.lines.entries()].sort((a, b) => a[1].updated - b[1].updated);
            this.remove(oldest[0]);
        }
    }

    private createLine(): Line {
        const el = document.createElement("div");
        Object.assign(el.style, {
            background: "rgba(0, 0, 0, 0.75)",
            color: "#fff",
            padding: "4px 10px",
            borderRadius: "6px",
            lineHeight: "1.35",
        });
        const name = document.createElement("span");
        name.style.fontWeight = "700";
        const final = document.createElement("span");
        const interim = document.createElement("span");
        interim.style.opacity = "0.65";
        el.append(name, final, interim);
        return { el, name, final, interim, finalText: "", updated: Date.now() };
    }

    private remove(userId: string) {
        this.lines.get(userId)?.el.remove();
        this.lines.delete(userId);
    }

    private expire() {
        const cutoff = Date.now() - this.opts().lingerSeconds * 1000;
        for (const [id, line] of this.lines) if (line.updated < cutoff) this.remove(id);
    }

    clear() {
        for (const id of [...this.lines.keys()]) this.remove(id);
    }

    destroy() {
        clearInterval(this.timer);
        this.root.remove();
        this.lines.clear();
    }
}
