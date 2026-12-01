/* zip.js
 * Copyright (C) 2026  Bruno Silva
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Minimal read-only ZIP parser for importing icon packs. GLib has no ZIP
 * support and the extension must not spawn external tools such as `unzip`,
 * so this reads the central directory directly. Decompression is injected
 * (Gio.ZlibDecompressor under GJS, node:zlib in the tests), which keeps this
 * module free of GI imports.
 *
 * Supported: "stored" (0) and "deflate" (8) entries, which is what zip tools
 * produce by default. Not supported: ZIP64, encryption, multi-disk archives.
 */

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_MIN_SIZE = 22;
const MAX_COMMENT_SIZE = 0xffff;

export const METHOD_STORED = 0;
export const METHOD_DEFLATE = 8;

// strings will be translated by gettext in the frontend
const _ = (x) => x;

function findEndOfCentralDirectory(view) {
    const min = Math.max(0, view.byteLength - EOCD_MIN_SIZE - MAX_COMMENT_SIZE);
    for (let i = view.byteLength - EOCD_MIN_SIZE; i >= min; --i)
        if (view.getUint32(i, true) === EOCD_SIGNATURE) return i;
    throw new Error(_('The file is not a ZIP archive.'));
}

/*
 * List the entries of a ZIP archive. Returns [{ name, method, size,
 * compressedSize, localOffset, encrypted }]. Directory entries are skipped.
 */
export function listEntries(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const eocd = findEndOfCentralDirectory(view);

    const count = view.getUint16(eocd + 10, true);
    const dir_size = view.getUint32(eocd + 12, true);
    const dir_offset = view.getUint32(eocd + 16, true);
    if (count === 0xffff || dir_offset === 0xffffffff)
        throw new Error(_('ZIP64 archives are not supported.'));
    if (dir_offset + dir_size > bytes.byteLength)
        throw new Error(_('The ZIP archive is truncated.'));

    const decoder = new TextDecoder('utf-8');
    const entries = [];
    let pos = dir_offset;
    for (let i = 0; i < count; ++i) {
        if (pos + 46 > bytes.byteLength)
            throw new Error(_('The ZIP archive is truncated.'));
        if (view.getUint32(pos, true) !== CENTRAL_SIGNATURE)
            throw new Error(_('The ZIP archive is corrupted.'));

        const flags = view.getUint16(pos + 8, true);
        const method = view.getUint16(pos + 10, true);
        const compressed_size = view.getUint32(pos + 20, true);
        const size = view.getUint32(pos + 24, true);
        const name_length = view.getUint16(pos + 28, true);
        const extra_length = view.getUint16(pos + 30, true);
        const comment_length = view.getUint16(pos + 32, true);
        const local_offset = view.getUint32(pos + 42, true);

        const name = decoder.decode(
            bytes.subarray(pos + 46, pos + 46 + name_length),
        );
        pos += 46 + name_length + extra_length + comment_length;

        if (name.endsWith('/')) continue;
        entries.push({
            name,
            method,
            size,
            compressedSize: compressed_size,
            localOffset: local_offset,
            encrypted: !!(flags & 0x1),
        });
    }
    return entries;
}

/*
 * The raw (possibly compressed) bytes of an entry. The local header repeats
 * the name and extra field with lengths that may differ from the central
 * directory, so they are read again here.
 */
export function rawEntryData(bytes, entry) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const pos = entry.localOffset;
    if (
        pos + 30 > bytes.byteLength ||
        view.getUint32(pos, true) !== LOCAL_SIGNATURE
    )
        throw new Error(_('The ZIP archive is corrupted.'));
    const name_length = view.getUint16(pos + 26, true);
    const extra_length = view.getUint16(pos + 28, true);
    const start = pos + 30 + name_length + extra_length;
    const end = start + entry.compressedSize;
    if (end > bytes.byteLength)
        throw new Error(_('The ZIP archive is truncated.'));
    return bytes.subarray(start, end);
}

/*
 * Extract one entry. `inflateRaw(Uint8Array) -> Uint8Array | Promise` must
 * decompress raw DEFLATE data (no zlib/gzip header).
 */
export async function extractEntry(bytes, entry, inflateRaw) {
    if (entry.encrypted)
        throw new Error(_('Encrypted ZIP archives are not supported.'));
    const raw = rawEntryData(bytes, entry);
    let data;
    if (entry.method === METHOD_STORED) data = raw;
    else if (entry.method === METHOD_DEFLATE) data = await inflateRaw(raw);
    else throw new Error(_('Unsupported ZIP compression method.'));
    if (data.byteLength !== entry.size)
        throw new Error(_('The ZIP archive is corrupted.'));
    return data;
}
