/* icon-pack-install.js
 * Copyright (C) 2026  Bruno Silva
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Installs and removes issuer icon packs. Only the preferences process uses
 * this module, never gnome-shell.
 *
 * An import is written to a hidden ".import-*" directory first and moved into
 * place at the end, so a failed or interrupted import never leaves a half
 * written pack where the indicator would pick it up.
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import { MANIFEST_NAME, MAX_ICON_BYTES } from '../lib/icons/icon-pack.js';
import { getIconPacksDir } from '../lib/icons/icon-store.js';
import { readPackArchive } from '../lib/icons/pack-archive.js';
import { logDebug } from '../lib/utils/debug.js';

Gio._promisify(
    Gio.File.prototype,
    'load_contents_async',
    'load_contents_finish',
);
Gio._promisify(
    Gio.File.prototype,
    'replace_contents_bytes_async',
    'replace_contents_finish',
);
Gio._promisify(
    Gio.InputStream.prototype,
    'read_bytes_async',
    'read_bytes_finish',
);

// A zip file of the aegis-icons size is ~1 MB; refuse anything absurd
// before reading it into memory.
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;

// strings will be translated by gettext in the frontend
const _ = (x) => x;

/*
 * Inflate raw DEFLATE data with GLib's zlib converter. Reading stops one byte
 * past the per-icon limit, so a "zip bomb" entry cannot balloon in memory;
 * the size check in zip.js then rejects it.
 */
async function inflateRaw(data) {
    const stream = new Gio.ConverterInputStream({
        base_stream: Gio.MemoryInputStream.new_from_bytes(new GLib.Bytes(data)),
        converter: new Gio.ZlibDecompressor({
            format: Gio.ZlibCompressorFormat.RAW,
        }),
    });
    const chunks = [];
    let total = 0;
    try {
        while (total <= MAX_ICON_BYTES) {
            // eslint-disable-next-line no-await-in-loop
            const bytes = await stream.read_bytes_async(
                64 * 1024,
                GLib.PRIORITY_DEFAULT,
                null,
            );
            const chunk = bytes.toArray();
            if (chunk.length === 0) break;
            chunks.push(chunk);
            total += chunk.length;
        }
    } finally {
        stream.close(null);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
    }
    return out;
}

function ensureDirectory(dir) {
    try {
        dir.make_directory_with_parents(null);
    } catch (e) {
        if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS)) throw e;
    }
}

function deleteRecursive(file) {
    const info = file.query_info(
        'standard::type',
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
        null,
    );
    if (info.get_file_type() === Gio.FileType.DIRECTORY) {
        const children = file.enumerate_children(
            'standard::name',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            null,
        );
        let child;
        while ((child = children.next_file(null)))
            deleteRecursive(children.get_child(child));
        children.close(null);
    }
    file.delete(null);
}

// The manifest as written to disk: the Aegis format, restricted to the icons
// that were actually extracted.
function serializeManifest(pack) {
    return JSON.stringify(
        {
            uuid: pack.uuid,
            name: pack.name,
            version: pack.version,
            icons: pack.icons.map((icon) => ({
                name: icon.name,
                filename: icon.filename,
                category: icon.category,
                issuer: icon.issuers,
            })),
        },
        null,
        2,
    );
}

/*
 * Import an icon pack from a ZIP archive (Gio.File). Replaces an installed
 * pack with the same uuid, so importing a newer aegis-icons release updates
 * it in place. Returns the validated pack.
 */
export async function installIconPackArchive(file) {
    const info = file.query_info(
        'standard::size',
        Gio.FileQueryInfoFlags.NONE,
        null,
    );
    if (info.get_size() > MAX_ARCHIVE_BYTES)
        throw new Error(_('The file is too large to be an icon pack.'));

    const [bytes] = await file.load_contents_async(null);
    const { pack, files } = await readPackArchive(bytes, inflateRaw);

    const root = getIconPacksDir();
    ensureDirectory(root);

    const staging = root.get_child(`.import-${GLib.uuid_string_random()}`);
    staging.make_directory(null);

    try {
        const created = new Set();
        for (const { filename, data } of files) {
            const target = staging.resolve_relative_path(filename);
            // isSafeIconPath() already rejects "..", this is a second check.
            if (!target.has_prefix(staging))
                throw new Error(_('The icon pack contains an invalid path.'));
            const parent = target.get_parent();
            if (!created.has(parent.get_path())) {
                ensureDirectory(parent);
                created.add(parent.get_path());
            }
            // eslint-disable-next-line no-await-in-loop
            await target.replace_contents_bytes_async(
                new GLib.Bytes(data),
                null,
                false,
                Gio.FileCreateFlags.REPLACE_DESTINATION,
                null,
            );
        }

        await staging
            .get_child(MANIFEST_NAME)
            .replace_contents_bytes_async(
                new GLib.Bytes(
                    new TextEncoder().encode(serializeManifest(pack)),
                ),
                null,
                false,
                Gio.FileCreateFlags.REPLACE_DESTINATION,
                null,
            );

        const target = root.get_child(pack.uuid);
        if (target.query_exists(null)) {
            const old = root.get_child(`.old-${GLib.uuid_string_random()}`);
            target.move(old, Gio.FileCopyFlags.NONE, null, null);
            staging.move(target, Gio.FileCopyFlags.NONE, null, null);
            try {
                deleteRecursive(old);
            } catch (e) {
                logDebug(e);
            }
        } else {
            staging.move(target, Gio.FileCopyFlags.NONE, null, null);
        }
    } catch (e) {
        try {
            if (staging.query_exists(null)) deleteRecursive(staging);
        } catch (ee) {
            logDebug(ee);
        }
        throw e;
    }

    return pack;
}

export function removeIconPack(pack) {
    // Only ever delete directories inside the icon packs folder.
    if (!pack.dir.has_prefix(getIconPacksDir()))
        throw new Error(_('The icon pack is not in the icon packs folder.'));
    deleteRecursive(pack.dir);
}
