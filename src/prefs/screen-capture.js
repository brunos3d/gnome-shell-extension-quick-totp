/* screen-capture.js
 * Copyright (C) 2026  Yasar Kahramaner
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Lets the user pick a region of the screen: a screenshot is taken through the
 * XDG Desktop Portal and shown fullscreen, and the user drags a rectangle over
 * it. Everything stays in memory; the selected region is returned as PNG bytes.
 */

import Cairo from 'cairo';
import Gdk from 'gi://Gdk';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';

import { gettext as _ } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import { logDebug } from '../lib/utils/debug.js';

const PORTAL_NAME = 'org.freedesktop.portal.Desktop';
const PORTAL_PATH = '/org/freedesktop/portal/desktop';

// Long enough for the compositor to finish hiding our windows.
const HIDE_DELAY_MS = 400;

/*
 * The interactive portal request is not used on purpose: on GNOME it opens the
 * Shell screenshot UI, which also copies the image to the clipboard, keeps it
 * in ~/Pictures/Screenshots and shows it in a notification. The QR code holds
 * a secret, so we take a plain screenshot and let the user select the region.
 */
function takeScreenshot() {
    const bus = Gio.DBus.session;
    const token = `quick_totp_${GLib.uuid_string_random().replaceAll('-', '_')}`;
    const sender = bus.get_unique_name().slice(1).replaceAll('.', '_');
    const handle = `${PORTAL_PATH}/request/${sender}/${token}`;

    return new Promise((resolve, reject) => {
        const id = bus.signal_subscribe(
            PORTAL_NAME,
            'org.freedesktop.portal.Request',
            'Response',
            handle,
            null,
            Gio.DBusSignalFlags.NONE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                bus.signal_unsubscribe(id);
                const [response, results] = params.recursiveUnpack();
                // 0: success, 1: cancelled by the user, 2: denied or failed
                if (response === 0 && results.uri) resolve(results.uri);
                else if (response === 1) resolve(null);
                else reject(new Error(_('Could not take a screenshot.')));
            },
        );

        bus.call(
            PORTAL_NAME,
            PORTAL_PATH,
            'org.freedesktop.portal.Screenshot',
            'Screenshot',
            new GLib.Variant('(sa{sv})', [
                '',
                {
                    handle_token: GLib.Variant.new_string(token),
                    interactive: GLib.Variant.new_boolean(false),
                },
            ]),
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (e) {
                    logDebug(e);
                    bus.signal_unsubscribe(id);
                    reject(new Error(_('Could not take a screenshot.')));
                }
            },
        );
    });
}

function loadScreenshot(uri) {
    const file = Gio.File.new_for_uri(uri);
    try {
        const [bytes] = file.load_bytes(null);
        return bytes;
    } finally {
        // The portal saved the screenshot to a new file just for this request
        // (GNOME 46 puts it in ~/Pictures); don't leave the secret behind.
        try {
            file.delete(null);
        } catch (e) {
            logDebug(e);
        }
    }
}

function wait(ms) {
    return new Promise((resolve) => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
}

class RegionSelector extends Gtk.Window {
    static {
        GObject.registerClass(this);
    }

    #area;
    #pixbuf;
    #resolve;
    #selection = null;

    constructor(bytes) {
        super({ title: _('Scan QR code from the screen') });
        this.add_css_class('qr-region-selector');

        this.#pixbuf = GdkPixbuf.Pixbuf.new_from_stream(
            Gio.MemoryInputStream.new_from_bytes(bytes),
            null,
        );

        const overlay = new Gtk.Overlay();
        this.set_child(overlay);

        overlay.set_child(
            new Gtk.Picture({
                paintable: Gdk.Texture.new_from_bytes(bytes),
                content_fit: Gtk.ContentFit.CONTAIN,
            }),
        );

        this.#area = new Gtk.DrawingArea({
            cursor: Gdk.Cursor.new_from_name('crosshair', null),
        });
        this.#area.set_draw_func((area, cr, width, height) =>
            this.#draw(cr, width, height),
        );
        overlay.add_overlay(this.#area);

        const hint = new Gtk.Label({
            label: _(
                'Drag over the QR code, or press Enter to scan the whole screen. Press Esc to cancel.',
            ),
            halign: Gtk.Align.CENTER,
            valign: Gtk.Align.START,
            margin_top: 24,
            can_target: false,
        });
        hint.add_css_class('osd');
        hint.add_css_class('qr-region-hint');
        overlay.add_overlay(hint);

        const drag = new Gtk.GestureDrag();
        drag.connect('drag-begin', (gesture, x, y) => {
            this.#selection = { x, y, dx: 0, dy: 0 };
        });
        drag.connect('drag-update', (gesture, dx, dy) => {
            Object.assign(this.#selection, { dx, dy });
            this.#area.queue_draw();
        });
        drag.connect('drag-end', () => this.#finish());
        this.#area.add_controller(drag);

        const keys = new Gtk.EventControllerKey();
        keys.connect('key-pressed', (controller, keyval) => {
            switch (keyval) {
                case Gdk.KEY_Escape:
                    this.close();
                    return true;
                case Gdk.KEY_Return:
                case Gdk.KEY_KP_Enter:
                    this.#select(0, 0, this.#pixbuf.width, this.#pixbuf.height);
                    return true;
                default:
                    return false;
            }
        });
        this.add_controller(keys);
    }

    on_close_request() {
        this.#resolve?.(null);
        this.#resolve = null;
        this.#pixbuf = null;
        return false;
    }

    choose() {
        this.fullscreen();
        this.present();

        return new Promise((resolve) => {
            this.#resolve = resolve;
        });
    }

    // Where the picture shows the screenshot, in widget coordinates.
    #imageBox() {
        const width = this.#area.get_width();
        const height = this.#area.get_height();
        const scale = Math.min(
            width / this.#pixbuf.width,
            height / this.#pixbuf.height,
        );
        return {
            scale,
            x: (width - this.#pixbuf.width * scale) / 2,
            y: (height - this.#pixbuf.height * scale) / 2,
        };
    }

    #selectionRect() {
        const { x, y, dx, dy } = this.#selection;
        return {
            x: Math.min(x, x + dx),
            y: Math.min(y, y + dy),
            width: Math.abs(dx),
            height: Math.abs(dy),
        };
    }

    #draw(cr, width, height) {
        cr.setSourceRGBA(0, 0, 0, 0.4);
        cr.rectangle(0, 0, width, height);
        if (this.#selection) {
            const r = this.#selectionRect();
            cr.setFillRule(Cairo.FillRule.EVEN_ODD);
            cr.rectangle(r.x, r.y, r.width, r.height);
            cr.fill();

            cr.setSourceRGBA(1, 1, 1, 1);
            cr.setLineWidth(1);
            cr.rectangle(r.x + 0.5, r.y + 0.5, r.width - 1, r.height - 1);
            cr.stroke();
        } else {
            cr.fill();
        }
        cr.$dispose();
    }

    #finish() {
        const r = this.#selectionRect();
        const box = this.#imageBox();

        // Map the selection to screenshot pixels, clamped to the image.
        const x0 = Math.max(0, Math.floor((r.x - box.x) / box.scale));
        const y0 = Math.max(0, Math.floor((r.y - box.y) / box.scale));
        const x1 = Math.min(
            this.#pixbuf.width,
            Math.ceil((r.x + r.width - box.x) / box.scale),
        );
        const y1 = Math.min(
            this.#pixbuf.height,
            Math.ceil((r.y + r.height - box.y) / box.scale),
        );

        // A click or a tiny drag is not a selection; let the user try again.
        if (x1 - x0 < 8 || y1 - y0 < 8) {
            this.#selection = null;
            this.#area.queue_draw();
            return;
        }

        this.#select(x0, y0, x1 - x0, y1 - y0);
    }

    #select(x, y, width, height) {
        const region = this.#pixbuf.new_subpixbuf(x, y, width, height);
        const [, png] = region.save_to_bufferv('png', [], []);
        this.#resolve(new GLib.Bytes(png));
        this.#resolve = null;
        this.close();
    }
}

/**
 * Hides `windows`, takes a screenshot and lets the user select a region of it.
 *
 * @param {Gtk.Window[]} windows - Windows to hide while the screenshot is taken.
 * @returns {Promise<GLib.Bytes|null>} PNG bytes of the region, or null if the
 *     user cancelled.
 */
export async function selectScreenRegion(windows) {
    windows.forEach((w) => (w.visible = false));
    try {
        await wait(HIDE_DELAY_MS);
        const uri = await takeScreenshot();
        if (!uri) return null;
        const selector = new RegionSelector(loadScreenshot(uri));
        return await selector.choose();
    } finally {
        windows.forEach((w) => w.present());
    }
}
