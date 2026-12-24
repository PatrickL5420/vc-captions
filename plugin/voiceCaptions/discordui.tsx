/*
 * VoiceCaptions: Discord's own UI pieces, so the plugin looks and behaves like the rest of
 * Discord: its tooltips, spinner, date divider, radio cards, thin scrollbars, confirm dialog
 * and profile. Each falls back to the plugin's own look if Discord renames something.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { openUserProfile } from "@utils/discord";
import { findCssClassesLazy } from "@webpack";
import { Alerts, scrollerClasses, Tooltip, useEffect, useState } from "@webpack/common";
import type { ReactNode } from "react";

/** Discord's class for key, or "" if Discord renamed it (then the plugin's own styles apply). */
export function cls(css: object, key: string): string {
    try { return ((css as Record<string, string>)[key]) ?? ""; } catch { return ""; }
}
const join = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

/* ---- Tooltips ----
   Every title= inside the plugin shows as Discord's own tooltip (the black bubble) instead of
   the browser's: hovering one moves its text into data-vc-tip, and Discord's Tooltip is shown
   over it. One layer for the whole plugin, so each button needs nothing but its title. */

const SCOPE = ".vc-captions-panel, .vc-captions-settings, .vc-captions-linebox, .vc-captions-selrecap, .vc-captions-recap-float, .vc-captions-newbar";

// Mounted in the panel and in settings; only one is active at a time (the first still there).
const layers: symbol[] = [];
const layerListeners = new Set<() => void>();

export function DiscordTooltips() {
    const [tip, setTip] = useState<{ text: string; rect: DOMRect; } | null>(null);
    const [me] = useState(() => Symbol("tooltips"));
    const [, rerender] = useState(0);
    useEffect(() => {
        layers.push(me);
        const l = () => rerender(n => n + 1);
        layerListeners.add(l);
        layerListeners.forEach(f => f());
        return () => {
            layers.splice(layers.indexOf(me), 1);
            layerListeners.delete(l);
            layerListeners.forEach(f => f());
        };
    }, []);
    const active = layers[0] === me;
    useEffect(() => {
        if (!active) return;
        let current: Element | null = null;
        const over = (e: MouseEvent) => {
            const el = (e.target as Element | null)?.closest?.("[title], [data-vc-tip]");
            if (!el || el === current || !el.closest(SCOPE)) return;
            const title = el.getAttribute("title");
            if (title) {
                // Keep the text, but stop the browser's own tooltip.
                el.setAttribute("data-vc-tip", title);
                el.removeAttribute("title");
                if (!el.hasAttribute("aria-label") && !el.textContent?.trim()) el.setAttribute("aria-label", title);
            }
            const text = el.getAttribute("data-vc-tip");
            if (!text) return;
            current = el;
            setTip({ text, rect: el.getBoundingClientRect() });
        };
        const out = (e: MouseEvent) => {
            if (!current || (e.relatedTarget instanceof Node && current.contains(e.relatedTarget))) return;
            if (e.target instanceof Node && !current.contains(e.target)) return;
            current = null;
            setTip(null);
        };
        const hide = () => { current = null; setTip(null); };
        document.addEventListener("mouseover", over, true);
        document.addEventListener("mouseout", out, true);
        document.addEventListener("mousedown", hide, true);
        document.addEventListener("wheel", hide, { capture: true, passive: true });
        return () => {
            document.removeEventListener("mouseover", over, true);
            document.removeEventListener("mouseout", out, true);
            document.removeEventListener("mousedown", hide, true);
            document.removeEventListener("wheel", hide, true);
            setTip(null);
        };
    }, [active]);
    if (!tip || !active) return null;
    const { rect } = tip;
    return (
        <Tooltip text={tip.text} forceOpen shouldShow position="top" key={`${tip.text}${rect.left}${rect.top}`}>
            {props => (
                // An invisible stand-in exactly over the hovered element, for Discord to point at.
                <div {...props} className="vc-captions-tip-anchor" style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }} />
            )}
        </Tooltip>
    );
}

/* ---- Spinner: Discord's "wandering cubes" ---- */

const SpinnerCss = findCssClassesLazy("wanderingCubes", "spinningCircle", "pulsingEllipsis", "spinner", "inner", "item");

export function Spinner({ label = "Loading" }: { label?: string; }) {
    const discord = !!cls(SpinnerCss, "wanderingCubes");
    return (
        <span className={join("vc-captions-spinner", discord && cls(SpinnerCss, "spinner"))} role="img" aria-label={label}>
            <span className={join(discord && cls(SpinnerCss, "inner"), discord && cls(SpinnerCss, "wanderingCubes"), !discord && "vc-captions-spinner-cubes")}>
                <span className={cls(SpinnerCss, "item")} />
                <span className={cls(SpinnerCss, "item")} />
            </span>
        </span>
    );
}

/* ---- Date divider: Discord's, as between days in a channel ---- */

const DividerCss = findCssClassesLazy("divider", "isUnread", "unreadPill", "unreadPillCap", "unreadPillCapStroke");

export function DayDivider({ children }: { children: ReactNode; }) {
    const discord = !!(cls(DividerCss, "divider") && cls(DividerCss, "hasContent") && cls(DividerCss, "content"));
    if (!discord) return <div className="vc-captions-day" role="separator"><span>{children}</span></div>;
    return (
        <div className={join("vc-captions-daydiv", cls(DividerCss, "divider"), cls(DividerCss, "hasContent"))} role="separator">
            <span className={cls(DividerCss, "content")}>{children}</span>
        </div>
    );
}

/* ---- Radio cards: Discord's radio group, as in its settings ---- */

// Discord keeps these in separate modules, so each is looked up on its own.
const RadioBarCss = findCssClassesLazy("radioBar", "radioPositionLeft");
const RadioItemCss = findCssClassesLazy("itemFilled", "collapsibleItem");

export interface RadioOption<T> { value: T; name: ReactNode; description?: ReactNode; disabled?: boolean; after?: ReactNode; }

export function RadioCards<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: RadioOption<T>[]; onChange(v: T): void; }) {
    const discord = !!(cls(RadioBarCss, "radioBar") && cls(RadioItemCss, "itemFilled"));
    return (
        <div role="radiogroup" aria-label={label} className={join("vc-captions-radios", !discord && "vc-captions-radios-own")}>
            {options.map(o => {
                const on = o.value === value;
                return (
                    <div
                        key={o.value}
                        role="radio"
                        aria-checked={on}
                        aria-disabled={o.disabled}
                        tabIndex={on || (!value && !o.disabled) ? 0 : -1}
                        className={join("vc-captions-radio", discord && cls(RadioItemCss, "item"), discord && cls(RadioItemCss, "itemFilled"), o.disabled && discord && cls(RadioItemCss, "disabled"), o.disabled && "vc-captions-radio-disabled")}
                        onClick={e => { if (!o.disabled && !(e.target as Element).closest("button")) onChange(o.value); }}
                        onKeyDown={e => { if ((e.key === " " || e.key === "Enter") && !o.disabled) { e.preventDefault(); onChange(o.value); } }}
                    >
                        <div
                            className={join("vc-captions-radio-bar", discord && cls(RadioBarCss, "radioBar"), discord && cls(RadioBarCss, "radioPositionLeft"))}
                            style={{ ["--radio-bar-accent-color" as string]: on ? "var(--control-brand-foreground, var(--brand-500))" : "var(--interactive-muted, transparent)" }}
                        >
                            <svg className="vc-captions-radio-dot" width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
                                <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" strokeWidth="2" />
                                {on && <circle cx="12" cy="12" r="5" fill="currentColor" />}
                            </svg>
                            <div className={join("vc-captions-radio-info", discord && cls(RadioItemCss, "info"))}>
                                <div className="vc-captions-radio-name">{o.name}</div>
                                {o.description && <div className="vc-captions-radio-desc">{o.description}</div>}
                            </div>
                            {o.after && <div className="vc-captions-radio-after">{o.after}</div>}
                        </div>
                    </div>
                );
            })}
        </div>
    );
}

/* ---- Scrollbars: Discord's thin ones, as in its side panels ---- */

export const thinScroller = () => join(cls(scrollerClasses, "thin"), cls(scrollerClasses, "fade"));

/* ---- Confirm before deleting, in Discord's own dialog ---- */

export function confirmDelete(title: string, body: ReactNode, onConfirm: () => void) {
    try {
        Alerts.show({ title, body, confirmText: "Delete", cancelText: "Cancel", confirmColor: "vc-captions-alert-danger", onConfirm });
    } catch {
        // Discord's dialog isn't there: ask the plain way rather than delete unasked.
        if (window.confirm(`${title}\n\n${typeof body === "string" ? body : ""}`)) onConfirm();
    }
}

/* ---- A person's Discord profile, from their name or avatar ---- */

export function openProfile(userId: string | undefined | null) {
    if (!userId || !/^\d{15,22}$/.test(userId)) return;
    void openUserProfile(userId).catch(() => { /* not someone Discord knows any more */ });
}
