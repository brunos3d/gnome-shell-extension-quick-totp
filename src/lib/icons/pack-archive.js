/* pack-archive.js
 * Copyright (C) 2026  Bruno Silva
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Read an icon pack out of a ZIP archive: locate pack.json, validate it and
 * extract only the icons it references. Everything in the archive is treated
 * as untrusted input. No GI imports, so the Node tests cover it directly.
 */

import {
    MANIFEST_NAME,
    MAX_ICON_BYTES,
    MAX_MANIFEST_BYTES,
    MAX_PACK_BYTES,
    parseManifest,
} from './icon-pack.js';
import { extractEntry, listEntries } from './zip.js';

// strings will be translated by gettext in the frontend
const _ = (x) => x;

/*
 * pack.json is expected at the root of the archive, as in the aegis-icons
 * release. Archives made by zipping the pack folder itself put everything
 * under one top-level directory, so that layout is accepted too.
 */
export function findManifest(entries) {
    const root = entries.find((e) => e.name === MANIFEST_NAME);
    if (root) return { entry: root, prefix: '' };

    const nested = entries.filter((e) => {
        const parts = e.name.split('/');
        return parts.length === 2 && parts[1] === MANIFEST_NAME;
    });
    if (nested.length === 1) {
        const entry = nested[0];
        return { entry, prefix: entry.name.slice(0, -MANIFEST_NAME.length) };
    }

    throw new Error(_('No pack.json found in the archive.'));
}

/*
 * Returns { pack, files: [{ filename, data }] }, where pack is the validated
 * manifest restricted to the icons present in the archive.
 */
export async function readPackArchive(bytes, inflateRaw) {
    const entries = listEntries(bytes);
    const { entry: manifest_entry, prefix } = findManifest(entries);

    if (manifest_entry.size > MAX_MANIFEST_BYTES)
        throw new Error(_('The icon pack manifest is too large.'));
    const manifest_data = await extractEntry(bytes, manifest_entry, inflateRaw);
    const pack = parseManifest(new TextDecoder('utf-8').decode(manifest_data));

    const by_name = new Map(entries.map((e) => [e.name, e]));
    const icons = [];
    const files = [];
    const seen = new Set();
    let total = 0;

    for (const icon of pack.icons) {
        const entry = by_name.get(prefix + icon.filename);
        if (!entry) continue; // listed in pack.json but missing: skip it
        if (entry.size > MAX_ICON_BYTES) continue;
        icons.push(icon);
        if (seen.has(icon.filename)) continue; // several icons, one file
        seen.add(icon.filename);

        total += entry.size;
        if (total > MAX_PACK_BYTES)
            throw new Error(_('The icon pack is too large.'));

        // Sequential on purpose: keeps memory and CPU use flat.
        // eslint-disable-next-line no-await-in-loop
        const data = await extractEntry(bytes, entry, inflateRaw);
        files.push({ filename: icon.filename, data });
    }

    if (icons.length === 0)
        throw new Error(_('The icon pack does not contain any usable icon.'));

    return { pack: { ...pack, icons }, files };
}
