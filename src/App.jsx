import { useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
    CLASSES, DIFFICULTIES, ENVIRONMENTS, THEMES, TONES, VILLAIN_TYPES,
    MAX_PLAYERS, MAX_TEXT_LENGTH, XP_THRESHOLDS, computeXpBudget,
} from "../shared/dnd.js";

// ─── Data Tables ──────────────────────────────────────────────────────────────
const CR_XP_MAP = [
    { cr: "0", n: 0, xp: 10 }, { cr: "1/8", n: 0.125, xp: 25 }, { cr: "1/4", n: 0.25, xp: 50 },
    { cr: "1/2", n: 0.5, xp: 100 }, { cr: "1", n: 1, xp: 200 }, { cr: "2", n: 2, xp: 450 },
    { cr: "3", n: 3, xp: 700 }, { cr: "4", n: 4, xp: 1100 }, { cr: "5", n: 5, xp: 1800 },
    { cr: "6", n: 6, xp: 2300 }, { cr: "7", n: 7, xp: 2900 }, { cr: "8", n: 8, xp: 3900 },
    { cr: "9", n: 9, xp: 5000 }, { cr: "10", n: 10, xp: 5900 }, { cr: "11", n: 11, xp: 7200 },
    { cr: "12", n: 12, xp: 8400 }, { cr: "13", n: 13, xp: 10000 }, { cr: "14", n: 14, xp: 11500 },
    { cr: "15", n: 15, xp: 13000 }, { cr: "16", n: 16, xp: 15000 }, { cr: "17", n: 17, xp: 18000 },
    { cr: "18", n: 18, xp: 20000 }, { cr: "19", n: 19, xp: 22000 }, { cr: "20", n: 20, xp: 25000 },
];

// Darkened from the old Tailwind hues so the text passes 4.5:1 on paper.
const DIFF_COLORS = { Easy: "#3f6b2a", Medium: "#1a1d29", Hard: "#94560a", Deadly: "#9b1c1c" };
const TIER_LABELS = { 1: "Tier 1 · Local heroes", 5: "Tier 2 · Heroes of the realm", 11: "Tier 3 · Masters of the realm", 17: "Tier 4 · Masters of the world" };

const D5E = "https://www.dnd5eapi.co/api";
const STORAGE_KEY = "session-forge:v1";

const DEFAULT_FORM = {
    playerCount: 4, partyLevel: 5, classes: [],
    specialAbilities: "", difficulty: "Medium",
    environment: "Dungeon", theme: "Mixed",
    tone: "Heroic & Epic", villainType: "None", notes: "",
};

// How many replaced sessions are kept so a forge, re-roll or clear can always be taken back.
const MAX_HISTORY = 3;
// Sessions the DM edited (text, names, quantities, swaps) are kept outside that limit until removed.
const MAX_PINNED = 20;
function trimHistory(h) {
    let plain = 0, pinned = 0;
    return h.filter(x => (x.edited ? ++pinned <= MAX_PINNED : ++plain <= MAX_HISTORY));
}

// Form fields that change what gets generated, named the way the form labels them.
const SETTING_LABELS = {
    playerCount: "number of players", partyLevel: "party level", classes: "classes",
    difficulty: "difficulty", environment: "environment", theme: "theme", villainType: "antagonist",
    tone: "tone", specialAbilities: "party abilities", notes: "campaign notes",
};

// Why a session is in Earlier sessions, keyed by history entries' replacedBy.
const REPLACED_NOTE = {
    all: "Replaced by a new forge", outline: "Replaced by an outline re-roll", encounter: "Replaced by an encounter re-roll",
    swap: "Replaced when you opened another version", clear: "Cleared", "undo-outline": "Outline re-roll you undid", "undo-encounter": "Encounter re-roll you undid",
    rewrite: "Replaced by a rewrite around your monsters", "undo-rewrite": "Rewrite you undid",
};

// ─── Helpers ──────────────────────────────────────────────────────────────────
function getTierLabel(lvl) {
    if (lvl >= 17) return TIER_LABELS[17];
    if (lvl >= 11) return TIER_LABELS[11];
    if (lvl >= 5) return TIER_LABELS[5];
    return TIER_LABELS[1];
}

function getBestCRNums(xpTarget) {
    let best = 0, bestDiff = Infinity;
    CR_XP_MAP.forEach((e, i) => {
        const d = Math.abs(e.xp - xpTarget);
        if (d < bestDiff) { bestDiff = d; best = i; }
    });
    const idxs = [];
    if (best > 0) idxs.push(best - 1);
    idxs.push(best);
    if (best < CR_XP_MAP.length - 1) idxs.push(best + 1);
    return idxs.map(i => CR_XP_MAP[i].n);
}

// Returns { monsters, failed } so the UI can say when the SRD lookup didn't work
// instead of silently showing an encounter with no stat blocks.
async function fetchMonsters(xpBudget) {
    const crNums = getBestCRNums(xpBudget / 3);
    const targets = crNums.slice(-2);
    let all = [];
    let failures = 0;
    for (const cr of targets) {
        try {
            const r = await fetch(`${D5E}/monsters?challenge_rating=${cr}`);
            if (!r.ok) throw new Error(`SRD API ${r.status}`);
            const d = await r.json();
            if (d.results?.length) {
                const picks = d.results.sort(() => Math.random() - 0.5).slice(0, 3);
                const details = await Promise.all(picks.map(m => fetch(`${D5E}/monsters/${m.index}`).then(r2 => r2.json())));
                all = [...all, ...details];
            }
        } catch (e) {
            console.warn("Monster lookup failed", e);
            failures++;
        }
    }
    return { monsters: all.slice(0, 5), failed: failures === targets.length };
}

// "1/4" → 0.25, "3" → 3. Used to suggest SRD monsters at a group's CR.
const crToNum = cr => CR_XP_MAP.find(e => e.cr === String(cr ?? "").trim())?.n ?? parseFloat(cr);

// The SRD's full monster list (index + name) and per-CR lists, fetched once and shared by every Swap picker.
let srdAll = null;
const srdList = () => (srdAll ??= fetch(`${D5E}/monsters`)
    .then(r => { if (!r.ok) throw new Error(`SRD API ${r.status}`); return r.json(); })
    .then(d => d.results ?? [])
    .catch(e => { srdAll = null; throw e; }));
const srdByCR = new Map();
const srdAtCR = n => {
    if (!srdByCR.has(n)) {
        srdByCR.set(n, fetch(`${D5E}/monsters?challenge_rating=${n}`)
            .then(r => { if (!r.ok) throw new Error(`SRD API ${r.status}`); return r.json(); })
            .then(d => d.results ?? [])
            .catch(e => { srdByCR.delete(n); throw e; }));
    }
    return srdByCR.get(n);
};

const srdDetails = new Map();
const srdDetail = index => {
    if (!srdDetails.has(index)) {
        srdDetails.set(index, fetch(`${D5E}/monsters/${index}`)
            .then(r => { if (!r.ok) throw new Error(`SRD API ${r.status}`); return r.json(); })
            .catch(e => { srdDetails.delete(index); throw e; }));
    }
    return srdDetails.get(index);
};

// Returns a copy of obj with the value at path (["encounterBuilder", "monsters", 0, "tactics"]) replaced.
function setIn(obj, [key, ...rest], value) {
    const copy = Array.isArray(obj) ? [...obj] : { ...obj };
    copy[key] = rest.length ? setIn(obj?.[key] ?? {}, rest, value) : value;
    return copy;
}

// DMG 2014 encounter multipliers by creature count; small parties step up a band, large ones step down.
const MULTIPLIER_STEPS = [0.5, 1, 1.5, 2, 2.5, 3, 4, 5];
function encounterMultiplier(count, players) {
    let i = count <= 1 ? 1 : count === 2 ? 2 : count <= 6 ? 3 : count <= 10 ? 4 : count <= 14 ? 5 : 6;
    if (players < 3) i += 1;
    else if (players >= 6) i -= 1;
    return MULTIPLIER_STEPS[Math.max(0, Math.min(MULTIPLIER_STEPS.length - 1, i))];
}
// The band the roster lands in once the multiplier is applied, or null when there is nothing to judge.
function playsAs(eb, form) {
    const groups = eb?.monsters ?? [];
    const count = groups.reduce((n, m) => n + (m.quantity || 1), 0);
    if (!count || !form) return null;
    const players = form.playerCount || 1;
    const lvl = Math.min(20, Math.max(1, form.partyLevel || 1));
    const mult = encounterMultiplier(count, players);
    const adjusted = Math.round(rosterXp(eb) * mult);
    const band = [...DIFFICULTIES].reverse().find(d => adjusted >= XP_THRESHOLDS[lvl][d.toLowerCase()] * players) ?? "Trivial";
    return { band, mult, count, adjusted };
}
// Groups the rewrite didn't keep, or that changed since; any of these means the roster is worth rewriting around.
const rosterNeedsRewrite = eb => !!eb && (!!eb.rosterMismatch || (eb.monsters ?? []).some(m => m.swappedFrom || m.nameMismatch || m.resized));
const rosterMisses = eb => (eb?.monsters ?? []).filter(m => m.nameMismatch).length + (eb?.rosterMismatch ? 1 : 0);

const rosterXp = eb => (eb?.monsters ?? []).reduce((sum, m) => sum + (m.xpEach || 0) * (m.quantity || 1), 0);

function loadSaved() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return null;
        const saved = JSON.parse(raw);
        return {
            form: { ...DEFAULT_FORM, ...(saved.form || {}) },
            result: saved.result?.data ? saved.result : null,
            history: Array.isArray(saved.history) ? trimHistory(saved.history.filter(h => h?.data)) : [],
        };
    } catch {
        return null;
    }
}

// One line for the folded form: the settings that shape the session most.
function settingsSummary(f) {
    return [
        `${f.playerCount} ${f.playerCount === 1 ? "player" : "players"}`, `Level ${f.partyLevel}`, f.difficulty, f.environment, f.theme, f.tone,
        f.villainType && f.villainType !== "None" && f.villainType,
    ].filter(Boolean).join(" · ");
}

const titleOf = r => r?.data?.sessionOutline?.title || "Untitled session";

// Which generation settings differ between the form and the snapshot that produced the session.
const normSetting = v => (Array.isArray(v) ? [...v].sort().join("|") : String(v ?? "").trim());
function changedSettings(current, used) {
    if (!used) return [];
    return Object.keys(SETTING_LABELS).filter(k => normSetting(current[k]) !== normSetting(used[k])).map(k => SETTING_LABELS[k]);
}

function joinList(items) {
    try { return new Intl.ListFormat("en", { type: "conjunction" }).format(items); } catch { return items.join(", "); }
}

function fmtWhen(iso) {
    try { return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso)); } catch { return ""; }
}

// "just now", "4 minutes ago", "yesterday"; past a week, the date itself.
function fmtAgo(iso) {
    const secs = (Date.now() - new Date(iso).getTime()) / 1000;
    if (!Number.isFinite(secs)) return "";
    if (secs < 45) return "just now";
    if (secs > 7 * 86400) return fmtWhen(iso);
    const [value, unit] = secs < 3600 ? [secs / 60, "minute"] : secs < 86400 ? [secs / 3600, "hour"] : [secs / 86400, "day"];
    try { return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(-Math.max(1, Math.round(value)), unit); } catch { return fmtWhen(iso); }
}

const encounterOf = r => r?.data?.encounterBuilder?.title?.trim() || "";
function hookOpening(r, words = 8) {
    const all = (r?.data?.sessionOutline?.hook || "").trim().split(/\s+/).filter(Boolean);
    if (!all.length) return "";
    const head = all.slice(0, words).join(" ");
    return all.length > words ? head.replace(/[,;:.!?]+$/, "") + "…" : head;
}

// What tells version r apart from the other versions that carry the same session title: its encounter
// if no twin shares it, else its hook, else both together. Returns the parts to show, or null.
function versionDetail(r, others) {
    const twins = others.filter(o => o && o !== r && titleOf(o) === titleOf(r));
    if (!twins.length) return null;
    const pick = { encounter: o => encounterOf(o), hook: o => hookOpening(o, 40) };
    const options = [["encounter"], ["hook"], ["encounter", "hook"]];
    const key = (o, kinds) => kinds.map(k => pick[k](o)).join("\n");
    const kinds = options.find(ks => ks.every(k => pick[k](r)) && twins.every(o => key(o, ks) !== key(r, ks)));
    return kinds ? kinds.map(k => ({ kind: k, text: k === "hook" ? hookOpening(r) : encounterOf(r) })) : null;
}

// The session's name as the undo/swap notice says it, made unambiguous against the one it replaced.
function versionName(r, other) {
    const parts = versionDetail(r, [other]) ?? [];
    const enc = parts.find(d => d.kind === "encounter"), hook = parts.find(d => d.kind === "hook");
    if (enc) return `“${titleOf(r)}” with the encounter “${enc.text}”`;
    if (hook) return `“${titleOf(r)}” with the hook that opens “${hook.text}”`;
    return `“${titleOf(r)}”`;
}

// Turns any failure from generate() into a title, a plain-language explanation and whether retrying makes sense.
function describeError(e) {
    if (e.kind === "parse") {
        return { title: "The session came back garbled", detail: "The generator's reply wasn't valid JSON. This happens occasionally; trying again usually works.", retry: true };
    }
    if (e.kind === "network" || (!e.serverMessage && [500, 502, 504].includes(e.status))) {
        return { title: "Couldn't reach the Session Forge server", detail: "Check your connection. If you run Session Forge yourself, make sure its server is running too.", retry: true };
    }
    if (e.status === 529 || e.status === 503) {
        return { title: "The AI service is busy", detail: "The AI service that writes sessions is overloaded right now. Wait a minute and try again.", retry: true };
    }
    if (e.status === 429) {
        return { title: "Generation limit reached", detail: e.serverMessage || "You've generated a lot of sessions recently. Wait a while and try again.", retry: false };
    }
    if (e.status === 401) {
        return { title: "The server isn't set up correctly", detail: "Its Anthropic API key is missing or invalid. Whoever runs this Session Forge needs to fix the key.", retry: false };
    }
    if (e.status === 400) {
        return { title: "Something in the form was rejected", detail: e.serverMessage || "Check the fields and try again.", retry: false };
    }
    return {
        title: e.status >= 500 ? "The Session Forge server hit an error" : "Generation failed",
        detail: e.serverMessage || e.message || "Something went wrong. Try again.", retry: true,
    };
}

// "Goblins" → "goblin", "Wolves" stays close enough to "wolf"'s prefix for an equality check to fail safely.
const singularName = name => String(name ?? "").toLowerCase().trim().replace(/(?<=\w)(es|s)$/, "");

// "Skeleton" → "Skeletons", "Dire Wolf" → "Dire Wolves", "Mummy" → "Mummies". Names that already read as a group stay.
const IRREGULAR_PLURALS = { wolf: "wolves", werewolf: "werewolves", dwarf: "dwarves", elf: "elves", thief: "thieves", mouse: "mice", merfolk: "merfolk", lizardfolk: "lizardfolk", sahuagin: "sahuagin" };
function pluralName(name) {
    const s = String(name ?? "").trim();
    if (!s || /[,(]|\b(swarm|pack|band|flock|of)\b/i.test(s)) return s;
    const words = s.split(" ");
    const last = words.pop();
    const irregular = IRREGULAR_PLURALS[last.toLowerCase()];
    const plural = irregular ? (last[0] === last[0].toUpperCase() ? irregular[0].toUpperCase() + irregular.slice(1) : irregular)
        : /(s|x|z|ch|sh)$/i.test(last) ? last + "es"
        : /[^aeiou]y$/i.test(last) ? last.slice(0, -1) + "ies"
        : last + "s";
    return [...words, plural].join(" ");
}
// True when two names are the same creature, singular or plural ("Wolf" / "Wolves", "Goblin" / "Goblins").
function sameCreature(a, b) {
    const x = String(a ?? "").trim().toLowerCase(), y = String(b ?? "").trim().toLowerCase();
    if (!x || !y) return false;
    return x === y || singularName(x) === singularName(y) || pluralName(x).toLowerCase() === y || pluralName(y).toLowerCase() === x;
}

const acOf = m => (Array.isArray(m?.armor_class) ? m.armor_class[0]?.value : m?.armor_class);
// "30 ft., fly 60 ft." from the SRD's speed object; flags like hover: true are left out.
const fmtSpeed = sp => Object.entries(sp || {}).filter(([, v]) => typeof v === "string").map(([k, v]) => (k === "walk" ? v : `${k} ${v}${k === "fly" && sp.hover ? " (hover)" : ""}`)).join(", ");

function findMonsterDetails(monsterDetails, name) {
    if (!monsterDetails?.length || !name) return null;
    const n = name.toLowerCase().trim();
    // Only the last word is treated as a possible plural ("Goblins" → "goblin"), never a mid-name "s".
    const singular = n.replace(/(?<=\w)(es|s)$/, "");
    const names = monsterDetails.map(m => m.name.toLowerCase());
    const exact = names.findIndex(mn => mn === n || mn === singular || mn === n.replace(/s$/, ""));
    if (exact >= 0) return monsterDetails[exact];
    const partial = names.findIndex(mn => n.includes(mn) || mn.includes(singular));
    return partial >= 0 ? monsterDetails[partial] : null;
}

const abilityMod = score => Math.floor((score - 10) / 2);
const fmtMod = m => (m >= 0 ? `+${m}` : `${m}`);
const fmtCR = cr => ({ 0.125: "1/8", 0.25: "1/4", 0.5: "1/2" })[cr] ?? cr;
const prefersReducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

// ─── Icons (one stroke family, drawn rather than emoji) ──────────────────────
function Icon({ children, size = 18, label }) {
    return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"
            strokeLinecap="round" strokeLinejoin="round" aria-hidden={label ? undefined : "true"} role={label ? "img" : undefined}
            aria-label={label} focusable="false" className="sf-icon">
            {children}
        </svg>
    );
}
const SwordsIcon = p => <Icon {...p}><polyline points="14.5 17.5 3 6 3 3 6 3 17.5 14.5" /><line x1="13" y1="19" x2="19" y2="13" /><line x1="16" y1="16" x2="20" y2="20" /><line x1="19" y1="21" x2="21" y2="19" /><polyline points="14.5 6.5 18 3 21 3 21 6 17.5 9.5" /><line x1="5" y1="14" x2="9" y2="18" /><line x1="7" y1="17" x2="4" y2="20" /><line x1="3" y1="19" x2="5" y2="21" /></Icon>;
const PrinterIcon = p => <Icon {...p}><polyline points="6 9 6 2 18 2 18 9" /><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" /><rect x="6" y="14" width="12" height="8" /></Icon>;
const CopyIcon = p => <Icon {...p}><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></Icon>;
const CheckIcon = p => <Icon {...p}><polyline points="20 6 9 17 4 12" /></Icon>;
const LockIcon = p => <Icon {...p}><rect x="3" y="11" width="18" height="11" rx="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" /></Icon>;
const RerollIcon = p => <Icon {...p}><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /><path d="M3 3v5h5" /></Icon>;
const ChevronIcon = p => <Icon {...p}><polyline points="6 9 12 15 18 9" /></Icon>;
const PencilIcon = p => <Icon {...p}><path d="M12 20h9" /><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" /></Icon>;
const SwapIcon = p => <Icon {...p}><polyline points="17 1 21 5 17 9" /><path d="M3 11V9a4 4 0 0 1 4-4h14" /><polyline points="7 23 3 19 7 15" /><path d="M21 13v2a4 4 0 0 1-4 4H3" /></Icon>;
const InfoIcon = p => <Icon {...p}><circle cx="12" cy="12" r="10" /><line x1="12" y1="16" x2="12" y2="11" /><line x1="12" y1="8" x2="12.01" y2="8" /></Icon>;
const AlertIcon = p => <Icon {...p}><circle cx="12" cy="12" r="10" /><line x1="12" y1="8" x2="12" y2="12" /><line x1="12" y1="16" x2="12.01" y2="16" /></Icon>;

// ─── Form controls ────────────────────────────────────────────────────────────
function Stepper({ id, label, value, onChange, min = 1, max = 20, hint }) {
    return (
        <div className="sf-field" role="group" aria-labelledby={`${id}-label`}>
            <div id={`${id}-label`} className="sf-label">{label}</div>
            <div className="sf-stepper-row">
                <button type="button" className="sf-stepper" aria-label={`Decrease ${label.toLowerCase()}`}
                    disabled={value <= min} onClick={() => onChange(Math.max(min, value - 1))}>−</button>
                <output className="sf-stepper-value" aria-live="polite" aria-labelledby={`${id}-label`}>{value}</output>
                <button type="button" className="sf-stepper" aria-label={`Increase ${label.toLowerCase()}`}
                    disabled={value >= max} onClick={() => onChange(Math.min(max, value + 1))}>+</button>
            </div>
            {hint && <div className="sf-hint">{hint}</div>}
        </div>
    );
}

// Native checkboxes/radios styled as chips: keyboard and screen-reader support come for free.
function ChipGroup({ legend, hint, type, name, options, isOn, onToggle }) {
    return (
        <fieldset className="sf-field">
            <legend className="sf-label">{legend}{hint && <span className="sf-label-hint"> {hint}</span>}</legend>
            <div className={`sf-checks sf-checks-${type}`}>
                {options.map(o => (
                    <label key={o} className="sf-check">
                        <input type={type} name={name} value={o} checked={isOn(o)} onChange={() => onToggle(o)} />
                        <span>{o}</span>
                    </label>
                ))}
            </div>
        </fieldset>
    );
}

function DifficultyPicker({ value, onChange, form }) {
    return (
        <fieldset className="sf-field">
            <legend className="sf-label">Encounter difficulty</legend>
            <div className="sf-diffs">
                {DIFFICULTIES.map((d, rank) => {
                    const xp = computeXpBudget(form.partyLevel, d, form.playerCount);
                    return (
                        <label key={d} className="sf-diff">
                            <input type="radio" name="difficulty" value={d} checked={value === d} onChange={() => onChange(d)} />
                            {/* Pips rise with the difficulty, so the scale reads without relying on colour. */}
                            <span className="sf-diff-pips" aria-hidden="true">
                                {DIFFICULTIES.map((_, i) => <i key={i} className={i <= rank ? "is-on" : undefined} />)}
                            </span>
                            <span className="sf-diff-name">{d}</span>
                            <span className="sf-diff-xp">{xp.toLocaleString()} XP</span>
                        </label>
                    );
                })}
            </div>
            <details className="sf-explain">
                <summary>How is the XP budget worked out?</summary>
                <p>
                    Each difficulty has a per-character XP threshold for the party's level, taken from the 2014 Dungeon Master's Guide.
                    Session Forge multiplies it by the number of players. Many weak monsters play harder than their XP suggests, so
                    the encounter also shows what it plays as once the DMG's group-size multiplier is applied.
                </p>
            </details>
        </fieldset>
    );
}

function SelectField({ id, label, value, options, onChange }) {
    return (
        <div className="sf-field">
            <label className="sf-label" htmlFor={id}>{label}</label>
            <select id={id} className="sf-input" value={value} onChange={e => onChange(e.target.value)}>
                {options.map(o => <option key={o}>{o}</option>)}
            </select>
        </div>
    );
}

function TextField({ id, label, hint, value, onChange, rows, placeholder }) {
    return (
        <div className="sf-field">
            <label className="sf-label" htmlFor={id}>{label}{hint && <span className="sf-label-hint"> {hint}</span>}</label>
            <textarea id={id} className="sf-input" rows={rows} maxLength={MAX_TEXT_LENGTH}
                placeholder={placeholder} value={value} onChange={e => onChange(e.target.value)} />
            {value.length > MAX_TEXT_LENGTH * 0.8 && (
                <div className="sf-hint">{MAX_TEXT_LENGTH - value.length} characters left</div>
            )}
        </div>
    );
}

// ─── Result building blocks ───────────────────────────────────────────────────
function CopyButton({ text, label = "Copy" }) {
    const [copied, setCopied] = useState(false);
    useEffect(() => {
        if (!copied) return;
        const t = setTimeout(() => setCopied(false), 1800);
        return () => clearTimeout(t);
    }, [copied]);
    const copy = async () => {
        try { await navigator.clipboard.writeText(text); setCopied(true); } catch { /* clipboard blocked; nothing to undo */ }
    };
    return (
        <button type="button" className="sf-copy sf-no-print" onClick={copy}>
            {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
            <span aria-live="polite">{copied ? "Copied" : label}</span>
        </button>
    );
}

// Generated text that the DM can rewrite. In edit mode the text becomes a textarea in the same place and type,
// so what you edit is what prints. `edit` is { on, set(path, value) }; `prefix` is a run-in like "Key moment.".
function Ed({ edit, path, value, label, as: Tag = "p", className, prefix }) {
    if (!edit?.on) {
        if (!value && !prefix) return null;
        return <Tag className={className}>{prefix && <><span className="sf-runin">{prefix}</span> </>}{value}</Tag>;
    }
    return (
        <Tag className={`${className ?? ""} is-editing`.trim()}>
            {prefix && <span className="sf-runin">{prefix}</span>}
            <textarea className="sf-ed" aria-label={label} rows={1} maxLength={4000}
                placeholder="Empty, won't print" value={value ?? ""} onChange={e => edit.set(path, e.target.value)} />
        </Tag>
    );
}

function ReadAloud({ text, edit, path }) {
    if (!text && !edit?.on) return null;
    return (
        <aside className="sf-readaloud">
            <div className="sf-readaloud-head">
                <span className="sf-readaloud-label">Read aloud</span>
                {text && <CopyButton text={text} />}
            </div>
            <Ed edit={edit} path={path} value={text} label="Read-aloud text" />
        </aside>
    );
}

const MAX_GROUP_SIZE = 30;
const isGroupSize = raw => String(raw).trim() !== "" && Number.isInteger(Number(raw)) && Number(raw) >= 1 && Number(raw) <= MAX_GROUP_SIZE;
function QuantityField({ value, onCommit, label, onNote, noteId }) {
    const [draft, setDraft] = useState(null);
    const range = `Use a whole number from 1 to ${MAX_GROUP_SIZE}.`;
    return (
        <input type="number" inputMode="numeric" min={1} max={MAX_GROUP_SIZE} step={1} className="sf-ed sf-ed-num"
            aria-label={label} aria-describedby={noteId} aria-invalid={draft !== null && !isGroupSize(draft) ? true : undefined}
            value={draft ?? String(value)}
            onChange={e => {
                const v = e.target.value;
                setDraft(v);
                if (isGroupSize(v)) { onCommit(Number(v)); onNote(null); } else if (v.trim() !== "") onNote(range);
            }}
            onBlur={() => { if (draft !== null && !isGroupSize(draft)) onNote(`${range} Kept at ${value}.`); setDraft(null); }} />
    );
}

// Swap one creature group for another SRD monster. Defaults to other monsters at the group's CR; typing searches all.
function MonsterSwap({ group, onPick, disabled }) {
    const id = useId();
    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState("");
    const [atCR, setAtCR] = useState(null);
    const [all, setAll] = useState(null);
    const [attempt, setAttempt] = useState(0);
    const [picking, setPicking] = useState(null);
    const [pickError, setPickError] = useState(false);
    const [announce, setAnnounce] = useState("");
    const [info, setInfo] = useState({});
    const toggleRef = useRef(null);
    const cr = crToNum(group.cr);

    useEffect(() => {
        if (!open) return;
        let live = true;
        if (Number.isFinite(cr)) srdAtCR(cr).then(l => live && setAtCR(l), () => live && setAtCR("error"));
        srdList().then(l => live && setAll(l), () => live && setAll("error"));
        return () => { live = false; };
    }, [open, cr, attempt]);

    // The group's own creature is never offered back ("Goblin" for "Goblins" would be a swap to the same thing).
    const isSelf = m => sameCreature(m.name, group.name) || (group.statName && sameCreature(m.name, group.statName));
    const q = query.trim().toLowerCase();
    const source = q ? all : atCR;
    const options = Array.isArray(source)
        ? source.filter(m => !isSelf(m) && (!q || m.name.toLowerCase().includes(q))).slice(0, 12)
        : [];

    // Each visible option's CR, type, AC and HP, fetched once typing settles and cached for the pick.
    const optKey = options.map(o => o.index).join(",");
    useEffect(() => {
        if (!open || !optKey) return;
        let live = true;
        const t = setTimeout(() => optKey.split(",").forEach(ix =>
            srdDetail(ix).then(d => live && setInfo(s => (s[ix] ? s : { ...s, [ix]: d })), () => {})), 250);
        return () => { live = false; clearTimeout(t); };
    }, [open, optKey]);

    const close = () => {
        setOpen(false); setQuery(""); setPickError(false);
        requestAnimationFrame(() => toggleRef.current?.focus());
    };
    const retry = () => { setAtCR(null); setAll(null); setAttempt(a => a + 1); };

    const pick = async m => {
        setPicking(m.index); setPickError(false);
        try {
            const d = await srdDetail(m.index);
            const from = group.name;
            onPick(d);
            setAnnounce(`Swapped ${from} for ${d.name}. Its stat block is below.`);
            close();
        } catch {
            setPickError(true);
        } finally {
            setPicking(null);
        }
    };

    return (
        <div className="sf-swap sf-no-print">
            <button type="button" ref={toggleRef} className="sf-swap-toggle" aria-expanded={open} aria-controls={`${id}-panel`}
                onClick={() => (open ? close() : (setAnnounce(""), setOpen(true)))} disabled={disabled}>
                <SwapIcon size={15} />Swap monster
            </button>
            {/* Always mounted, so screen readers hear the swap when its text changes. */}
            <span className="sf-sr-only" aria-live="polite">{announce}</span>
            {open && (
                <div id={`${id}-panel`} className="sf-swap-panel" role="group" aria-label={`Swap ${group.name}`}
                    onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); close(); } }}>
                    <div className="sf-swap-head">
                        <label className="sf-label" htmlFor={`${id}-q`}>Find an SRD monster</label>
                        <button type="button" className="sf-swap-close" onClick={close}>Close</button>
                    </div>
                    <input id={`${id}-q`} type="search" className="sf-input" autoFocus autoComplete="off"
                        placeholder="Search by name, e.g. owlbear" value={query} onChange={e => setQuery(e.target.value)} />
                    <p className="sf-hint">
                        {q ? `SRD monsters matching “${query.trim()}”` : `Other CR ${group.cr} monsters in the SRD`}.
                        {" "}The quantity stays at {group.quantity || 1}.
                    </p>
                    {source === null && <p className="sf-swap-state">Loading the SRD list…</p>}
                    {source === "error" && (
                        <p className="sf-swap-state is-error" role="alert">
                            Couldn't reach the free 5e SRD API. Check your connection.{" "}
                            <button type="button" className="sf-link" onClick={retry}>Retry</button>
                        </p>
                    )}
                    {Array.isArray(source) && options.length === 0 && (
                        <p className="sf-swap-state">{q ? `No other SRD monster matches “${query.trim()}”.` : "No other SRD monsters at this CR. Search by name instead."}</p>
                    )}
                    {pickError && <p className="sf-swap-state is-error" role="alert">Couldn't load that stat block. Pick it again, or choose another.</p>}
                    {options.length > 0 && (
                        <ul className="sf-swap-list">
                            {options.map(m => (
                                <li key={m.index}>
                                    <button type="button" className="sf-swap-opt" onClick={() => pick(m)} disabled={!!picking}>
                                        <span className="sf-swap-name">{m.name}{picking === m.index && <span className="sf-swap-loading"> · loading…</span>}</span>
                                        <span className="sf-swap-stats">
                                            {info[m.index] ? `CR ${fmtCR(info[m.index].challenge_rating)} · ${info[m.index].type} · AC ${acOf(info[m.index])} · HP ${info[m.index].hit_points}` : "\u00a0"}
                                        </span>
                                    </button>
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            )}
        </div>
    );
}

function Section({ title, children, className = "" }) {
    return (
        <section className={`sf-section ${className}`}>
            <h3 className="sf-h3">{title}</h3>
            {children}
        </section>
    );
}

// ─── Output: Session Outline ──────────────────────────────────────────────────
function SessionTab({ data, edit }) {
    const so = data.sessionOutline;
    if (!so) return null;
    const P = (...path) => ["sessionOutline", ...path];
    return (
        <div className="sf-reveal">
            <section className="sf-hook">
                <h3 className="sf-h3">The hook</h3>
                <Ed edit={edit} path={P("hook")} value={so.hook} label="The hook" />
            </section>

            {so.acts?.map((act, i) => (
                <section key={i} className="sf-section sf-act">
                    <Ed as="h3" className="sf-h3" edit={edit} path={P("acts", i, "act")} value={act.act} label={`Act ${i + 1} heading`} />
                    <Ed className="sf-body" edit={edit} path={P("acts", i, "summary")} value={act.summary} label={`Act ${i + 1} summary`} />
                    <Ed className="sf-keymoment" prefix="Key moment." edit={edit} path={P("acts", i, "keyMoment")} value={act.keyMoment} label={`Act ${i + 1} key moment`} />
                    <ReadAloud text={act.readAloud} edit={edit} path={P("acts", i, "readAloud")} />
                </section>
            ))}

            {so.npcs?.length > 0 && (
                <Section title="Key NPCs">
                    <div className="sf-npcs">
                        {so.npcs.map((npc, i) => (
                            <article key={i} className="sf-npc">
                                <Ed as="h4" className="sf-h4" edit={edit} path={P("npcs", i, "name")} value={npc.name} label={`NPC ${i + 1} name`} />
                                <Ed as="div" className="sf-npc-role" edit={edit} path={P("npcs", i, "role")} value={npc.role} label={`${npc.name} role`} />
                                <Ed className="sf-body" edit={edit} path={P("npcs", i, "personality")} value={npc.personality} label={`${npc.name} personality`} />
                                {(npc.secret || edit?.on) && (
                                    <div className="sf-secret">
                                        <LockIcon size={14} />
                                        <Ed as="span" prefix="Secret." edit={edit} path={P("npcs", i, "secret")} value={npc.secret} label={`${npc.name} secret`} />
                                    </div>
                                )}
                            </article>
                        ))}
                    </div>
                </Section>
            )}

            <div className="sf-split">
                {(so.plotTwist || edit?.on) && <Section title="Plot twist"><Ed className="sf-body" edit={edit} path={P("plotTwist")} value={so.plotTwist} label="Plot twist" /></Section>}
                {(so.reward || edit?.on) && <Section title="Reward"><Ed className="sf-body" edit={edit} path={P("reward")} value={so.reward} label="Reward" /></Section>}
            </div>
        </div>
    );
}

// ─── Stat Block (classic 5e layout) ───────────────────────────────────────────
function TaperedRule() {
    return (
        <svg className="sf-sb-rule" viewBox="0 0 400 5" preserveAspectRatio="none" aria-hidden="true" focusable="false">
            <polygon points="0,0 400,2.5 0,5" />
        </svg>
    );
}

function SBLine({ label, children }) {
    return <div className="sf-sb-line"><strong>{label}</strong> {children}</div>;
}

function SBActions({ title, list }) {
    if (!list?.length) return null;
    return (
        <>
            {title && <h5 className="sf-sb-actions">{title}</h5>}
            {list.map((a, i) => (
                <p key={i} className="sf-sb-trait"><strong><em>{a.name}.</em></strong> {a.desc}</p>
            ))}
        </>
    );
}

function StatBlock({ monster }) {
    if (!monster) return null;
    const ac = Array.isArray(monster.armor_class)
        ? monster.armor_class.map(a => `${a.value}${a.type ? ` (${a.type})` : ""}`).join(", ")
        : monster.armor_class;
    const speed = fmtSpeed(monster.speed);
    const abilities = [
        ["STR", monster.strength], ["DEX", monster.dexterity], ["CON", monster.constitution],
        ["INT", monster.intelligence], ["WIS", monster.wisdom], ["CHA", monster.charisma],
    ];
    const saves = monster.proficiencies?.filter(p => p.proficiency.name.startsWith("Saving Throw:")) || [];
    const skills = monster.proficiencies?.filter(p => p.proficiency.name.startsWith("Skill:")) || [];
    const senses = monster.senses
        ? Object.entries(monster.senses).map(([k, v]) => `${k.replace(/_/g, " ")} ${v}`).join(", ")
        : "";

    return (
        <div className="sf-statblock">
            <h5 className="sf-sb-name">{monster.name}</h5>
            <div className="sf-sb-type">
                {monster.size} {monster.type}{monster.subtype ? ` (${monster.subtype})` : ""}, {monster.alignment}
            </div>
            <TaperedRule />
            <SBLine label="Armor Class">{ac}</SBLine>
            <SBLine label="Hit Points">{monster.hit_points}{monster.hit_dice ? ` (${monster.hit_dice})` : ""}</SBLine>
            <SBLine label="Speed">{speed}</SBLine>
            <TaperedRule />
            <dl className="sf-sb-abilities">
                {abilities.map(([k, v]) => (
                    <div key={k}>
                        <dt>{k}</dt>
                        <dd>{v} ({fmtMod(abilityMod(v))})</dd>
                    </div>
                ))}
            </dl>
            <TaperedRule />
            {saves.length > 0 && <SBLine label="Saving Throws">{saves.map(p => `${p.proficiency.name.replace("Saving Throw: ", "")} ${fmtMod(p.value)}`).join(", ")}</SBLine>}
            {skills.length > 0 && <SBLine label="Skills">{skills.map(p => `${p.proficiency.name.replace("Skill: ", "")} ${fmtMod(p.value)}`).join(", ")}</SBLine>}
            {monster.damage_vulnerabilities?.length > 0 && <SBLine label="Damage Vulnerabilities">{monster.damage_vulnerabilities.join(", ")}</SBLine>}
            {monster.damage_resistances?.length > 0 && <SBLine label="Damage Resistances">{monster.damage_resistances.join(", ")}</SBLine>}
            {monster.damage_immunities?.length > 0 && <SBLine label="Damage Immunities">{monster.damage_immunities.join(", ")}</SBLine>}
            {monster.condition_immunities?.length > 0 && <SBLine label="Condition Immunities">{monster.condition_immunities.map(c => c.name).join(", ")}</SBLine>}
            {senses && <SBLine label="Senses">{senses}</SBLine>}
            {monster.languages && <SBLine label="Languages">{monster.languages}</SBLine>}
            <SBLine label="Challenge">{fmtCR(monster.challenge_rating)} ({monster.xp?.toLocaleString()} XP)</SBLine>
            {monster.special_abilities?.length > 0 && <><TaperedRule /><SBActions list={monster.special_abilities} /></>}
            <SBActions title="Actions" list={monster.actions} />
            <SBActions title="Legendary Actions" list={monster.legendary_actions} />
        </div>
    );
}

// ─── Output: Encounter Builder ────────────────────────────────────────────────
function EncounterTab({ data, form, monsterDetails, monstersUnavailable, edit, onSwap, onGroupEdit, busy }) {
    const uid = useId();
    // Stat blocks start folded: the group header carries AC, HP and speed. Print always shows them all.
    const [sbOpen, setSbOpen] = useState(() => new Set());
    const [qtyNote, setQtyNote] = useState({});
    const eb = data.encounterBuilder;
    if (!eb) return null;
    const showSB = (i, on) => setSbOpen(s => { const n = new Set(s); (on ?? !n.has(i)) ? n.add(i) : n.delete(i); return n; });
    const E = (...path) => ["encounterBuilder", ...path];
    const roster = rosterXp(eb);
    const plays = playsAs(eb, form);
    return (
        <div className="sf-reveal">
            <Ed as="h3" className="sf-encounter-title" edit={edit} path={E("title")} value={eb.title} label="Encounter title" />
            <dl className="sf-facts">
                <div><dt>XP budget</dt><dd>{eb.totalXp?.toLocaleString()} XP</dd></div>
                <div><dt>Roster XP</dt><dd>{roster.toLocaleString()} XP{eb.totalXp > 0 && roster > eb.totalXp * 1.25 && <span className="sf-facts-note">over budget</span>}{eb.totalXp > 0 && roster < eb.totalXp * 0.75 && <span className="sf-facts-note">under budget</span>}</dd></div>
                <div><dt>Difficulty</dt><dd style={{ color: DIFF_COLORS[form.difficulty] }}>{form.difficulty}</dd></div>
                {plays && (
                    <div>
                        <dt>Plays as</dt>
                        <dd style={{ color: DIFF_COLORS[plays.band] ?? "var(--ink-2)" }}>
                            {plays.band}
                            <span className={"sf-facts-note" + (plays.band === form.difficulty ? " is-quiet" : "")}>
                                {plays.count} {plays.count === 1 ? "creature" : "creatures"} ×{plays.mult} = {plays.adjusted.toLocaleString()} XP
                            </span>
                        </dd>
                    </div>
                )}
            </dl>

            <Section title="Setup">
                <Ed className="sf-body" edit={edit} path={E("setup")} value={eb.setup} label="Encounter setup" />
                <ReadAloud text={eb.readAloud} edit={edit} path={E("readAloud")} />
            </Section>

            <Section title="Combat roster">
                {eb.rosterMismatch && (
                    <p className="sf-notice sf-no-print" role="note">
                        <AlertIcon size={16} />
                        <span>You chose {eb.rosterMismatch.sent} creature groups, but the rewrite came back with {eb.rosterMismatch.got}. Use Rewrite encounter around these monsters above to try again, or Undo to get your roster back.</span>
                    </p>
                )}
                {monstersUnavailable && (
                    <p className="sf-notice" role="note">
                        <AlertIcon size={16} />
                        <span>The free 5e SRD monster API couldn't be reached, so these creatures were written without official stat blocks. Use stat blocks from your own books, or re-roll the encounter to try again.</span>
                    </p>
                )}
                <div className="sf-roster">
                    {eb.monsters?.map((m, i) => {
                        const details = findMonsterDetails(monsterDetails, m.statName ?? m.name);
                        const reskinned = details && !sameCreature(details.name, m.name);
                        const speed = details && fmtSpeed(details.speed);
                        const sbId = `${uid}-sb-${i}`, noteId = `${uid}-qty-${i}`;
                        return (
                            <article key={i} className="sf-monster">
                                <header className="sf-monster-head">
                                    {edit?.on ? (
                                        <h4 className="sf-h4 sf-group-edit">
                                            <QuantityField value={m.quantity || 1} label={`${m.name} quantity`} noteId={noteId}
                                                onCommit={n => onGroupEdit(i, { quantity: n })} onNote={msg => setQtyNote(o => ({ ...o, [i]: msg }))} />
                                            <span className="sf-group-times" aria-hidden="true">×</span>
                                            <textarea className="sf-ed" rows={1} maxLength={60} aria-label={`Creature group ${i + 1} name`}
                                                placeholder={details?.name ?? "Creature name"} value={m.name}
                                                onChange={e => onGroupEdit(i, { name: e.target.value })} />
                                        </h4>
                                    ) : (
                                        <h4 className="sf-h4">{m.quantity > 1 ? `${m.quantity} × ` : ""}{m.name}</h4>
                                    )}
                                    <div className="sf-monster-meta">
                                        <span>CR {Number.isFinite(crToNum(m.cr)) ? fmtCR(crToNum(m.cr)) : m.cr}</span>
                                        <span>{m.role}</span>
                                        <span>{((m.xpEach || 0) * (m.quantity || 1)).toLocaleString()} XP</span>
                                    </div>
                                </header>
                                {edit?.on && <p id={noteId} className="sf-field-msg" role="status">{qtyNote[i] ?? ""}</p>}
                                {details && (
                                    <dl className="sf-quick">
                                        <div><dt>AC</dt><dd>{acOf(details)}</dd></div>
                                        <div><dt>HP</dt><dd>{details.hit_points}{details.hit_dice && <span className="sf-quick-sub"> ({details.hit_dice})</span>}</dd></div>
                                        {speed && <div><dt>Speed</dt><dd>{speed}</dd></div>}
                                    </dl>
                                )}
                                {m.nameMismatch && (
                                    <p className="sf-notice sf-no-print" role="note">
                                        <AlertIcon size={16} />
                                        <span>
                                            You chose {m.nameMismatch} here, but the rewrite called them {m.name || "something else"}
                                            {details ? `; they still use ${details.name} stats` : ""}. Rename them in Edit text, or use Rewrite encounter around these monsters above to try again.
                                        </span>
                                    </p>
                                )}
                                {m.swappedFrom && (
                                    <p className="sf-swapped sf-no-print" role="status">
                                        <SwapIcon size={15} />
                                        <span>Swapped in for {m.swappedFrom}. The flavour and tactics below still describe the {m.swappedFrom} until you rewrite the encounter.</span>
                                    </p>
                                )}
                                <Ed className="sf-flavor" edit={edit} path={E("monsters", i, "flavor")} value={m.flavor} label={`${m.name} flavour`} />
                                <Ed className="sf-body" prefix="Tactics." edit={edit} path={E("monsters", i, "tactics")} value={m.tactics} label={`${m.name} tactics`} />
                                <div className="sf-monster-tools sf-no-print">
                                    {details && (
                                        <button type="button" className="sf-swap-toggle sf-sb-toggle" aria-expanded={sbOpen.has(i)} aria-controls={sbId} onClick={() => showSB(i)}>
                                            <ChevronIcon size={15} />{sbOpen.has(i) ? "Hide stat block" : "Show stat block"}
                                        </button>
                                    )}
                                    <MonsterSwap group={m} onPick={d => { onSwap(i, d); showSB(i, true); }} disabled={busy} />
                                </div>
                                {details
                                    ? (
                                        <div id={sbId} className={`sf-sb-wrap${sbOpen.has(i) ? "" : " is-folded"}`}>
                                            {reskinned && <p className="sf-uses-stats">Uses {details.name} stats</p>}
                                            <StatBlock monster={details} />
                                        </div>
                                    )
                                    : !monstersUnavailable && <p className="sf-hint sf-no-print">No SRD stat block was fetched for this creature. Swap it for an SRD monster to get one.</p>}
                            </article>
                        );
                    })}
                </div>
            </Section>

            {eb.terrainFeatures?.length > 0 && (
                <Section title="Terrain features">
                    <ul className="sf-list">{eb.terrainFeatures.map((f, i) => (
                        <Ed key={i} as="li" edit={edit} path={E("terrainFeatures", i)} value={f} label={`Terrain feature ${i + 1}`} />
                    ))}</ul>
                </Section>
            )}

            {eb.dmTips?.length > 0 && (
                <Section title="Running it">
                    <ul className="sf-list">{eb.dmTips.map((t, i) => (
                        <Ed key={i} as="li" edit={edit} path={E("dmTips", i)} value={t} label={`Running tip ${i + 1}`} />
                    ))}</ul>
                </Section>
            )}

            <div className="sf-split">
                {(eb.morale || edit?.on) && <Section title="Morale"><Ed className="sf-body" edit={edit} path={E("morale")} value={eb.morale} label="Morale" /></Section>}
                {(eb.aftermath || edit?.on) && <Section title="Aftermath"><Ed className="sf-body" edit={edit} path={E("aftermath")} value={eb.aftermath} label="Aftermath" /></Section>}
            </div>
        </div>
    );
}

// ─── Generation status ────────────────────────────────────────────────────────
const STAGES = [
    { id: "monsters", label: "Finding monsters in the 5e SRD" },
    { id: "writing", label: "Writing the session" },
];
// A re-roll only rewrites one half, so the writing stage names that half.
const stageLabel = (s, mode) => {
    if (s.id !== "writing") return s.label;
    return mode === "outline" ? "Writing the outline" : mode === "encounter" ? "Writing the encounter"
        : mode === "rewrite" ? "Writing the encounter around your monsters" : s.label;
};

// One-line progress for the forge bar, e.g. "Step 1 of 2 · Finding monsters in the 5e SRD".
// A rewrite keeps the DM's roster, so it skips the SRD step; so does an outline re-roll.
const stagesFor = mode => (mode === "outline" || mode === "rewrite" ? STAGES.slice(1) : STAGES);
const MODE_TITLE = { outline: "Re-rolling the outline", encounter: "Re-rolling the encounter", rewrite: "Rewriting the encounter" };

function progressLabel(mode, stage) {
    const stages = stagesFor(mode);
    const i = Math.max(0, stages.findIndex(s => s.id === stage));
    const prefix = MODE_TITLE[mode] ?? `Step ${i + 1} of ${stages.length}`;
    return `${prefix} · ${stageLabel(stages[i], mode)}`;
}

function GenerationStatus({ mode, stage, elapsed, hasResult }) {
    const what = MODE_TITLE[mode] ?? "Forging your session";
    const stages = stagesFor(mode);
    const activeIdx = stages.findIndex(s => s.id === stage);
    return (
        <div className="sf-status sf-no-print" role="status" aria-live="polite">
            <div className="sf-status-head">
                <span className="sf-status-title">{what}…</span>
                <span className="sf-status-time">{elapsed}s</span>
            </div>
            <ol className="sf-stages">
                {stages.map((s, i) => (
                    <li key={s.id} className={i < activeIdx ? "is-done" : i === activeIdx ? "is-active" : ""}>
                        <span className="sf-stage-mark" aria-hidden="true">{i < activeIdx ? <CheckIcon size={14} /> : null}</span>
                        {stageLabel(s, mode)}
                    </li>
                ))}
            </ol>
            <p className="sf-hint">
                {hasResult
                    ? "This can take a minute. The current session stays on screen until the new one is ready."
                    : "Writing a full session can take a minute."}
            </p>
        </div>
    );
}

// Sessions replaced by a forge, re-roll or clear. Opening one swaps it with the session on screen.
function HistoryList({ items, current, onRestore, onRemove, busy, defaultOpen, id }) {
    // With an id, the list is a panel opened by a toggle elsewhere; otherwise it carries its own disclosure.
    const Wrap = id ? "div" : "details";
    // Removing is two clicks on the same button: "Remove", then "Remove for good".
    const [confirming, setConfirming] = useState(null);
    return (
        <Wrap id={id} className="sf-history sf-no-print" open={!id && defaultOpen ? true : undefined}>
            {!id && <summary>Earlier sessions ({items.length})</summary>}
            <p className="sf-hint">
                Opening one swaps it with the session on screen, so nothing is lost. The last {MAX_HISTORY} are kept in this browser; sessions you edited stay until you remove them.
            </p>
            <ul>
                {items.map((h, i) => {
                    // A title shared with the session on screen or another entry needs its encounter or hook to tell it apart.
                    const detail = versionDetail(h, [current, ...items]);
                    return (
                        <li key={`${h.savedAt}-${i}`} className="sf-history-row">
                            <button type="button" className="sf-history-item" onClick={() => onRestore(i)} disabled={busy}>
                                <span className="sf-history-title">{titleOf(h)}</span>
                                {detail?.map(d => (
                                    <span key={d.kind} className="sf-history-detail">
                                        {d.kind === "encounter" ? `Encounter: ${d.text}` : `Hook: “${d.text}”`}
                                    </span>
                                ))}
                                <span className="sf-history-meta">
                                    {[h.form?.difficulty, h.form?.environment, REPLACED_NOTE[h.replacedBy]].filter(Boolean).join(" · ")}
                                    {h.savedAt && <> · <time dateTime={h.savedAt} title={fmtWhen(h.savedAt)}>{fmtAgo(h.savedAt)}</time></>}
                                </span>
                                {h.edited && <span className="sf-history-pin"><PencilIcon size={13} />Edited, kept until you remove it</span>}
                            </button>
                            {h.edited && onRemove && (
                                <button type="button" className={`sf-history-remove${confirming === i ? " is-confirm" : ""}`} disabled={busy}
                                    aria-label={confirming === i ? `Remove “${titleOf(h)}” for good` : `Remove “${titleOf(h)}”`}
                                    onClick={() => { if (confirming === i) { setConfirming(null); onRemove(i); } else setConfirming(i); }}
                                    onBlur={() => setConfirming(c => (c === i ? null : c))}>
                                    {confirming === i ? "Remove for good" : "Remove"}
                                </button>
                            )}
                        </li>
                    );
                })}
            </ul>
        </Wrap>
    );
}

function ErrorPanel({ error, onRetry, busy, panelRef }) {
    return (
        <div ref={panelRef} className="sf-error sf-no-print" role="alert">
            <AlertIcon size={20} />
            <div>
                <div className="sf-error-title">{error.title}</div>
                <p>{error.detail}</p>
                {error.retry && (
                    <button type="button" className="sf-btn" onClick={onRetry} disabled={busy}>Try again</button>
                )}
            </div>
        </div>
    );
}

// ─── Main App ─────────────────────────────────────────────────────────────────
export default function SessionForge() {
    const [saved] = useState(loadSaved);
    const [form, setForm] = useState(saved?.form ?? DEFAULT_FORM);
    // result: { data, form, monsters, monstersUnavailable, savedAt } — the form snapshot that produced it.
    const [result, setResult] = useState(saved?.result ?? null);
    const [restored, setRestored] = useState(!!saved?.result);
    // Replaced sessions, newest first; each carries replacedBy ("all" | "outline" | "encounter" | "clear").
    const [history, setHistory] = useState(saved?.history ?? []);
    // The replacement that just happened, offered as a one-click undo: { kind, title }.
    const [undoable, setUndoable] = useState(null);
    const [tab, setTab] = useState("session");
    const [loading, setLoading] = useState(null); // null | "all" | "outline" | "encounter"
    const [stage, setStage] = useState(null);
    const [elapsed, setElapsed] = useState(0);
    const [error, setError] = useState(null);
    const [lastMode, setLastMode] = useState("all");
    const [lastOpts, setLastOpts] = useState({});
    // Edit mode turns the session's text into fields in place. Edits are saved with the session.
    const [editing, setEditing] = useState(false);
    // Once a session exists the form folds to a one-line summary; "Edit settings" opens it in place.
    const [settingsOpen, setSettingsOpen] = useState(!saved?.result);
    const [historyOpen, setHistoryOpen] = useState(false);
    const outputRef = useRef(null);
    const titleRef = useRef(null);
    const errorRef = useRef(null);
    const clearedRef = useRef(null);
    const rerollDoneRef = useRef(null);
    const tabRefs = { session: useRef(null), encounter: useRef(null) };
    const tabsRef = useRef(null);
    const rerollRefs = { outline: useRef(null), encounter: useRef(null) };

    // Persist the form, the current session and its history so a refresh or closed tab loses nothing.
    // If storage is full, drop the oldest history entries first; the current session is the last thing to go.
    useEffect(() => {
        for (let keep = history.length; keep >= 0; keep--) {
            try {
                localStorage.setItem(STORAGE_KEY, JSON.stringify({ form, result, history: history.slice(0, keep) }));
                return;
            } catch { /* quota exceeded or storage blocked; try with less history */ }
        }
    }, [form, result, history]);

    useEffect(() => {
        if (!loading) return;
        const started = Date.now();
        const t = setInterval(() => setElapsed(Math.round((Date.now() - started) / 1000)), 1000);
        return () => clearInterval(t);
    }, [loading]);

    const set = (k, v) => setForm(f => ({ ...f, [k]: v }));
    useEffect(() => {
        if (!editing) return;
        const leave = () => flushSync(() => setEditing(false));
        window.addEventListener("beforeprint", leave);
        return () => window.removeEventListener("beforeprint", leave);
    }, [editing]);
    const editText = (path, value) => setResult(r => (r ? { ...r, data: setIn(r.data, path, value), edited: true } : r));
    // Swapping keeps the group's quantity and role; its tactics stay until the encounter is rewritten around the roster.
    const editGroup = (i, change) => setResult(r => {
        const eb = r.data.encounterBuilder;
        const monsters = eb.monsters.map((g, j) => {
            if (j !== i) return g;
            const next = { ...g, ...change };
            if ("name" in change) {
                next.statName = g.statName ?? g.name;
                if (singularName(change.name) === singularName(next.statName)) delete next.statName;
                delete next.nameMismatch;
            }
            if ("quantity" in change && change.quantity !== (g.quantity || 1)) next.resized = true;
            return next;
        });
        return { ...r, data: { ...r.data, encounterBuilder: { ...eb, monsters } }, edited: true };
    });
    const swapMonster = (i, d) => setResult(r => {
        const eb = r.data.encounterBuilder;
        const old = eb.monsters[i];
        const from = old.swappedFrom ?? old.name;
        // A group of several reads as a plural ("4 × Skeletons"); statName keeps it linked to the SRD creature.
        const name = (old.quantity || 1) > 1 ? pluralName(d.name) : d.name;
        const group = { ...old, name, cr: String(fmtCR(d.challenge_rating)), xpEach: d.xp ?? old.xpEach, swappedFrom: from };
        delete group.statName; delete group.nameMismatch;
        if (name !== d.name) group.statName = d.name;
        if (sameCreature(from, d.name)) delete group.swappedFrom;
        const monsters = eb.monsters.map((m, j) => (j === i ? group : m));
        return { ...r, data: { ...r.data, encounterBuilder: { ...eb, monsters } }, monsters: [...(r.monsters ?? []).filter(m => m.index !== d.index), d], edited: true };
    });
    const toggleClass = cls => setForm(f => ({
        ...f,
        classes: f.classes.includes(cls) ? f.classes.filter(c => c !== cls) : [...f.classes, cls],
    }));

    const xpBudget = computeXpBudget(form.partyLevel, form.difficulty, form.playerCount);

    // mode "all" forges a fresh session from the current form. "outline" and "encounter" re-roll one half
    // using the settings that produced the current session, and keep the other half untouched.
    // opts.fixed (encounter only): write the encounter around the roster on screen, exactly as the DM arranged it.
    const generate = async (mode = "all", opts = {}) => {
        const useForm = mode === "all" || !result ? form : result.form;
        const fixed = mode === "encounter" && !!opts.fixed && !!result;
        setLastMode(mode); setLastOpts(opts);
        const kind = fixed ? "rewrite" : mode;
        setLoading(kind); setError(null); setUndoable(null); setElapsed(0); setEditing(false);
        try {
            let monsters = result?.monsters ?? [];
            let monstersUnavailable = result?.monstersUnavailable ?? false;
            let roster = null;
            if (fixed) {
                // Each group's stat block (when the SRD has one) plus its quantity, in roster order.
                roster = result.data.encounterBuilder.monsters.map(g => ({ g, d: findMonsterDetails(result.monsters, g.statName ?? g.name) }));
                monsters = [...new Set(roster.map(x => x.d).filter(Boolean))];
                monstersUnavailable = false;
            } else if (mode !== "outline" || !result) {
                setStage("monsters");
                const found = await fetchMonsters(computeXpBudget(useForm.partyLevel, useForm.difficulty, useForm.playerCount));
                monsters = found.monsters;
                monstersUnavailable = found.failed;
            }
            setStage("writing");
            // The server builds the prompt from these fields; only short monster summaries are sent.
            const monsterSummaries = roster
                ? roster.map(({ g, d }) => {
                    const name = (g.name || d?.name || "Creature").trim();
                    const reskin = d && !sameCreature(d.name, name) ? ` (${d.name} stats)` : "";
                    return { name: name.slice(0, 80 - reskin.length) + reskin, cr: d ? d.challenge_rating : crToNum(g.cr), hp: d?.hit_points, ac: acOf(d), quantity: g.quantity || 1 };
                })
                : monsters.map(m => ({ name: m.name, cr: m.challenge_rating, hp: m.hit_points, ac: acOf(m) }));

            let resp;
            try {
                resp = await fetch("/api/generate", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ form: useForm, monsters: monsterSummaries, ...(fixed && { fixedMonsters: true }) }),
                });
            } catch (netErr) {
                throw Object.assign(new Error(netErr.message), { kind: "network" });
            }
            if (!resp.ok) {
                const body = await resp.json().catch(() => ({}));
                throw Object.assign(new Error(body.error || `Server error ${resp.status}`), { status: resp.status, serverMessage: body.error });
            }
            const payload = await resp.json();
            const clean = (payload.text || "").replace(/```json|```/g, "").trim();
            let data;
            try { data = JSON.parse(clean); } catch { throw Object.assign(new Error("Malformed JSON"), { kind: "parse" }); }

            const savedAt = new Date().toISOString();
            // Every control that starts a generation is disabled while one runs, so `result` is still the session on screen.
            const prev = result;
            if (mode === "all" || !prev) {
                setResult({ data, form: useForm, monsters, monstersUnavailable, savedAt });
                setTab("session");
                setSettingsOpen(false);
                requestAnimationFrame(() => {
                    outputRef.current?.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
                    titleRef.current?.focus({ preventScroll: true });
                });
            } else if (mode === "outline") {
                setResult({ ...prev, data: { ...prev.data, sessionOutline: data.sessionOutline }, savedAt, edited: false });
                setTab("session");
            } else {
                let encounterBuilder = data.encounterBuilder;
                if (roster && Array.isArray(encounterBuilder?.monsters)) {
                    // The writer may echo "(Goblin stats)" or keep the reskinned name; either way, re-link each group to its stats.
                    const got = encounterBuilder.monsters.length;
                    encounterBuilder = {
                        ...encounterBuilder,
                        // The writer was told to keep the roster; if it didn't, say so rather than quietly accept it.
                        ...(got !== roster.length && { rosterMismatch: { sent: roster.length, got } }),
                        monsters: encounterBuilder.monsters.map((m, j) => {
                            const name = String(m.name ?? "").replace(/\s*\([^)]*\bstats\)\s*$/i, "");
                            const found = findMonsterDetails(monsters, name);
                            const src = found ?? roster[j]?.d;
                            const linked = found || !src ? {} : { statName: src.name };
                            // XP and CR come from the stat block the group uses, not from the writer's restatement of them.
                            const kept = roster[j]?.g;
                            const stats = src ? { xpEach: src.xp ?? m.xpEach, cr: String(fmtCR(src.challenge_rating)) }
                                : kept ? { xpEach: kept.xpEach ?? m.xpEach, cr: kept.cr ?? m.cr } : {};
                            const mismatch = kept && !sameCreature(name, kept.name) && !(src && sameCreature(name, src.name));
                            return { ...m, name, ...linked, ...stats, ...(mismatch && { nameMismatch: kept.name }) };
                        }),
                    };
                }
                setResult({ ...prev, data: { ...prev.data, encounterBuilder }, monsters, monstersUnavailable, savedAt, edited: false });
                setTab("encounter");
            }
            if (prev) {
                setHistory(h => trimHistory([{ ...prev, replacedBy: kind }, ...h]));
                setUndoable({ kind, name: versionName(prev, null) });
            }
            setRestored(false);
        } catch (e) {
            console.error(e);
            setError(describeError(e));
            // Bring the explanation to where the user is looking; the forge bar also carries a short version.
            requestAnimationFrame(() => errorRef.current?.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "nearest" }));
        } finally {
            setLoading(null);
            setStage(null);
        }
    };

    // Brings back history entry i; the session on screen takes its place in the history, so a swap never drops anything.
    const restoreHistory = (i, replacedBy = "swap") => {
        const target = history[i];
        if (!target) return;
        const next = { ...target };
        delete next.replacedBy;
        setHistory(h => {
            const rest = h.filter((_, j) => j !== i);
            return trimHistory(result ? [{ ...result, replacedBy }, ...rest] : rest);
        });
        setResult(next);
        if (!result) setSettingsOpen(false);
        // Undoing a re-roll confirms in that re-roll's bar with a Redo; redoing it shows the re-roll's own Undo again.
        // Anything else is a swap, confirmed at the top of the session with an Undo that swaps straight back.
        const rerollStep = {
            "undo-outline": "undone-outline", "undo-encounter": "undone-encounter", "undo-rewrite": "undone-rewrite",
            outline: "outline", encounter: "encounter", rewrite: "rewrite",
        }[replacedBy];
        if (!result) setUndoable(null);
        else if (rerollStep) setUndoable({ kind: rerollStep });
        else setUndoable({ kind: "swap", name: versionName(next, result) });
        setRestored(false);
        setError(null);
        setEditing(false);
        // The tab and scroll position are left alone. Focus stays with the re-roll bar for a re-roll step,
        // and moves to the title for a swap so the new session is announced.
        requestAnimationFrame(() => (rerollStep ? rerollDoneRef.current : titleRef.current)?.focus({ preventScroll: true }));
    };

    const clearSession = () => {
        setHistory(h => trimHistory([{ ...result, replacedBy: "clear" }, ...h]));
        setUndoable({ kind: "clear", name: versionName(result, null) });
        setResult(null);
        setRestored(false);
        setSettingsOpen(true);
        setHistoryOpen(false);
        setEditing(false);
        // The confirmation takes the settings strip's place at the top of the form; bring it into view and focus it
        // so it is seen and announced rather than landing below the reopened sheet.
        requestAnimationFrame(() => {
            clearedRef.current?.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "nearest" });
            clearedRef.current?.focus({ preventScroll: true });
        });
    };

    // Removing an entry would leave any Undo pointing at the wrong session, so the offer goes with it.
    const removeHistory = i => { setHistory(h => h.filter((_, j) => j !== i)); setUndoable(null); };

    const onTabKey = e => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        const next = tab === "session" ? "encounter" : "session";
        setTab(next);
        tabRefs[next].current?.focus();
    };

    const rf = result?.form;
    const busy = !!loading;
    const drift = changedSettings(form, rf);
    // With a session on screen and nothing changed, forging again is a secondary move: the button steps back so the
    // session leads. It returns to full weight while the settings are open or once they differ from the session's.
    const quietForge = !!result && !settingsOpen && drift.length === 0;
    // Every confirmation offers the same verb. A re-roll you undid offers Redo, its exact opposite.
    const misses = rosterMisses(result?.data?.encounterBuilder);
    const UNDO_COPY = {
        all: [`Forged a new session. ${undoable?.name} is saved under Earlier sessions.`, "Undo"],
        outline: ["Outline re-rolled.", "Undo"],
        encounter: ["Encounter re-rolled.", "Undo"],
        "undone-outline": ["Previous outline restored.", "Redo"],
        rewrite: [misses ? `Encounter rewritten, but ${misses === 1 ? "one change didn't" : `${misses} changes didn't`} follow your roster; see the notes below.` : "Encounter rewritten around your monsters.", "Undo"],
        "undone-rewrite": ["Encounter from before the rewrite restored.", "Redo"],
        "undone-encounter": ["Previous encounter restored.", "Redo"],
        swap: [`Now showing ${undoable?.name}. The version you were reading is under Earlier sessions.`, "Undo"],
    };
    // Top of each result panel: the re-roll for that half, what it keeps, and its own progress or error.
    const REROLL_COPY = {
        outline: ["Re-roll outline", "New hook, acts, NPCs and twist. The encounter stays."],
        encounter: ["Re-roll encounter", "New monsters and a new encounter. The outline stays."],
    };
    // Which jobs report in which panel's bar: a rewrite belongs to the encounter.
    const barKinds = {
        outline: ["outline", "undone-outline"],
        encounter: ["encounter", "undone-encounter", "rewrite", "undone-rewrite"],
    };
    const rerollBar = mode => (
        <div ref={rerollRefs[mode]} className="sf-reroll sf-no-print">
            <div className="sf-reroll-bar">
                <button type="button" className="sf-btn" onClick={() => generate(mode)} disabled={busy}>
                    <RerollIcon size={16} />{loading === mode ? "Re-rolling…" : REROLL_COPY[mode][0]}
                </button>
                <span className="sf-reroll-hint">{REROLL_COPY[mode][1]}</span>
            </div>
            {mode === "encounter" && rosterNeedsRewrite(result?.data?.encounterBuilder) && (
                <div className="sf-rewrite">
                    <button type="button" className="sf-btn is-accent" onClick={() => generate("encounter", { fixed: true })} disabled={busy}>
                        <SwapIcon size={16} />{loading === "rewrite" ? "Rewriting…" : "Rewrite encounter around these monsters"}
                    </button>
                    <span className="sf-reroll-hint">Keeps your monsters and quantities; writes new setup, tactics and read-aloud.</span>
                </div>
            )}
            {undoable && barKinds[mode].includes(undoable.kind) && (
                <p className="sf-reroll-done" role="status">
                    <CheckIcon size={15} />{UNDO_COPY[undoable.kind][0]}{" "}
                    <button type="button" ref={rerollDoneRef} className="sf-link" disabled={busy}
                        onClick={() => restoreHistory(0, undoable.kind.startsWith("undone-") ? undoable.kind.slice(7) : `undo-${undoable.kind}`)}>
                        {UNDO_COPY[undoable.kind][1]}
                    </button>
                </p>
            )}
            {barKinds[mode].includes(loading) && <GenerationStatus mode={loading} stage={stage} elapsed={elapsed} hasResult />}
            {error && !loading && !forgeError && lastMode === mode && (
                <ErrorPanel error={error} onRetry={() => generate(mode, lastOpts)} busy={busy} panelRef={errorRef} />
            )}
        </div>
    );
    // End of each panel. On a phone the outline runs to ~3,000px, so the re-roll and the other tab are offered again here.
    // Both bring the reader back to the top of the panel, where progress and the new content appear.
    const smooth = () => (prefersReducedMotion() ? "auto" : "smooth");
    const goToTab = id => {
        setTab(id);
        requestAnimationFrame(() => {
            tabsRef.current?.scrollIntoView({ behavior: smooth(), block: "start" });
            tabRefs[id].current?.focus({ preventScroll: true });
        });
    };
    const panelEnd = mode => {
        const other = mode === "outline" ? ["encounter", "Next: the encounter", true] : ["session", "Back to the outline", false];
        return (
            <div className="sf-panel-end sf-no-print">
                <div className="sf-panel-end-rule" aria-hidden="true" />
                <div className="sf-panel-end-row">
                    <button type="button" className="sf-btn" disabled={busy} onClick={() => {
                        rerollRefs[mode].current?.scrollIntoView({ behavior: smooth(), block: "center" });
                        generate(mode);
                    }}>
                        <RerollIcon size={16} />{REROLL_COPY[mode][0]}
                    </button>
                    <button type="button" className="sf-panel-next" onClick={() => goToTab(other[0])}>
                        {!other[2] && <span aria-hidden="true">←</span>}{other[1]}{other[2] && <span aria-hidden="true">→</span>}
                    </button>
                </div>
            </div>
        );
    };
    // A failed full forge: its panel sits below the form, so the sticky bar carries a short version too.
    const forgeError = error && !loading && (lastMode === "all" || !result) ? error : null;

    return (
        <div className="sf-app">
            <style>{STYLES}</style>

            {/* ── Header ── */}
            <header className="sf-header sf-no-print">
                <div className="sf-header-inner">
                    <SwordsIcon size={26} />
                    <div>
                        <h1 className="sf-h1">Session Forge</h1>
                        <div className="sf-header-sub">D&amp;D 5e session planner</div>
                    </div>
                    <div className="sf-tagline">Prep smarter. Play better.</div>
                </div>
            </header>

            <main className="sf-main">
                {/* ══ FORM ══ */}
                <form className="sf-form sf-no-print" onSubmit={e => { e.preventDefault(); generate("all"); }} aria-busy={busy}>
                    {undoable?.kind === "clear" && !result && (
                        <div ref={clearedRef} tabIndex={-1} className="sf-brief sf-cleared" role="status">
                            <span className="sf-brief-label">Cleared</span>
                            <span className="sf-brief-summary">
                                {undoable.name} is saved under Earlier sessions, at the end of this page.
                            </span>
                            <span className="sf-brief-actions">
                                <button type="button" className="sf-brief-toggle" onClick={() => restoreHistory(0)} disabled={busy}>
                                    Undo
                                </button>
                            </span>
                        </div>
                    )}
                    {result && (
                        <div className="sf-brief">
                            <span className="sf-brief-label">Settings</span>
                            <span className="sf-brief-summary">{settingsSummary(form)}</span>
                            <span className="sf-brief-actions">
                                {history.length > 0 && (
                                    <button type="button" className="sf-brief-toggle" aria-expanded={historyOpen} aria-controls="sf-history-panel"
                                        onClick={() => setHistoryOpen(o => !o)}>
                                        Earlier sessions ({history.length})<ChevronIcon size={16} />
                                    </button>
                                )}
                                <button type="button" className="sf-brief-toggle" aria-expanded={settingsOpen} aria-controls="sf-settings"
                                    onClick={() => setSettingsOpen(o => !o)}>
                                    {settingsOpen ? "Hide settings" : "Edit settings"}<ChevronIcon size={16} />
                                </button>
                            </span>
                        </div>
                    )}
                    {result && historyOpen && history.length > 0 && (
                        <HistoryList id="sf-history-panel" items={history} current={result} onRestore={restoreHistory} onRemove={removeHistory} busy={busy} />
                    )}
                    <div id="sf-settings" className="sf-sheet" hidden={!settingsOpen}>
                    <section className="sf-sheet-sec" aria-labelledby="party-h">
                        <h2 id="party-h" className="sf-h2"><span className="sf-num" aria-hidden="true">I</span>The party</h2>
                        <div className="sf-grid">
                            <Stepper id="players" label="Number of players" value={form.playerCount}
                                onChange={v => set("playerCount", v)} min={1} max={MAX_PLAYERS} />
                            <Stepper id="level" label="Average party level" value={form.partyLevel}
                                onChange={v => set("partyLevel", v)} min={1} max={20} hint={getTierLabel(form.partyLevel)} />
                        </div>
                        <ChipGroup legend="Classes in the party" hint="(optional, select all that apply)" type="checkbox" name="classes"
                            options={CLASSES} isOn={c => form.classes.includes(c)} onToggle={toggleClass} />
                    </section>

                    <section className="sf-sheet-sec" aria-labelledby="session-h">
                        <h2 id="session-h" className="sf-h2"><span className="sf-num" aria-hidden="true">II</span>The session</h2>
                        <DifficultyPicker value={form.difficulty} onChange={d => set("difficulty", d)} form={form} />
                        <div className="sf-grid sf-grid-3">
                            <SelectField id="environment" label="Environment" value={form.environment} options={ENVIRONMENTS} onChange={v => set("environment", v)} />
                            <SelectField id="theme" label="Theme" value={form.theme} options={THEMES} onChange={v => set("theme", v)} />
                            <SelectField id="villain" label="Antagonist" value={form.villainType} options={VILLAIN_TYPES} onChange={v => set("villainType", v)} />
                        </div>
                        <ChipGroup legend="Tone" type="radio" name="tone" options={TONES}
                            isOn={t => form.tone === t} onToggle={t => set("tone", t)} />
                    </section>

                    <section className="sf-sheet-sec" aria-labelledby="notes-h">
                        <h2 id="notes-h" className="sf-h2"><span className="sf-num" aria-hidden="true">III</span>Notes for the forge <span className="sf-label-hint">(optional)</span></h2>
                        <TextField id="abilities" label="Party abilities and context" value={form.specialAbilities} rows={2}
                            onChange={v => set("specialAbilities", v)}
                            placeholder="e.g. Party has a Paladin aura; one PC is secretly cursed; last session ended on a cliffhanger" />
                        <TextField id="notes" label="Campaign notes" hint="(plot threads, player preferences, world state)" value={form.notes} rows={3}
                            onChange={v => set("notes", v)}
                            placeholder="e.g. The party is hunting a cult; avoid undead, one player is uncomfortable; the villain is secretly a fallen paladin" />
                    </section>
                    </div>

                    {/* Right above the forge button: the settings no longer match the session on screen. */}
                    {result && drift.length > 0 && (
                        <p className="sf-drift" role="status">
                            <InfoIcon size={15} />
                            <span>
                                You've changed {drift.length > 3 ? `${drift.length} settings` : `the ${joinList(drift)}`} since this session was forged.
                                Re-rolls keep the session's original settings; forge a new session to use yours.
                            </span>
                        </p>
                    )}

                    <div className={`sf-forge-bar${quietForge ? " is-quiet" : ""}`}>
                        <button type="submit" className={`sf-gen${busy && loading !== "all" ? " is-waiting" : ""}`} disabled={busy}>
                            {loading === "all" ? <><span className="sf-spinner" aria-hidden="true" />Forging…</> : <><SwordsIcon size={20} />{result ? "Forge a new session" : "Forge this session"}</>}
                        </button>
                        {/* While generating, the bar mirrors the status panel so progress is visible wherever you are in the form.
                            The panel is the live region; this copy is hidden from screen readers to avoid double announcements. */}
                        {busy ? (
                            <p className="sf-forge-note is-busy" aria-hidden="true">
                                <span>{progressLabel(loading, stage)}</span>
                                <span className="sf-forge-time">{elapsed}s</span>
                            </p>
                        ) : forgeError ? (
                            <p className="sf-forge-note is-error" aria-hidden="true">
                                <AlertIcon size={14} />
                                <span>{forgeError.title}. Details below.</span>
                            </p>
                        ) : (!result || settingsOpen) && (
                            <p className="sf-forge-note">
                                {xpBudget.toLocaleString()} XP budget · {form.difficulty} · {form.playerCount} players at level {form.partyLevel}
                            </p>
                        )}
                    </div>
                    <p className="sf-about" hidden={!!result}>
                        You'll get a three-act outline with NPCs and read-aloud text, plus a ready-to-run encounter.
                        Monsters and stat blocks come from the free D&amp;D 5e SRD API; the writing is done by Claude on the Session Forge server.
                    </p>
                </form>

                {/* ══ STATUS ══ */}
                {loading && (loading === "all" || !result) && <GenerationStatus mode={loading} stage={stage} elapsed={elapsed} hasResult={!!result} />}
                {forgeError && <ErrorPanel error={forgeError} onRetry={() => generate(lastMode)} busy={busy} panelRef={errorRef} />}
                {!result && history.length > 0 && (
                    <HistoryList items={history} current={null} onRestore={restoreHistory} onRemove={removeHistory} busy={busy} defaultOpen />
                )}

                {/* ══ OUTPUT ══ */}
                {result && (
                    <article ref={outputRef} className="sf-output" aria-busy={busy} aria-labelledby="result-title">
                        {restored && (
                            <div className="sf-restored sf-no-print">
                                Restored your last session, saved <time dateTime={result.savedAt} title={fmtWhen(result.savedAt)}>{fmtAgo(result.savedAt)}</time>.{" "}
                                <button type="button" className="sf-link" onClick={clearSession}>Clear it</button>
                            </div>
                        )}
                        {(undoable?.kind === "all" || undoable?.kind === "swap") && (
                            <div className="sf-restored sf-no-print" role="status">
                                {UNDO_COPY[undoable.kind][0]}{" "}
                                <button type="button" className="sf-link" onClick={() => restoreHistory(0, undoable.kind)} disabled={busy}>
                                    {UNDO_COPY[undoable.kind][1]}
                                </button>
                            </div>
                        )}

                        <header className="sf-output-head">
                            {editing
                                ? <h2 id="result-title" ref={titleRef} tabIndex={-1} className="sf-title is-editing">
                                    <textarea className="sf-ed" aria-label="Session title" rows={1} maxLength={200}
                                        value={result.data.sessionOutline?.title ?? ""} onChange={e => editText(["sessionOutline", "title"], e.target.value)} />
                                </h2>
                                : <h2 id="result-title" ref={titleRef} tabIndex={-1} className="sf-title">{titleOf(result)}</h2>}
                            <div className="sf-title-rule" aria-hidden="true" />
                            <p className="sf-meta">
                                <span style={{ color: DIFF_COLORS[rf.difficulty] }}>{rf.difficulty}</span>
                                {[rf.environment, rf.theme, rf.tone, rf.villainType !== "None" && rf.villainType, `Level ${rf.partyLevel}`, `${rf.playerCount} players`]
                                    .filter(Boolean).map(x => <span key={x}>{x}</span>)}
                            </p>
                            <div className="sf-head-actions sf-no-print">
                                <button type="button" className={`sf-print-link${editing ? " is-on" : ""}`} aria-pressed={editing}
                                    onClick={() => setEditing(e => !e)} disabled={busy}>
                                    {editing ? <><CheckIcon size={15} />Done editing</> : <><PencilIcon size={15} />Edit text</>}
                                </button>
                                {/* Leave edit mode first so the page prints as text, not as fields. */}
                                <button type="button" className="sf-print-link" onClick={() => { setEditing(false); requestAnimationFrame(() => window.print()); }}>
                                    <PrinterIcon size={15} />Print or save PDF
                                </button>
                            </div>
                            {editing && (
                                <p className="sf-edit-hint sf-no-print" role="status">
                                    Click any text, creature name or number to change it. Edits save and print as you see them; if you re-roll, the edited version stays in Earlier sessions.
                                </p>
                            )}
                        </header>

                        <div ref={tabsRef} className="sf-tabs sf-no-print" role="tablist" aria-label="Session sections">
                            {[["session", "Session outline"], ["encounter", "Encounter"]].map(([id, label]) => (
                                <button key={id} ref={tabRefs[id]} type="button" role="tab" id={`tab-${id}`}
                                    aria-selected={tab === id} aria-controls={`panel-${id}`} tabIndex={tab === id ? 0 : -1}
                                    className="sf-tab" onClick={() => setTab(id)} onKeyDown={onTabKey}>
                                    {label}
                                </button>
                            ))}
                        </div>

                        <div role="tabpanel" id="panel-session" aria-labelledby="tab-session" tabIndex={0}
                            className={`sf-panel ${tab === "session" ? "" : "sf-tab-hidden"}`}>
                            {rerollBar("outline")}
                            <SessionTab key={result.savedAt + "s"} data={result.data} edit={{ on: editing, set: editText }} />
                            {panelEnd("outline")}
                        </div>
                        <div className="sf-page-break" />
                        <div role="tabpanel" id="panel-encounter" aria-labelledby="tab-encounter" tabIndex={0}
                            className={`sf-panel ${tab === "encounter" ? "" : "sf-tab-hidden"}`}>
                            {rerollBar("encounter")}
                            <EncounterTab key={result.savedAt + "e"} data={result.data} form={rf}
                                monsterDetails={result.monsters} monstersUnavailable={result.monstersUnavailable}
                                edit={{ on: editing, set: editText }} onSwap={swapMonster} onGroupEdit={editGroup} busy={busy} />
                            {panelEnd("encounter")}
                        </div>
                    </article>
                )}
            </main>
        </div>
    );
}

// ─── Styles ───────────────────────────────────────────────────────────────────
// Palette: parchment page, warm paper, iron-ink text, one oxblood accent, gold only for rules and ornament.
const STYLES = `
.sf-app {
  --page:#f0ece4; --paper:#fffcf6; --ink:#1a1d29; --ink-2:#4a4538; --ink-3:#655d4c;
  --line:#e5dfd3; --line-2:#cfc5b0; --accent:#8f2418; --accent-soft:#f6e9e3; --gold:#b8963e; --gold-text:#80621a;
  --sb-bg:#fbf1dd; --sb-red:#7a200d;
  --ease-out:cubic-bezier(0.16,1,0.3,1);
  min-height:100vh; background:var(--page); color:var(--ink);
  font-family:'Source Sans 3','Segoe UI',sans-serif; font-size:15px; line-height:1.6;
  overflow-wrap:break-word;
}
.sf-icon { flex:none; }

/* Header */
.sf-header { background:var(--ink); color:#fff; }
.sf-header-inner { max-width:880px; margin:0 auto; padding:18px 20px; display:flex; align-items:center; gap:14px; color:#c8a96e; }
.sf-h1 { font-family:'Cinzel',serif; font-size:22px; font-weight:700; letter-spacing:0.05em; color:#fff; line-height:1.2; }
.sf-header-sub { font-size:13px; color:#a9b4cf; }
.sf-tagline { margin-left:auto; font-family:'Cinzel',serif; font-size:13px; color:#c8a96e; letter-spacing:0.04em; }
@media (max-width:560px) { .sf-tagline { display:none; } }

.sf-main { max-width:880px; margin:0 auto; padding:28px 20px 72px; }

/* Form */
/* Form: one session brief sheet. A paper page with an inset frame, numbered sections under Cinzel rules. */
.sf-sheet { position:relative; background:var(--paper); border:1px solid var(--line); border-radius:14px; padding:34px 40px 36px; box-shadow:0 1px 2px rgba(60,45,20,0.05), 0 10px 30px rgba(60,45,20,0.06); outline:1px solid var(--line-2); outline-offset:-9px; }
.sf-sheet[hidden] { display:none; }
.sf-sheet-sec + .sf-sheet-sec { margin-top:38px; }
.sf-sheet-sec > * + * { margin-top:24px; }
.sf-h2 { display:flex; align-items:baseline; gap:12px; font-family:'Cinzel',serif; font-size:18px; font-weight:700; letter-spacing:0.06em; text-transform:uppercase; color:var(--accent); line-height:1.3; }
.sf-h2::after { content:""; flex:1; align-self:center; height:1px; background:var(--line-2); min-width:24px; }
.sf-h2 .sf-label-hint { text-transform:none; letter-spacing:0; }
.sf-num { font-size:14px; letter-spacing:0.04em; color:var(--gold-text); min-width:1.6em; }
@media (max-width:600px) { .sf-sheet { padding:26px 20px 28px; margin-inline:-8px; outline-offset:-7px; } }
/* Narrow: the heading wraps freely and the rule moves underneath it */
@media (max-width:600px) { .sf-h2 { display:block; font-size:16px; padding-bottom:6px; border-bottom:1px solid var(--line-2); } .sf-h2::after { content:none; } .sf-num { display:inline-block; min-width:0; margin-right:10px; } }
.sf-field { border:0; min-width:0; }
.sf-label { display:block; font-size:13px; font-weight:700; letter-spacing:0.06em; text-transform:uppercase; color:var(--ink-2); margin-bottom:8px; padding:0; }
.sf-label .sf-label-hint { text-transform:none; letter-spacing:0; font-size:13px; }
.sf-label-hint { font-weight:400; color:var(--ink-3); font-family:'Source Sans 3','Segoe UI',sans-serif; font-size:14px; letter-spacing:0; }
.sf-hint { font-size:13px; color:var(--ink-3); margin-top:6px; }
.sf-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:20px 24px; }
.sf-grid-3 { grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); }

.sf-stepper-row { display:flex; align-items:center; gap:8px; }
.sf-stepper { width:36px; height:36px; border-radius:50%; border:1.5px solid var(--line-2); background:var(--paper); cursor:pointer; font-size:18px; font-weight:600; color:var(--ink); display:grid; place-items:center; transition:border-color .15s, background-color .15s; }
.sf-stepper:hover:not(:disabled) { border-color:var(--ink); background:#f5f0e6; }
.sf-stepper:disabled { color:var(--line-2); cursor:not-allowed; }
.sf-stepper-value { font-family:'Cinzel',serif; font-size:28px; font-weight:700; width:64px; height:56px; display:grid; place-items:center; border:2px solid var(--ink); border-radius:6px; outline:1px solid var(--line-2); outline-offset:2px; background:var(--paper); line-height:1; font-variant-numeric:tabular-nums; }

/* Classes and tone: a character-sheet checklist. Native inputs sit invisibly over each row. */
.sf-checks { display:grid; grid-template-columns:repeat(auto-fill,minmax(150px,1fr)); gap:2px 20px; }
.sf-check { position:relative; display:block; cursor:pointer; }
.sf-check input, .sf-diff input { position:absolute; opacity:0; inset:0; margin:0; cursor:pointer; }
.sf-check span { display:flex; align-items:center; gap:10px; min-height:36px; padding:4px 0; border-bottom:1px solid var(--line); font-size:15px; color:var(--ink-2); transition:color .15s; }
.sf-check span::before { content:""; flex:none; width:18px; height:18px; border:1.5px solid var(--ink-3); border-radius:3px; background:var(--paper) center/12px no-repeat; transition:background-color .15s, border-color .15s; }
.sf-checks-radio .sf-check span::before { border-radius:50%; }
.sf-check:hover span { color:var(--ink); }
.sf-check:hover span::before { border-color:var(--ink); }
.sf-check input:checked + span { color:var(--ink); font-weight:600; }
.sf-checks-checkbox .sf-check input:checked + span::before { background-color:var(--accent); border-color:var(--accent); background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'%3E%3Cpath fill='none' stroke='%23fffcf6' stroke-width='2' stroke-linecap='round' stroke-linejoin='round' d='M2.5 6.2l2.4 2.4 4.6-5'/%3E%3C/svg%3E"); }
.sf-checks-radio .sf-check input:checked + span::before { border-color:var(--accent); background:radial-gradient(circle, var(--accent) 0 4.5px, var(--paper) 5px); }
.sf-check input:focus-visible + span { outline:2px solid var(--accent); outline-offset:2px; border-radius:2px; }
.sf-diff input:focus-visible ~ .sf-diff-name { outline:none; }

.sf-diffs { display:grid; grid-template-columns:repeat(4,1fr); gap:8px; }
@media (max-width:560px) { .sf-diffs { grid-template-columns:repeat(2,1fr); } }
.sf-diff { position:relative; display:flex; flex-direction:column; gap:2px; padding:12px 14px 10px; border:1.5px solid var(--line-2); border-radius:6px; background:var(--paper); cursor:pointer; transition:border-color .15s, background-color .15s; }
.sf-diff:hover { border-color:var(--ink-3); }
.sf-diff-pips { display:flex; gap:4px; margin-bottom:4px; }
.sf-diff-pips i { width:8px; height:8px; transform:rotate(45deg); border:1.5px solid var(--line-2); }
.sf-diff-pips i.is-on { background:var(--gold); border-color:var(--gold); }
.sf-diff-name { font-family:'Cinzel',serif; font-weight:700; font-size:16px; letter-spacing:0.03em; color:var(--ink); }
.sf-diff-xp { font-size:13px; color:var(--ink-3); font-variant-numeric:tabular-nums; }
.sf-diff:has(input:checked) { border-color:var(--accent); background:var(--accent-soft); box-shadow:inset 0 0 0 1px var(--accent); }
.sf-diff:has(input:checked) .sf-diff-name { color:var(--accent); }
.sf-diff:has(input:checked) .sf-diff-pips i.is-on { background:var(--accent); border-color:var(--accent); }
.sf-diff:has(input:checked) .sf-diff-xp { color:var(--ink-2); }
.sf-diff:has(input:focus-visible) { outline:2px solid var(--accent); outline-offset:2px; }

.sf-explain { margin-top:10px; font-size:14px; color:var(--ink-2); }
.sf-explain summary { cursor:pointer; color:var(--accent); font-weight:600; width:fit-content; }
.sf-explain p { margin-top:6px; max-width:68ch; }

/* Write-in fields: no box, just the ruled line you fill in on a sheet. Focus thickens the rule in oxblood. */
.sf-input { width:100%; padding:6px 2px; border:0; border-bottom:1.5px solid var(--ink-3); border-radius:0; font:inherit; font-size:16px; background-color:transparent; color:var(--ink); transition:border-color .15s, box-shadow .15s; }
.sf-input:hover { border-bottom-color:var(--ink); }
.sf-input:focus { outline:none; border-bottom-color:var(--accent); box-shadow:0 1.5px 0 var(--accent); }
textarea.sf-input { line-height:28px; padding:0 2px; border-bottom:0; background-image:repeating-linear-gradient(to bottom, transparent 0 27px, var(--line-2) 27px 28px); background-attachment:local; min-height:calc(28px * 2); field-sizing:content; max-height:calc(28px * 12); }
textarea.sf-input:focus { box-shadow:0 1.5px 0 var(--accent); }
.sf-input::placeholder { color:#6f6757; }
textarea.sf-input { resize:vertical; }
select.sf-input { appearance:none; cursor:pointer; background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='8' viewBox='0 0 12 8'%3E%3Cpath fill='none' stroke='%23655d4c' stroke-width='1.75' d='M1 1l5 5 5-5'/%3E%3C/svg%3E"); background-repeat:no-repeat; background-position:right 4px center; padding-right:28px; }
select.sf-input option { background:var(--paper); }

/* Forge button: stays in reach while you scroll the form, lands at its end */
/* An opaque dock in the page colour: the form scrolls under it and fades out just above its edge, so nothing prints through */
.sf-forge-bar { position:sticky; bottom:0; z-index:5; margin-top:20px; padding:10px 0 max(12px, env(safe-area-inset-bottom)); background:var(--page); }
.sf-forge-bar::before { content:""; position:absolute; left:0; right:0; bottom:100%; height:16px; background:linear-gradient(to bottom, rgba(240,236,228,0), var(--page)); pointer-events:none; }
html:has(.sf-forge-bar) { scroll-padding-bottom:132px; }
.sf-gen { width:100%; padding:16px; border-radius:12px; background:var(--ink); color:#fff; font-family:'Cinzel',serif; font-size:16px; font-weight:700; letter-spacing:0.08em; border:none; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:12px; box-shadow:0 6px 20px rgba(26,29,41,0.25); transition:background-color .2s; }
.sf-gen:hover:not(:disabled) { background:#2d3148; }
.sf-gen:disabled { background:#33374d; cursor:progress; }
/* A re-roll is running: the forge button is unavailable, not busy, so it reads as inactive (still opaque) */
.sf-gen.is-waiting { background:#cfc6b3; color:#3d3a33; box-shadow:none; }
/* Quiet forge: outlined and left-aligned under the settings strip, the XP note beside it */
.sf-forge-bar.is-quiet { position:static; display:flex; flex-wrap:wrap; align-items:center; gap:6px 16px; padding:12px 0 0; background:none; }
.sf-forge-bar.is-quiet::before { content:none; }
.sf-forge-bar.is-quiet .sf-gen { width:auto; padding:9px 18px; border-radius:8px; border:1.5px solid var(--ink); background:var(--paper); color:var(--ink); font-size:14px; gap:10px; box-shadow:none; transition:background-color .2s, color .2s; }
.sf-forge-bar.is-quiet .sf-gen:hover:not(:disabled) { background:var(--ink); color:var(--paper); }
.sf-forge-bar.is-quiet .sf-gen:disabled { background:var(--paper); color:var(--ink-3); border-color:var(--line-2); }
.sf-forge-bar.is-quiet .sf-spinner { border-color:rgba(26,29,41,0.2); border-top-color:var(--ink); }
.sf-forge-bar.is-quiet .sf-forge-note { margin-top:0; justify-content:flex-start; text-align:left; }
.sf-forge-note { display:flex; flex-wrap:wrap; justify-content:center; gap:2px 12px; text-align:center; font-size:13px; color:var(--ink-3); margin-top:8px; font-variant-numeric:tabular-nums; }
.sf-forge-note.is-busy { color:var(--ink-2); }
.sf-forge-time { font-weight:600; color:var(--ink); min-width:3ch; }
.sf-forge-note.is-error { align-items:center; gap:2px 6px; color:#6e1a10; font-weight:600; }
.sf-forge-note.is-error .sf-icon { color:var(--accent); }
.sf-forge-note.is-error .sf-link { margin-left:6px; }
/* Folded form: one ruled strip naming the settings, opened in place */
.sf-brief { display:grid; grid-template-columns:auto 1fr auto; grid-template-areas:"label summary actions"; align-items:baseline; gap:4px 14px; padding:10px 2px; border-top:1px solid var(--line-2); border-bottom:1px solid var(--line-2); }
.sf-brief-label { grid-area:label; font-family:'Cinzel',serif; font-size:13px; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; color:var(--accent); }
.sf-brief-summary { grid-area:summary; font-size:15px; color:var(--ink-2); }
.sf-brief-toggle { display:inline-flex; align-items:center; gap:4px; min-height:32px; background:none; border:0; padding:0 2px; font:inherit; font-size:14px; font-weight:600; color:var(--accent); text-decoration:underline; text-underline-offset:3px; cursor:pointer; }
.sf-brief-toggle .sf-icon { transition:transform .2s; }
.sf-brief-toggle[aria-expanded="true"] .sf-icon { transform:rotate(180deg); }
.sf-brief-actions { grid-area:actions; justify-self:end; display:flex; flex-wrap:wrap; gap:2px 18px; }
@media (max-width:640px) { .sf-brief { grid-template-columns:1fr; grid-template-areas:"label" "summary" "actions"; } .sf-brief-actions { justify-self:start; } }
.sf-cleared { scroll-margin-top:16px; }
.sf-cleared:focus { outline:none; }
.sf-cleared:focus-visible { outline:2px solid var(--accent); outline-offset:4px; }
.sf-brief ~ #sf-settings:not([hidden]), .sf-brief + #sf-history-panel { margin-top:16px; }
#sf-history-panel + #sf-settings:not([hidden]) { margin-top:24px; }
.sf-form > .sf-drift { margin-top:16px; max-width:none; }
.sf-brief ~ .sf-forge-bar { margin-top:4px; }
.sf-about { font-size:13px; color:var(--ink-3); text-align:center; max-width:62ch; margin:14px auto 0; }
.sf-spinner { width:18px; height:18px; border:2.5px solid rgba(255,255,255,0.3); border-top-color:#fff; border-radius:50%; animation:sf-spin .8s linear infinite; }
@keyframes sf-spin { to { transform:rotate(360deg); } }

/* Status, errors, notices */
.sf-status, .sf-error, .sf-restored { margin-top:24px; border-radius:12px; padding:16px 20px; }
.sf-status { background:var(--paper); border:1px solid var(--line-2); }
.sf-status-head { display:flex; justify-content:space-between; align-items:baseline; }
.sf-status-title { font-family:'Cinzel',serif; font-weight:700; }
.sf-status-time { font-size:14px; color:var(--ink-3); font-variant-numeric:tabular-nums; }
.sf-stages { list-style:none; margin:10px 0 6px; display:grid; gap:6px; }
.sf-stages li { display:flex; align-items:center; gap:10px; color:var(--ink-3); }
.sf-stages li.is-active { color:var(--ink); font-weight:600; }
.sf-stages li.is-done { color:var(--ink-2); }
.sf-stage-mark { width:18px; height:18px; border-radius:50%; border:1.5px solid var(--line-2); display:grid; place-items:center; color:#fff; }
.is-done .sf-stage-mark { background:#3f6b2a; border-color:#3f6b2a; }
.is-active .sf-stage-mark { border-color:var(--accent); background:radial-gradient(circle, var(--accent) 0 4px, transparent 5px); animation:sf-pulse 1.4s ease-in-out infinite; }
@keyframes sf-pulse { 50% { box-shadow:0 0 0 4px rgba(143,36,24,0.15); } }
.sf-error { display:flex; gap:12px; background:#fbeeea; border:1px solid #e9c3b8; color:#6e1a10; }
.sf-error-title { font-weight:700; margin-bottom:2px; }
.sf-error p { color:#5a1b12; margin-bottom:10px; }
.sf-restored { background:transparent; padding:0; font-size:14px; color:var(--ink-2); }
.sf-output .sf-restored { margin:0 0 18px; }
.sf-link { background:none; border:0; padding:0; font:inherit; color:var(--accent); font-weight:600; text-decoration:underline; text-underline-offset:3px; cursor:pointer; text-align:inherit; }
.sf-link:disabled { opacity:.55; cursor:progress; }
.sf-notice { display:flex; gap:10px; align-items:flex-start; padding:12px 14px; border:1px solid var(--line-2); border-radius:10px; background:#f7f1e4; color:var(--ink-2); font-size:14px; margin-bottom:16px; }
.sf-notice .sf-icon { margin-top:3px; color:var(--accent); }
.sf-title:focus { outline:none; }
/* Drift: the form no longer matches the session on screen */
.sf-drift { display:flex; gap:8px; align-items:flex-start; text-align:left; font-size:14px; color:var(--ink-2); }
.sf-drift .sf-icon { flex:none; margin-top:3px; color:var(--gold-text); }

/* Earlier sessions: a quiet disclosure under the toolbar, or under the form once the page is empty */
.sf-history { font-size:14px; text-align:left; }
.sf-main > .sf-history { margin-top:24px; }
.sf-history summary { cursor:pointer; color:var(--accent); font-weight:600; width:fit-content; }
.sf-history > .sf-hint { margin:8px 0 10px; }
.sf-history ul { list-style:none; display:grid; gap:6px; }
.sf-history-item { width:100%; display:flex; flex-direction:column; align-items:flex-start; gap:1px; text-align:left; padding:10px 14px; border:1.5px solid var(--line-2); border-radius:8px; background:var(--paper); font:inherit; color:var(--ink); cursor:pointer; transition:border-color .15s, background-color .15s; }
.sf-history-item:hover:not(:disabled) { border-color:var(--ink); background:#f5f0e6; }
.sf-history-item:disabled { opacity:.55; cursor:progress; }
.sf-history-title { font-family:'Cinzel',serif; font-weight:700; overflow-wrap:anywhere; }
.sf-history-detail { font-style:italic; color:var(--ink-2); overflow-wrap:anywhere; }
.sf-history-meta { font-size:13px; color:var(--ink-3); }
.sf-history-row { display:flex; gap:6px; align-items:stretch; }
.sf-history-row .sf-history-item { flex:1; min-width:0; }
.sf-history-pin { display:inline-flex; align-items:center; gap:5px; font-size:13px; font-weight:600; color:var(--gold-text); }
.sf-history-remove { flex:none; min-height:44px; padding:0 12px; border:1.5px solid var(--line-2); border-radius:8px; background:var(--paper); font:inherit; font-size:13px; font-weight:600; color:var(--ink-2); cursor:pointer; transition:border-color .15s, color .15s, background-color .15s; }
.sf-history-remove:hover:not(:disabled) { border-color:var(--accent); color:var(--accent); }
.sf-history-remove.is-confirm { border-color:var(--accent); background:var(--accent-soft); color:var(--accent); }
.sf-history-remove:disabled { opacity:.55; cursor:progress; }

.sf-btn { display:inline-flex; align-items:center; gap:8px; padding:8px 14px; border-radius:8px; border:1.5px solid var(--line-2); background:var(--paper); color:var(--ink); font:inherit; font-size:14px; font-weight:600; cursor:pointer; transition:border-color .15s, background-color .15s; }
.sf-btn:hover:not(:disabled) { border-color:var(--ink); background:#f5f0e6; }
.sf-btn:disabled { opacity:.55; cursor:progress; }

/* Output: a module page */
.sf-output { margin-top:40px; background:var(--paper); border:1px solid var(--line); border-radius:14px; padding:40px 44px 48px; box-shadow:0 1px 2px rgba(60,45,20,0.05), 0 10px 30px rgba(60,45,20,0.06); scroll-margin-top:16px; }
/* While a re-roll runs, the content it will replace fades back; the re-roll bar and its progress stay at full strength.
   filter:opacity because the reveal animation holds each child's own opacity. The ink hook only softens, so it stays ink. */
.sf-reveal > * { transition:filter .3s; }
.sf-output[aria-busy="true"] .sf-reveal > * { filter:opacity(.5); }
.sf-output[aria-busy="true"] .sf-reveal > .sf-hook { filter:opacity(.85) saturate(.6); }
@media (max-width:600px) { .sf-output { padding:24px 18px 32px; border-radius:10px; margin-left:-8px; margin-right:-8px; } }
.sf-output-head { text-align:center; margin-bottom:22px; }
.sf-title { font-family:'Cinzel',serif; font-size:clamp(24px,4vw,32px); font-weight:700; letter-spacing:0.02em; line-height:1.2; text-wrap:balance; }
.sf-title-rule { height:2px; width:min(320px,70%); margin:14px auto 12px; background:linear-gradient(90deg, transparent, var(--gold) 20%, var(--gold) 80%, transparent); transform-origin:center; }
.sf-meta { display:flex; flex-wrap:wrap; justify-content:center; gap:4px 0; font-size:14px; color:var(--ink-2); }
.sf-meta span:first-child { font-weight:700; }
.sf-meta span + span::before { content:"·"; margin:0 9px; color:var(--line-2); }
.sf-print-link { display:inline-flex; align-items:center; gap:6px; min-height:32px; margin-top:10px; padding:0 4px; background:none; border:0; font:inherit; font-size:14px; font-weight:600; color:var(--ink-2); text-decoration:underline; text-decoration-color:var(--line-2); text-underline-offset:3px; cursor:pointer; }
.sf-print-link:hover { color:var(--ink); text-decoration-color:currentColor; }

/* Re-roll bar at the top of each result panel */
.sf-reroll { margin-bottom:28px; }
.sf-rewrite { display:flex; flex-wrap:wrap; align-items:center; gap:8px 16px; margin-top:12px; }
.sf-btn.is-accent { border-color:var(--accent); color:var(--accent); }
.sf-btn.is-accent:hover:not(:disabled) { background:var(--accent-soft); border-color:var(--accent); }
@media (max-width:480px) { .sf-rewrite .sf-btn { width:100%; justify-content:center; } }

/* Edit mode: text becomes a field in place, same type and measure, marked by a gold dashed rule */
.sf-head-actions { display:flex; flex-wrap:wrap; justify-content:center; gap:4px 22px; margin-top:10px; }
.sf-head-actions .sf-print-link { margin-top:0; }
.sf-print-link.is-on { color:var(--accent); text-decoration-color:currentColor; }
.sf-edit-hint { max-width:62ch; margin:10px auto 0; font-size:13px; color:var(--ink-3); }
.sf-ed { display:block; width:calc(100% + 12px); margin:-3px -6px; padding:3px 6px; font:inherit; color:inherit; letter-spacing:inherit; text-transform:inherit; text-align:inherit; line-height:inherit; background:rgba(184,150,62,0.09); border:0; border-bottom:1.5px dashed var(--gold); border-radius:4px 4px 0 0; resize:none; field-sizing:content; min-height:1lh; transition:background-color .15s, border-color .15s; }
.sf-ed:hover { background:rgba(184,150,62,0.15); }
.sf-ed:focus { outline:none; background:rgba(184,150,62,0.18); border-bottom:2px solid var(--accent); }
.sf-hook .sf-ed { background:rgba(255,255,255,0.06); }
.sf-hook .sf-ed:focus { background:rgba(255,255,255,0.1); border-bottom-color:var(--gold); }
.is-editing > .sf-runin { display:block; margin-bottom:4px; }
.sf-ed::placeholder { color:var(--ink-3); font-style:italic; opacity:1; }
.sf-group-edit { display:flex; align-items:baseline; gap:8px; flex:1 1 220px; min-width:0; }
.sf-group-edit .sf-ed { width:auto; flex:1; margin:-3px 0; }
.sf-group-edit .sf-ed-num { flex:none; width:3.2em; text-align:center; -moz-appearance:textfield; appearance:textfield; }
.sf-ed-num::-webkit-inner-spin-button, .sf-ed-num::-webkit-outer-spin-button { -webkit-appearance:none; margin:0; }
.sf-group-times { color:var(--ink-3); }
.sf-uses-stats { margin:14px 0 -6px; font-size:13px; font-style:italic; color:var(--ink-3); }
.sf-secret .is-editing { flex:1; min-width:0; }
.sf-list li.is-editing + li.is-editing { margin-top:8px; }

/* Swap a creature group */
.sf-facts-note.is-quiet { color:var(--ink-3); font-weight:400; }
.sf-facts-note { display:block; font-family:'Source Sans 3',sans-serif; font-size:12px; font-weight:600; letter-spacing:0.02em; text-transform:none; color:var(--accent); }
.sf-swap { margin:0; }
.sf-monster-tools { display:flex; flex-wrap:wrap; align-items:flex-start; gap:0 22px; margin:10px 0 4px; }
.sf-monster-tools .sf-swap:has(.sf-swap-panel) { flex-basis:100%; }
.sf-sb-toggle .sf-icon { transition:transform .2s cubic-bezier(.16,1,.3,1); }
.sf-sb-toggle[aria-expanded="true"] .sf-icon { transform:rotate(180deg); }
.sf-sb-wrap.is-folded { display:none; }
.sf-quick { display:flex; flex-wrap:wrap; gap:2px 22px; margin:2px 0 10px; font-variant-numeric:tabular-nums; }
.sf-quick div { display:flex; align-items:baseline; gap:6px; }
.sf-quick dt { font-size:12px; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; color:var(--sb-red); }
.sf-quick dd { font-size:16px; font-weight:600; color:var(--ink); }
.sf-quick-sub { font-family:'Source Sans 3',sans-serif; font-size:13px; font-weight:400; color:var(--ink-3); }
.sf-field-msg { margin:4px 0 0; font-size:13px; font-weight:600; color:var(--accent); }
.sf-field-msg:empty { margin:0; }
.sf-monster .sf-notice { margin:8px 0; }
.sf-swap-toggle { display:inline-flex; align-items:center; gap:6px; min-height:32px; padding:0 2px; background:none; border:0; font:inherit; font-size:14px; font-weight:600; color:var(--accent); text-decoration:underline; text-underline-offset:3px; cursor:pointer; }
.sf-swap-toggle:disabled { opacity:.55; cursor:progress; }
.sf-sr-only { position:absolute; width:1px; height:1px; margin:-1px; padding:0; overflow:hidden; clip:rect(0 0 0 0); white-space:nowrap; border:0; }
.sf-swap-head { display:flex; justify-content:space-between; align-items:baseline; gap:12px; }
.sf-swap-head .sf-label { margin-bottom:6px; }
.sf-swap-close { min-height:32px; padding:0 4px; background:none; border:0; font:inherit; font-size:14px; font-weight:600; color:var(--ink-2); text-decoration:underline; text-decoration-color:var(--line-2); text-underline-offset:3px; cursor:pointer; }
.sf-swap-close:hover { color:var(--ink); text-decoration-color:currentColor; }
.sf-swap-panel { margin-top:8px; padding:16px 18px; border:1px solid var(--line-2); border-radius:10px; background:var(--page); }
.sf-swap-panel .sf-input { background-color:transparent; }
.sf-swap-state { margin-top:10px; font-size:14px; color:var(--ink-3); }
.sf-swap-state.is-error { color:#6e1a10; }
.sf-swap-list { list-style:none; display:grid; grid-template-columns:repeat(auto-fill,minmax(230px,1fr)); gap:2px 18px; margin-top:10px; }
.sf-swap-opt { display:flex; flex-direction:column; gap:1px; width:100%; min-height:44px; padding:5px 2px; text-align:left; background:none; border:0; border-bottom:1px solid var(--line); font:inherit; font-size:15px; color:var(--ink); cursor:pointer; }
.sf-swap-opt:hover:not(:disabled) { color:var(--accent); border-bottom-color:var(--accent); }
.sf-swap-opt:disabled { cursor:progress; color:var(--ink-3); }
.sf-swap-loading { color:var(--ink-3); font-size:13px; }
.sf-swap-stats { min-height:1.35em; font-size:13px; color:var(--ink-3); font-variant-numeric:tabular-nums; }
.sf-swap-opt:hover:not(:disabled) .sf-swap-stats { color:var(--ink-2); }
.sf-swapped { display:flex; gap:8px; align-items:flex-start; margin:10px 0; padding:10px 12px; border:1px solid rgba(184,150,62,0.45); border-radius:8px; background:rgba(184,150,62,0.08); font-size:14px; color:var(--ink-2); }
.sf-swapped .sf-icon { flex:none; margin-top:3px; color:var(--gold-text); }
/* Panel end: a gold rule closes the half, then its re-roll and the way to the other half */
.sf-panel-end { margin-top:40px; }
.sf-panel-end-rule { height:2px; width:min(240px,60%); margin:0 auto 20px; background:linear-gradient(90deg, transparent, var(--gold) 20%, var(--gold) 80%, transparent); }
.sf-panel-end-row { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:12px 16px; }
.sf-panel-next { display:inline-flex; align-items:center; gap:8px; min-height:40px; padding:0 4px; background:none; border:0; font:inherit; font-family:'Cinzel',serif; font-size:15px; font-weight:700; letter-spacing:0.03em; color:var(--accent); cursor:pointer; }
.sf-panel-next:hover { text-decoration:underline; text-underline-offset:4px; }
@media (max-width:480px) { .sf-panel-end-row { flex-direction:column-reverse; align-items:stretch; } .sf-panel-end-row .sf-btn { justify-content:center; } .sf-panel-next { justify-content:center; } }
.sf-reroll-bar { display:flex; flex-wrap:wrap; align-items:center; gap:8px 16px; }
.sf-reroll-hint { flex:1 1 220px; font-size:14px; color:var(--ink-3); }
.sf-reroll .sf-status, .sf-reroll .sf-error { margin-top:14px; }
.sf-reroll-done { display:flex; flex-wrap:wrap; align-items:center; gap:4px 6px; margin-top:12px; font-size:14px; color:var(--ink-2); }
.sf-reroll-done .sf-icon { color:var(--gold-text); }
@media (max-width:480px) { .sf-reroll-bar .sf-btn { width:100%; justify-content:center; } }

.sf-tabs { scroll-margin-top:12px; display:flex; gap:4px; border-bottom:1px solid var(--line); margin-bottom:28px; }
.sf-tab { padding:10px 18px; font:inherit; font-family:'Cinzel',serif; font-weight:700; font-size:15px; cursor:pointer; border:0; border-bottom:3px solid transparent; margin-bottom:-1px; background:transparent; color:var(--ink-3); transition:color .15s, border-color .15s; }
@media (max-width:400px) { .sf-tab { padding:10px 10px; font-size:14px; white-space:nowrap; } }
.sf-tab[aria-selected="true"] { border-bottom-color:var(--accent); color:var(--accent); }
.sf-tab:hover:not([aria-selected="true"]) { color:var(--ink); }
.sf-panel:focus-visible { outline:2px solid var(--accent); outline-offset:6px; border-radius:4px; }

.sf-section { margin-top:30px; }
.sf-section:first-child { margin-top:0; }
.sf-h3 { font-family:'Cinzel',serif; font-size:18px; font-weight:700; color:var(--accent); letter-spacing:0.02em; line-height:1.3; padding-bottom:6px; margin-bottom:12px; border-bottom:1px solid var(--line-2); }
.sf-h4 { font-family:'Cinzel',serif; font-size:16px; font-weight:700; color:var(--ink); line-height:1.3; }
.sf-body { max-width:70ch; color:var(--ink); text-wrap:pretty; }
.sf-body + .sf-body { margin-top:10px; }
.sf-runin { font-weight:700; font-style:normal; }
.sf-keymoment { margin-top:10px; color:var(--ink-2); font-style:italic; max-width:70ch; text-wrap:pretty; }

.sf-hook { background:var(--ink); color:#efeae0; border-radius:12px; padding:24px 28px; }
.sf-hook .sf-h3 { color:#d8bc80; border-color:rgba(200,169,110,0.35); }
.sf-hook p { font-size:17px; line-height:1.7; max-width:68ch; }

.sf-readaloud { margin-top:14px; background:#f7f0e2; border:1px solid #e3d5b5; border-radius:10px; padding:12px 18px 16px; }
.sf-readaloud-head { display:flex; justify-content:space-between; align-items:center; margin-bottom:4px; }
.sf-readaloud-label { font-family:'Cinzel',serif; font-size:13px; font-weight:700; color:var(--gold-text); letter-spacing:0.06em; }
.sf-readaloud p { font-style:italic; line-height:1.75; color:#3d3428; max-width:68ch; }
.sf-copy { display:inline-flex; align-items:center; gap:6px; border:0; background:transparent; color:var(--ink-2); font:inherit; font-size:13px; font-weight:600; padding:4px 8px; min-height:32px; border-radius:6px; cursor:pointer; }
.sf-copy:hover { background:rgba(128,98,26,0.12); color:var(--ink); }

.sf-npcs { display:grid; grid-template-columns:repeat(auto-fill,minmax(230px,1fr)); gap:14px 22px; }
.sf-npc { padding-top:4px; }
.sf-npc-role { font-size:14px; font-weight:600; color:var(--accent); margin:2px 0 6px; }
.sf-secret { display:flex; gap:8px; align-items:flex-start; margin-top:10px; padding:10px 12px; border:1px dashed var(--line-2); border-radius:8px; font-size:14px; color:var(--ink-2); }
.sf-secret .sf-icon { margin-top:4px; color:var(--gold-text); }

.sf-split { display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:0 32px; }
.sf-split > .sf-section:first-child { margin-top:30px; }

.sf-encounter-title { font-family:'Cinzel',serif; font-size:22px; font-weight:700; text-align:center; margin-bottom:12px; text-wrap:balance; }
.sf-facts { display:flex; flex-wrap:wrap; justify-content:center; gap:8px 36px; padding:12px 0; border-block:1px solid var(--line); margin-bottom:28px; }
.sf-facts div { text-align:center; }
.sf-facts dt { font-size:13px; color:var(--ink-3); }
.sf-facts dd { font-family:'Cinzel',serif; font-size:19px; font-weight:700; font-variant-numeric:tabular-nums; }

.sf-roster { display:grid; gap:26px; }
.sf-monster + .sf-monster { padding-top:22px; border-top:1px solid var(--line); }
.sf-monster-head { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:baseline; gap:4px 16px; margin-bottom:6px; }
.sf-monster-meta { display:flex; flex-wrap:wrap; font-size:14px; color:var(--ink-2); font-variant-numeric:tabular-nums; }
.sf-monster-meta span + span::before { content:"·"; margin:0 8px; color:var(--line-2); }
.sf-flavor { font-style:italic; color:var(--ink-2); margin-bottom:8px; max-width:70ch; text-wrap:pretty; }

.sf-list { padding-left:20px; display:grid; gap:6px; max-width:70ch; }
.sf-list li::marker { color:var(--accent); }

/* Classic 5e stat block */
.sf-statblock { margin-top:16px; background:var(--sb-bg); border-block:4px solid #c9a24a; padding:12px 18px 14px; box-shadow:0 1px 4px rgba(60,45,20,0.18); font-size:14px; line-height:1.5; color:#1c1a14; max-width:560px; }
.sf-sb-name { font-family:'Cinzel',serif; font-variant:small-caps; font-size:21px; font-weight:700; color:var(--sb-red); line-height:1.15; }
.sf-sb-type { font-style:italic; font-size:13px; color:#3d3428; }
.sf-sb-rule { display:block; width:100%; height:5px; margin:8px 0; }
.sf-sb-rule polygon { fill:var(--sb-red); }
.sf-sb-line strong { color:var(--sb-red); }
.sf-sb-abilities { display:grid; grid-template-columns:repeat(6,1fr); text-align:center; color:var(--sb-red); }
.sf-sb-abilities dt { font-weight:700; font-size:13px; }
.sf-sb-abilities dd { color:#1c1a14; font-size:14px; font-variant-numeric:tabular-nums; }
@media (max-width:480px) { .sf-sb-abilities { grid-template-columns:repeat(3,1fr); row-gap:6px; } }
.sf-sb-actions { font-family:'Cinzel',serif; font-variant:small-caps; font-size:18px; font-weight:400; color:var(--sb-red); border-bottom:1px solid var(--sb-red); margin:12px 0 6px; }
.sf-sb-trait { margin-bottom:6px; }

/* The one authored motion: the result settles in and its title rule draws out */
.sf-reveal > * { animation:sf-settle .6s var(--ease-out) both; }
.sf-reveal > *:nth-child(2) { animation-delay:.05s; }
.sf-reveal > *:nth-child(3) { animation-delay:.1s; }
.sf-reveal > *:nth-child(n+4) { animation-delay:.15s; }
.sf-output .sf-title-rule { animation:sf-draw .9s var(--ease-out) both; }
@keyframes sf-settle { from { opacity:.35; transform:translateY(6px); } }
@keyframes sf-draw { from { transform:scaleX(0.15); opacity:.4; } }

.sf-tab-hidden { display:none; }
.sf-page-break { height:0; }

@media (prefers-reduced-motion: reduce) {
  .sf-app *, .sf-app *::before { animation:none !important; transition:none !important; }
  .sf-spinner { border-top-color:rgba(255,255,255,0.3); }
}

@media print {
  @page { margin:0.6in; }
  .sf-app { background:#fff !important; }
  .sf-main { padding:0; max-width:none; }
  .sf-no-print { display:none !important; }
  .sf-tab-hidden { display:block !important; }
  .sf-page-break { break-before:page; }
  .sf-output { margin:0; padding:0; border:0; box-shadow:none; }
  .sf-hook { background:none; color:#1a1d29; border:1.5px solid #1a1d29; }
  .sf-hook .sf-h3 { color:#8f2418; border-color:#cfc5b0; }
  .sf-readaloud { background:none; border:1px solid #b8963e; }
  .sf-statblock { box-shadow:none; background:none; border-color:#c9a24a; print-color-adjust:exact; -webkit-print-color-adjust:exact; }
  .sf-statblock, .sf-monster, .sf-npc, .sf-readaloud { break-inside:avoid; }
  .sf-h3, .sf-h4 { break-after:avoid; }
  .sf-reveal > *, .sf-title-rule { animation:none !important; }
  .sf-sb-wrap.is-folded { display:block !important; }
  .sf-ed { background:none !important; border:0 !important; padding:0 !important; margin:0 !important; width:100% !important; resize:none; transition:none !important; }
  .is-editing > .sf-runin { display:inline; margin:0; }
}
`;
