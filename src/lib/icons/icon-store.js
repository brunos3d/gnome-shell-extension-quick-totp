/* icon-store.js
 * Copyright (C) 2026  Bruno Silva
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Loads installed issuer icon packs and resolves the icon for an account.
 * Shared by the panel indicator and the preferences window, so everything
 * here is read-only and asynchronous (no blocking I/O in gnome-shell).
 * Installing and removing packs lives in src/prefs/icon-pack-install.js.
 *
 * Packs are stored outside the extension directory, so they survive
 * extension updates:
 *
 *   ~/.local/share/quick-totp/icon-packs/<pack uuid>/pack.json
 *   ~/.local/share/quick-totp/icon-packs/<pack uuid>/icons/...
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    MANIFEST_NAME,
    MAX_MANIFEST_BYTES,
    avatarText,
    buildIndex,
    matchIcon,
    normalizeIssuer,
    parseIconRef,
    parseManifest,
} from './icon-pack.js';
import { logDebug } from '../utils/debug.js';

Gio._promisify(
    Gio.File.prototype,
    'enumerate_children_async',
    'enumerate_children_finish',
);
Gio._promisify(
    Gio.FileEnumerator.prototype,
    'next_files_async',
    'next_files_finish',
);
Gio._promisify(
    Gio.File.prototype,
    'load_contents_async',
    'load_contents_finish',
);
Gio._promisify(Gio.File.prototype, 'query_info_async', 'query_info_finish');

export const SHOW_ICONS_KEY = 'show-issuer-icons';
export const OVERRIDES_KEY = 'issuer-icon-overrides';

// Override value meaning "no icon, show the initials avatar".
export const OVERRIDE_INITIALS = '';

// Parsed manifests, keyed by pack directory, reused while pack.json is
// unchanged. The indicator reloads packs every time its menu opens. Created
// on first use and dropped by clearIconPackCache() when the extension is
// disabled, so nothing outlives disable().
let cache = null;

export function clearIconPackCache() {
    cache = null;
}

export function getIconPacksDir() {
    return Gio.File.new_for_path(
        GLib.build_filenamev([
            GLib.get_user_data_dir(),
            'quick-totp',
            'icon-packs',
        ]),
    );
}

async function listPackDirs(root) {
    let enumerator;
    try {
        enumerator = await root.enumerate_children_async(
            'standard::name,standard::type',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            GLib.PRIORITY_DEFAULT,
            null,
        );
    } catch (e) {
        if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) return [];
        throw e;
    }

    const dirs = [];
    for (;;) {
        // eslint-disable-next-line no-await-in-loop
        const infos = await enumerator.next_files_async(
            100,
            GLib.PRIORITY_DEFAULT,
            null,
        );
        if (infos.length === 0) break;
        for (const info of infos) {
            // dot-directories are unfinished imports
            if (info.get_file_type() !== Gio.FileType.DIRECTORY) continue;
            if (info.get_name().startsWith('.')) continue;
            dirs.push(enumerator.get_child(info));
        }
    }
    enumerator.close_async(GLib.PRIORITY_DEFAULT, null, null);
    return dirs;
}

async function loadPack(dir) {
    const file = dir.get_child(MANIFEST_NAME);
    try {
        const info = await file.query_info_async(
            'standard::size,time::modified',
            Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT,
            null,
        );
        if (info.get_size() > MAX_MANIFEST_BYTES) return null;

        const mtime = info.get_modification_date_time()?.to_unix() ?? 0;
        const key = dir.get_path();
        cache ??= new Map();
        const cached = cache.get(key);
        if (cached && cached.mtime === mtime) return cached.pack;

        const [contents] = await file.load_contents_async(null);
        const pack = parseManifest(new TextDecoder('utf-8').decode(contents));
        pack.dir = dir;
        cache?.set(key, { mtime, pack });
        return pack;
    } catch (e) {
        logDebug(e);
        return null;
    }
}

/*
 * All valid installed packs, sorted by name. Broken packs are skipped, and a
 * uuid installed twice only counts once.
 */
export async function loadIconPacks() {
    const dirs = await listPackDirs(getIconPacksDir());
    const packs = (await Promise.all(dirs.map(loadPack))).filter(Boolean);
    packs.sort(
        (a, b) =>
            a.name.localeCompare(b.name) ||
            a.dir.get_basename().localeCompare(b.dir.get_basename()),
    );
    const seen = new Set();
    return packs.filter((pack) => {
        if (seen.has(pack.uuid)) return false;
        seen.add(pack.uuid);
        return true;
    });
}

export function iconFile(pack, icon) {
    return pack.dir.resolve_relative_path(icon.filename);
}

// The key used for per-issuer overrides. Falls back to the account name for
// entries without an issuer, the same text the avatar shows.
export function overrideKey(otp) {
    return normalizeIssuer(avatarText(otp));
}

export function getOverrides(settings) {
    return settings.get_value(OVERRIDES_KEY).deepUnpack();
}

// value: an icon reference, OVERRIDE_INITIALS, or null to go back to
// automatic matching.
export function setOverride(settings, otp, value) {
    const key = overrideKey(otp);
    if (!key) return;
    const overrides = getOverrides(settings);
    if (value === null) delete overrides[key];
    else overrides[key] = value;
    settings.set_value(OVERRIDES_KEY, new GLib.Variant('a{ss}', overrides));
}

export class IssuerIconResolver {
    #index;
    #overrides;
    #packs_by_uuid;

    constructor(packs, overrides) {
        this.packs = packs;
        this.#index = buildIndex(packs);
        this.#overrides = overrides;
        this.#packs_by_uuid = new Map(packs.map((p) => [p.uuid, p]));
    }

    // 'auto', 'initials' or 'manual', for the picker.
    modeFor(otp) {
        const value = this.#overrides[overrideKey(otp)];
        if (value === undefined) return 'auto';
        if (value === OVERRIDE_INITIALS) return 'initials';
        return 'manual';
    }

    // A Gio.File with the icon, or null to show the initials avatar.
    resolve(otp) {
        const value = this.#overrides[overrideKey(otp)];
        if (value === OVERRIDE_INITIALS) return null;
        if (value !== undefined) {
            const ref = parseIconRef(value);
            const pack = ref && this.#packs_by_uuid.get(ref.uuid);
            // An override pointing to a removed pack falls back to matching.
            if (pack) return pack.dir.resolve_relative_path(ref.filename);
        }
        const match = matchIcon(this.#index, otp.issuer);
        return match ? iconFile(match.pack, match.icon) : null;
    }
}

/*
 * The resolver for the current settings, or null when issuer icons are off
 * or no pack is installed. In that case the UI keeps its original look.
 */
export async function loadIssuerIcons(settings) {
    if (!settings.get_boolean(SHOW_ICONS_KEY)) return null;
    try {
        const packs = await loadIconPacks();
        if (packs.length === 0) return null;
        return new IssuerIconResolver(packs, getOverrides(settings));
    } catch (e) {
        logDebug(e);
        return null;
    }
}
