/* icon-pack.js
 * Copyright (C) 2026  Bruno Silva
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Toolkit-agnostic logic for issuer icon packs: manifest validation, issuer
 * matching and the avatar fallback (initials + color). No GI imports here, so
 * the module runs under both GJS and the Node test runner.
 *
 * Icon packs use the Aegis icon pack format, so the packs published by
 * https://aegis-icons.github.io/ work unchanged:
 *
 *   {
 *     "uuid": "c1018b93-4e8c-490a-b575-30dde62a833e",
 *     "name": "aegis-icons",
 *     "version": 20260701,
 *     "icons": [
 *       {
 *         "name": "GitHub",
 *         "filename": "icons/1_Primary/GitHub.svg",
 *         "category": null,
 *         "issuer": ["GitHub"]
 *       }
 *     ]
 *   }
 */

export const MANIFEST_NAME = 'pack.json';

// Only formats that both St (GNOME Shell) and GTK can load out of the box.
export const ICON_EXTENSIONS = ['svg', 'png', 'jpg', 'jpeg'];

// Generous limits for an icon pack. The aegis-icons pack has ~1000 icons and
// ~2 MB of data. These keep a malformed or hostile archive from filling the
// disk or freezing the preferences window.
export const MAX_ICONS = 10000;
export const MAX_ICON_BYTES = 1024 * 1024;
export const MAX_PACK_BYTES = 64 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;

// Shortest icon key used for prefix matching ("Microsoft account" ->
// "Microsoft"). Shorter keys ("X", "EA") still match, but only exactly.
const MIN_PREFIX_KEY_LENGTH = 3;

const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// strings will be translated by gettext in the frontend
const _ = (x) => x;

export function isValidUUID(value) {
    return typeof value === 'string' && UUID_RE.test(value);
}

/*
 * A path inside a pack must be relative, use "/" separators, stay inside the
 * pack directory and point to a supported image type. This is what keeps a
 * crafted archive from writing outside the pack directory ("zip slip").
 */
export function isSafeIconPath(path) {
    if (typeof path !== 'string' || path.length === 0 || path.length > 512)
        return false;
    if (path.startsWith('/') || path.includes('\\') || path.includes('\0'))
        return false;
    const parts = path.split('/');
    if (parts.some((p) => p === '' || p === '.' || p === '..')) return false;
    if (parts[0].startsWith('.')) return false;
    const ext = path.split('.').pop().toLowerCase();
    return ICON_EXTENSIONS.includes(ext);
}

/*
 * Lowercase, drop accents and keep only letters and digits, so "Microsoft
 * Account", "microsoft-account" and "Microsoft  account" compare equal.
 */
export function normalizeIssuer(text) {
    if (typeof text !== 'string') return '';
    return text
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, '');
}

// "github.com" -> "github", "accounts.google.com" -> "google". Returns null
// when the issuer does not look like a domain name.
function domainLabel(text) {
    const trimmed = text.trim().toLowerCase();
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(trimmed)) return null;
    const labels = trimmed.split('.');
    if (labels.length < 2) return null;
    return labels[labels.length - 2];
}

/*
 * Validate a parsed pack.json and return a clean copy. Throws an Error with a
 * user-facing message when the manifest is unusable. Individual icons with
 * bad fields are dropped instead of failing the whole pack.
 */
export function validateManifest(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data))
        throw new Error(_('The icon pack manifest is not a JSON object.'));
    if (!isValidUUID(data.uuid))
        throw new Error(_('The icon pack has no valid "uuid".'));
    if (typeof data.name !== 'string' || data.name.trim() === '')
        throw new Error(_('The icon pack has no "name".'));
    if (!Array.isArray(data.icons))
        throw new Error(_('The icon pack has no "icons" list.'));
    if (data.icons.length > MAX_ICONS)
        throw new Error(_('The icon pack has too many icons.'));

    const icons = [];
    for (const icon of data.icons) {
        if (!icon || typeof icon !== 'object') continue;
        if (!isSafeIconPath(icon.filename)) continue;
        const name = typeof icon.name === 'string' ? icon.name : '';
        const issuers = Array.isArray(icon.issuer)
            ? icon.issuer.filter((s) => typeof s === 'string' && s !== '')
            : [];
        icons.push({
            name:
                name ||
                icon.filename
                    .split('/')
                    .pop()
                    .replace(/\.\w+$/, ''),
            filename: icon.filename,
            category: typeof icon.category === 'string' ? icon.category : null,
            issuers,
        });
    }

    return {
        uuid: data.uuid.toLowerCase(),
        name: data.name.trim(),
        version: Number.isFinite(data.version) ? data.version : 0,
        icons,
    };
}

export function parseManifest(text) {
    let data;
    try {
        data = JSON.parse(text);
    } catch {
        throw new Error(_('The icon pack manifest is not valid JSON.'));
    }
    return validateManifest(data);
}

// The keys an icon answers to: its issuer list plus its display name.
function iconKeys(icon) {
    const keys = new Set();
    for (const issuer of icon.issuers) {
        const key = normalizeIssuer(issuer);
        if (key) keys.add(key);
    }
    const name_key = normalizeIssuer(icon.name);
    if (name_key) keys.add(name_key);
    return keys;
}

/*
 * Build a lookup index over one or more validated packs. Packs earlier in the
 * list win ties, and so do icons earlier in a pack (aegis-icons lists its
 * primary icons before the variations).
 */
export function buildIndex(packs) {
    const exact = new Map();
    const prefixes = [];
    for (const pack of packs) {
        for (const icon of pack.icons) {
            const entry = { pack, icon };
            for (const key of iconKeys(icon)) {
                if (!exact.has(key)) exact.set(key, entry);
                if (key.length >= MIN_PREFIX_KEY_LENGTH)
                    prefixes.push({ key, entry });
            }
        }
    }
    // Longest key first, so "Google Cloud" beats "Google" for
    // "Google Cloud Platform".
    prefixes.sort((a, b) => b.key.length - a.key.length);
    return { exact, prefixes };
}

/*
 * Find the best icon for an issuer:
 *   1. exact match on the normalized issuer ("GitHub" = "github");
 *   2. exact match on the domain label ("github.com" -> "github");
 *   3. the issuer starts with an icon key ("Microsoft account" ->
 *      "Microsoft"), longest key first.
 * Substring matches in the middle of the issuer are not used: they produce
 * too many wrong icons to be applied automatically.
 */
export function matchIcon(index, issuer) {
    const key = normalizeIssuer(issuer);
    if (!key) return null;

    const exact = index.exact.get(key);
    if (exact) return exact;

    const label = domainLabel(issuer);
    if (label) {
        const by_domain = index.exact.get(normalizeIssuer(label));
        if (by_domain) return by_domain;
    }

    for (const { key: icon_key, entry } of index.prefixes)
        if (key.startsWith(icon_key)) return entry;

    return null;
}

/*
 * Icons in the picker, filtered by a search query. Matches the query against
 * the normalized name and issuer list anywhere in the string.
 */
export function searchIcons(packs, query) {
    const q = normalizeIssuer(query);
    const results = [];
    for (const pack of packs) {
        for (const icon of pack.icons) {
            if (!q) {
                results.push({ pack, icon });
                continue;
            }
            for (const key of iconKeys(icon)) {
                if (key.includes(q)) {
                    results.push({ pack, icon });
                    break;
                }
            }
        }
    }
    return results;
}

// Reference stored in the overrides map: "<pack uuid>/<icon filename>".
export function makeIconRef(pack, icon) {
    return `${pack.uuid}/${icon.filename}`;
}

export function parseIconRef(ref) {
    if (typeof ref !== 'string') return null;
    const slash = ref.indexOf('/');
    if (slash < 0) return null;
    const uuid = ref.slice(0, slash);
    const filename = ref.slice(slash + 1);
    if (!isValidUUID(uuid) || !isSafeIconPath(filename)) return null;
    return { uuid: uuid.toLowerCase(), filename };
}

/*
 * The text an avatar is built from: the issuer, or the account name when the
 * issuer is empty.
 */
export function avatarText({ issuer, name }) {
    const text = (issuer || '').trim() || (name || '').trim();
    return text;
}

// Same rule as AdwAvatar: first letter of the first and of the last word.
export function initials(text) {
    const t = (text || '').trim().toUpperCase().normalize('NFC');
    if (!t) return '';
    const chars = Array.from(t);
    let result = chars[0];
    const space = t.lastIndexOf(' ');
    if (space >= 0) {
        const last = Array.from(t.slice(space + 1))[0];
        if (last) result += last;
    }
    return result;
}

/*
 * AdwAvatar picks its color with g_str_hash(text) % 14. g_str_hash is djb2
 * over the UTF-8 bytes read as signed chars, so this reproduces it and the
 * panel menu shows the same color as the preferences window.
 */
export const AVATAR_COLORS = [
    ['#cfe1f5', '#83b6ec', '#337fdc'], // blue
    ['#caeaf2', '#7ad9f1', '#0f9ac8'], // cyan
    ['#cef8d8', '#8de6b1', '#29ae74'], // green
    ['#e6f9d7', '#b5e98a', '#6ab85b'], // lime
    ['#f9f4e1', '#f8e359', '#d29d09'], // yellow
    ['#ffead1', '#ffcb62', '#d68400'], // gold
    ['#ffe5c5', '#ffa95a', '#ed5b00'], // orange
    ['#f8d2ce', '#f78773', '#e62d42'], // raspberry
    ['#fac7de', '#e973ab', '#e33b6a'], // magenta
    ['#e7c2e8', '#cb78d4', '#9945b5'], // purple
    ['#d5d2f5', '#9e91e8', '#7a59ca'], // violet
    ['#f2eade', '#e3cf9c', '#b08952'], // beige
    ['#e5d6ca', '#be916d', '#785336'], // brown
    ['#d8d7d3', '#c0bfbc', '#6e6d71'], // gray
];

export function avatarColor(text) {
    const bytes = new TextEncoder().encode(text || '');
    let hash = 5381;
    for (const byte of bytes) {
        const signed = byte > 127 ? byte - 256 : byte;
        hash = (Math.imul(hash, 33) + signed) >>> 0;
    }
    const [fg, top, bottom] = AVATAR_COLORS[hash % AVATAR_COLORS.length];
    return { fg, top, bottom };
}
