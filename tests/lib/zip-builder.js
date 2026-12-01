/* zip-builder.js
 * Copyright (C) 2026  Bruno Silva
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Builds small ZIP archives in memory for the icon pack tests, so no binary
 * fixtures need to be committed. CRCs are written as computed by node:zlib.
 */

import { Buffer } from 'node:buffer';
import { crc32, deflateRawSync } from 'node:zlib';

// files: [{ name, data: string | Uint8Array, store?: boolean, rawName?: Uint8Array }]
export function buildZip(files) {
    const encoder = new TextEncoder();
    const locals = [];
    const centrals = [];
    let offset = 0;

    for (const file of files) {
        const name = file.rawName ?? encoder.encode(file.name);
        const data =
            typeof file.data === 'string'
                ? encoder.encode(file.data)
                : file.data;
        const method = file.store ? 0 : 8;
        const body = file.store ? data : new Uint8Array(deflateRawSync(data));
        const crc = crc32(data) >>> 0;

        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(file.flags ?? 0, 6);
        local.writeUInt16LE(method, 8);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(body.length, 18);
        local.writeUInt32LE(file.size ?? data.length, 22);
        local.writeUInt16LE(name.length, 26);
        locals.push(local, Buffer.from(name), Buffer.from(body));

        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(file.flags ?? 0, 8);
        central.writeUInt16LE(method, 10);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(body.length, 20);
        central.writeUInt32LE(file.size ?? data.length, 24);
        central.writeUInt16LE(name.length, 28);
        central.writeUInt32LE(offset, 42);
        centrals.push(central, Buffer.from(name));

        offset += 30 + name.length + body.length;
    }

    const dir = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(files.length, 8);
    eocd.writeUInt16LE(files.length, 10);
    eocd.writeUInt32LE(dir.length, 12);
    eocd.writeUInt32LE(offset, 16);

    return new Uint8Array(Buffer.concat([...locals, dir, eocd]));
}
