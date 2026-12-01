/* icons.test.mjs
 * Copyright (C) 2026  Bruno Silva
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { inflateRawSync } from 'node:zlib';

import {
    describe,
    it,
    assert,
    assertEqual,
    assertDeepEqual,
    assertThrows,
} from './lib/harness.js';
import { buildZip } from './lib/zip-builder.js';
import {
    avatarColor,
    buildIndex,
    initials,
    isSafeIconPath,
    makeIconRef,
    matchIcon,
    normalizeIssuer,
    parseIconRef,
    parseManifest,
    searchIcons,
    validateManifest,
} from '../src/lib/icons/icon-pack.js';
import { readPackArchive } from '../src/lib/icons/pack-archive.js';
import { listEntries } from '../src/lib/icons/zip.js';

const UUID = 'c1018b93-4e8c-490a-b575-30dde62a833e';
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"/>';

function icon(name, issuer = [name], category = null) {
    return { name, filename: `icons/${name}.svg`, category, issuer };
}

function pack(icons, extra = {}) {
    return validateManifest({
        uuid: UUID,
        name: 'test',
        version: 1,
        icons,
        ...extra,
    });
}

const inflate = (data) => new Uint8Array(inflateRawSync(data));

async function rejects(promise, pattern) {
    try {
        await promise;
    } catch (e) {
        if (pattern && !pattern.test(e.message))
            throw new Error(`Unexpected error: ${e.message}`);
        return;
    }
    throw new Error('Expected a rejection.');
}

describe('icon pack: normalization and paths', () => {
    it('normalizes case, accents, spaces and punctuation', () => {
        assertEqual(normalizeIssuer('Microsoft Account'), 'microsoftaccount');
        assertEqual(normalizeIssuer('micro-soft  account'), 'microsoftaccount');
        assertEqual(normalizeIssuer('Société Générale'), 'societegenerale');
        assertEqual(normalizeIssuer('京都大学'), '京都大学');
        assertEqual(normalizeIssuer(undefined), '');
    });

    it('accepts relative image paths only', () => {
        assert(isSafeIconPath('icons/1_Primary/GitHub.svg'));
        assert(isSafeIconPath('a.png'));
        assert(!isSafeIconPath('../evil.svg'));
        assert(!isSafeIconPath('icons/../../evil.svg'));
        assert(!isSafeIconPath('/etc/evil.svg'));
        assert(!isSafeIconPath('icons\\evil.svg'));
        assert(!isSafeIconPath('icons//a.svg'));
        assert(!isSafeIconPath('.hidden/a.svg'));
        assert(!isSafeIconPath('icons/script.js'));
        assert(!isSafeIconPath(''));
    });
});

describe('icon pack: manifest', () => {
    it('parses an aegis-icons style manifest', () => {
        const p = parseManifest(
            JSON.stringify({
                uuid: UUID.toUpperCase(),
                name: ' aegis-icons ',
                version: 20260701,
                icons: [icon('GitHub')],
            }),
        );
        assertEqual(p.uuid, UUID);
        assertEqual(p.name, 'aegis-icons');
        assertEqual(p.version, 20260701);
        assertDeepEqual(p.icons[0], {
            name: 'GitHub',
            filename: 'icons/GitHub.svg',
            category: null,
            issuers: ['GitHub'],
        });
    });

    it('rejects manifests without uuid, name or icons', () => {
        assertThrows(() => parseManifest('nope'));
        assertThrows(() => validateManifest([]));
        assertThrows(() => validateManifest({ name: 'x', icons: [] }));
        assertThrows(() =>
            validateManifest({ uuid: '../../x', name: 'x', icons: [] }),
        );
        assertThrows(() => validateManifest({ uuid: UUID, icons: [] }));
        assertThrows(() => validateManifest({ uuid: UUID, name: 'x' }));
    });

    it('drops icons with unsafe or unsupported files', () => {
        const p = pack([
            icon('Good'),
            { name: 'Evil', filename: '../evil.svg', issuer: ['evil'] },
            { name: 'Script', filename: 'a.js', issuer: ['a'] },
            null,
        ]);
        assertDeepEqual(
            p.icons.map((i) => i.name),
            ['Good'],
        );
    });
});

describe('icon pack: matching', () => {
    const index = buildIndex([
        pack([
            icon('Google'),
            icon('Google Cloud'),
            icon('Microsoft'),
            icon('GitHub'),
            icon('X', ['X', 'Twitter']),
            icon('Apple'),
        ]),
    ]);
    const name = (issuer) => matchIcon(index, issuer)?.icon.name ?? null;

    it('matches exact issuers regardless of case and spacing', () => {
        assertEqual(name('github'), 'GitHub');
        assertEqual(name('Git Hub'), 'GitHub');
        assertEqual(name('Twitter'), 'X');
        assertEqual(name('x'), 'X');
    });

    it('matches domain-style issuers', () => {
        assertEqual(name('github.com'), 'GitHub');
        assertEqual(name('accounts.google.com'), 'Google');
    });

    it('matches issuer prefixes, longest key first', () => {
        assertEqual(name('Microsoft account'), 'Microsoft');
        assertEqual(name('Google Cloud Platform'), 'Google Cloud');
        assertEqual(name('Google Workspace'), 'Google');
    });

    it('does not use short keys or mid-string matches', () => {
        assertEqual(name('Xbox'), null); // "X" is too short for a prefix
        assertEqual(name('My Apple ID'), null);
        assertEqual(name(''), null);
        assertEqual(name('Unknown Service'), null);
    });

    it('prefers earlier packs on ties', () => {
        const a = pack([icon('GitHub')], { name: 'a' });
        const b = validateManifest({
            uuid: '00000000-0000-0000-0000-000000000000',
            name: 'b',
            icons: [icon('GitHub')],
        });
        assertEqual(matchIcon(buildIndex([b, a]), 'GitHub').pack.name, 'b');
    });

    it('searches names and issuers for the picker', () => {
        const p = pack([icon('Google'), icon('X', ['X', 'Twitter'])]);
        assertDeepEqual(
            searchIcons([p], 'twit').map((r) => r.icon.name),
            ['X'],
        );
        assertEqual(searchIcons([p], '').length, 2);
    });

    it('round-trips icon references', () => {
        const p = pack([icon('GitHub')]);
        const ref = makeIconRef(p, p.icons[0]);
        assertEqual(ref, `${UUID}/icons/GitHub.svg`);
        assertDeepEqual(parseIconRef(ref), {
            uuid: UUID,
            filename: 'icons/GitHub.svg',
        });
        assertEqual(parseIconRef(`${UUID}/../x.svg`), null);
        assertEqual(parseIconRef('nope'), null);
    });
});

describe('icon pack: avatar fallback', () => {
    it('builds initials like AdwAvatar', () => {
        assertEqual(initials('Kyoto University'), 'KU');
        assertEqual(initials('github'), 'G');
        assertEqual(initials('  Arch Linux Wiki '), 'AW');
        assertEqual(initials('élan vital'), 'ÉV');
        assertEqual(initials(''), '');
    });

    it('picks colors with the g_str_hash rule', () => {
        // Expected values come from libglib's g_str_hash() via ctypes:
        // "GitHub" = 3039441928 (% 14 = 12, brown), "京都大学" = 4105501920
        // (% 14 = 2, green). The second one covers bytes above 127.
        assertEqual(avatarColor('GitHub').top, '#be916d');
        assertEqual(avatarColor('京都大学').top, '#8de6b1');
        assertDeepEqual(avatarColor('a'), avatarColor('a'));
    });
});

describe('icon pack: zip archives', () => {
    const manifest = JSON.stringify({
        uuid: UUID,
        name: 'test',
        version: 3,
        icons: [
            icon('GitHub'),
            icon('Missing'),
            { name: 'Evil', filename: '../evil.svg', issuer: ['evil'] },
        ],
    });

    it('lists deflated and stored entries', () => {
        const zip = buildZip([
            { name: 'a.txt', data: 'hello', store: true },
            { name: 'dir/', data: '', store: true },
            { name: 'b.txt', data: 'world' },
        ]);
        assertDeepEqual(
            listEntries(zip).map((e) => [e.name, e.method]),
            [
                ['a.txt', 0],
                ['b.txt', 8],
            ],
        );
    });

    it('reads a pack with pack.json at the root', async () => {
        const zip = buildZip([
            { name: 'pack.json', data: manifest },
            { name: 'icons/GitHub.svg', data: SVG },
            { name: 'evil.svg', data: SVG },
        ]);
        const { pack: p, files } = await readPackArchive(zip, inflate);
        assertEqual(p.version, 3);
        assertDeepEqual(
            p.icons.map((i) => i.name),
            ['GitHub'],
        );
        assertEqual(files.length, 1);
        assertEqual(new TextDecoder().decode(files[0].data), SVG);
    });

    it('reads a pack nested in a single folder', async () => {
        const zip = buildZip([
            { name: 'my-pack/pack.json', data: manifest },
            { name: 'my-pack/icons/GitHub.svg', data: SVG, store: true },
        ]);
        const { files } = await readPackArchive(zip, inflate);
        assertEqual(files[0].filename, 'icons/GitHub.svg');
    });

    it('rejects archives that are not usable icon packs', async () => {
        await rejects(
            readPackArchive(new Uint8Array(100), inflate),
            /not a ZIP/,
        );
        await rejects(
            readPackArchive(buildZip([{ name: 'x.svg', data: SVG }]), inflate),
            /No pack\.json/,
        );
        await rejects(
            readPackArchive(
                buildZip([{ name: 'pack.json', data: manifest }]),
                inflate,
            ),
            /usable icon/,
        );
        await rejects(
            readPackArchive(
                buildZip([
                    { name: 'pack.json', data: manifest },
                    { name: 'icons/GitHub.svg', data: SVG, flags: 1 },
                ]),
                inflate,
            ),
            /Encrypted/,
        );
        await rejects(
            readPackArchive(
                buildZip([
                    { name: 'pack.json', data: manifest },
                    { name: 'icons/GitHub.svg', data: SVG, size: 3 },
                ]),
                inflate,
            ),
            /corrupted/,
        );
    });
});
