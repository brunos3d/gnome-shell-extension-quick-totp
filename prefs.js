/* prefs.js
 * Copyright (C) 2025  Daniel K. O.
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';

import {
    ExtensionPreferences,
    gettext as _,
} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import * as Base32 from './src/lib/utils/base32.js';
import CodeController from './src/lib/services/code-controller.js';
import HOTP from './src/lib/otp/hotp.js';
import MyAlertDialog from './src/prefs/widgets/my-alert-dialog.js';
import MyEntryRow from './src/prefs/widgets/my-entry-row.js';
import MySpinRow from './src/prefs/widgets/my-spin-row.js';
import * as SecretUtils from './src/lib/services/secret-utils.js';
import TOTP from './src/lib/otp/totp.js';
import { BackupRestoreGroup } from './src/prefs/backup-restore.js';
import {
    IconPickerDialog,
    IssuerIconsGroup,
    makeIssuerAvatar,
} from './src/prefs/issuer-icons.js';
import {
    OVERRIDES_KEY,
    SHOW_ICONS_KEY,
    loadIssuerIcons,
    setOverride,
} from './src/lib/icons/icon-store.js';
import { logDebug } from './src/lib/utils/debug.js';
import { selectScreenRegion } from './src/prefs/screen-capture.js';

Gio._promisify(
    Gio.Subprocess.prototype,
    'communicate_async',
    'communicate_finish',
);
Gio._promisify(
    Gio.Subprocess.prototype,
    'communicate_utf8_async',
    'communicate_utf8_finish',
);
Gio._promisify(Gdk.Clipboard.prototype, 'read_text_async', 'read_text_finish');
Gio._promisify(
    Gdk.Clipboard.prototype,
    'read_texture_async',
    'read_texture_finish',
);

const AlertDialog = Gtk.AlertDialog ?? MyAlertDialog;
Gio._promisify(AlertDialog.prototype, 'choose', 'choose_finish');

const EntryRow = Adw.EntryRow ?? MyEntryRow;

const SpinRow = Adw.SpinRow ?? MySpinRow;

// Parse a user-configured command line from GSettings. The commands have no
// default value, so the user must pick and configure the tools explicitly.
function parseCommand(settings, key) {
    const cmd = settings.get_string(key);
    if (!cmd)
        throw new Error(
            _('No command configured. Set one in the Options section.'),
        );
    const [parsed, args] = GLib.shell_parse_argv(cmd);
    if (!parsed) throw new Error(_('Failed to parse option:') + ` "${key}"`);
    return args;
}

const ZBARIMG_CMD = 'zbarimg --raw --quiet --nodbus -';

/*
 * The QR reader has no default command, so that nothing runs without the
 * user's consent. When none is set but ZBar is installed, offer to use it
 * instead of sending the user to the Options section.
 * Returns the command arguments, or null if the user declined.
 */
async function getQRReaderCommand(settings, root) {
    if (!settings.get_string('qrimage-cmd')) {
        if (!GLib.find_program_in_path('zbarimg'))
            throw new Error(
                _(
                    'No QR reader is set. Install ZBar ("zbar-tools" on Debian and Ubuntu), or set a command in the Options section.',
                ),
            );

        const dialog = new AlertDialog({
            message: _('Use ZBar to read QR codes?'),
            detail: _(
                'No QR reader is set. Quick TOTP can use the installed "zbarimg" command; you can change it later in the Options section.',
            ),
            modal: true,
            default_button: 1,
            cancel_button: 0,
            buttons: [_('_Cancel'), _('_Use ZBar')],
        });
        if ((await dialog.choose(root, null)) !== 1) return null;

        settings.set_string('qrimage-cmd', ZBARIMG_CMD);
    }
    return parseCommand(settings, 'qrimage-cmd');
}

// Feed PNG bytes to the QR reader command and return its output.
async function readQRImage(args, img_bytes) {
    const proc = Gio.Subprocess.new(
        args,
        Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE,
    );

    const [stdout] = await proc.communicate_async(img_bytes, null);
    if (!stdout) return '';

    return new TextDecoder().decode(stdout.get_data());
}

/*
 * Class initialization must only register the GType (see the EGO review
 * guidelines on initialization), so widget actions are installed per instance
 * with a Gio.SimpleActionGroup instead of Gtk's install_action().
 */
function insertActionGroup(widget, prefix, actions) {
    const group = new Gio.SimpleActionGroup();
    for (const { name, parameter_type = null, activate } of actions) {
        const action = new Gio.SimpleAction({
            name: name,
            parameter_type: parameter_type
                ? new GLib.VariantType(parameter_type)
                : null,
        });
        action.connect('activate', activate);
        group.add_action(action);
    }
    widget.insert_action_group(prefix, group);
}

function makeLabel({ issuer, name }) {
    const safe_issuer = GLib.markup_escape_text(issuer, -1);
    const safe_name = GLib.markup_escape_text(name, -1);
    return `${safe_issuer}: ${safe_name}`;
}

function reportError(root, e) {
    logDebug(e);
    try {
        const dialog = new AlertDialog({
            modal: true,
            detail: _(e.message),
            message: _('Error'),
        });
        dialog.show(root);
    } catch (ee) {
        logDebug(ee);
    }
}

function findListBoxChild(start) {
    // Note: use BFS
    const queue = [start];

    while (queue.length > 0) {
        const current = queue.shift();
        if (current instanceof Gtk.ListBox) return current;

        let child = current.get_first_child();
        while (child) {
            queue.push(child);
            child = child.get_next_sibling();
        }
    }

    return null;
}

function makeStringList(...strings) {
    if (!Gtk.check_version(4, 10, 0))
        return new Gtk.StringList({ strings: strings });

    const list = new Gtk.StringList();
    strings.forEach((s) => list.append(s));
    return list;
}

function dict2OTP(dict) {
    if (dict.type === 'TOTP') return new TOTP(dict);
    if (dict.type === 'HOTP') return new HOTP(dict);
    throw new Error(`dict is ${dict}`);
}

function OTP2variant(otp) {
    if (otp.type === 'TOTP')
        return new GLib.Variant('a{sv}', {
            type: GLib.Variant.new_string(otp.type),
            issuer: GLib.Variant.new_string(otp.issuer),
            name: GLib.Variant.new_string(otp.name),
            digits: GLib.Variant.new_uint32(otp.digits),
            period: GLib.Variant.new_uint32(otp.period),
            algorithm: GLib.Variant.new_string(otp.algorithm),
        });
    if (otp.type === 'HOTP')
        return new GLib.Variant('a{sv}', {
            type: GLib.Variant.new_string(otp.type),
            issuer: GLib.Variant.new_string(otp.issuer),
            name: GLib.Variant.new_string(otp.name),
            digits: GLib.Variant.new_uint32(otp.digits),
            counter: GLib.Variant.new_uint32(otp.counter),
            algorithm: GLib.Variant.new_string(otp.algorithm),
        });
    throw new Error(`BUG: otp.type is ${otp.type}`);
}

function variant2OTP(args) {
    return dict2OTP(args.recursiveUnpack());
}

function uri2OTP(uri) {
    try {
        return new TOTP({ uri: uri });
    } catch (e1) {
        try {
            return new HOTP({ uri: uri });
        } catch (e2) {
            throw Error(`1: ${e1}\n2:${e2}`);
        }
    }
}

/*
function adwCheckVersion(req_major, req_minor)
{
    const major = Adw.get_major_version();
    if (major < req_major)
        return false;
    if (major > req_major)
        return true;
    return Adw.get_minor_version() >= req_minor;
}
*/

class ScanQRButton extends Gtk.Button {
    static {
        GObject.registerClass(this);
    }

    #settings;

    constructor(settings) {
        super({
            icon_name: 'camera-photo-symbolic',
            tooltip_text: _('Scan QR code.'),
            valign: Gtk.Align.CENTER,
        });

        this.#settings = settings;
    }

    async on_clicked() {
        try {
            const args = parseCommand(this.#settings, 'qrscan-cmd');

            const proc = Gio.Subprocess.new(
                args,
                Gio.SubprocessFlags.STDOUT_PIPE,
            );

            const [stdout] = await proc.communicate_utf8_async(null, null);
            if (!stdout) return;

            this.activate_action('import.uri', GLib.Variant.new_string(stdout));
        } catch (e) {
            reportError(this.root, e);
        }
    }
}

class PasteButton extends Gtk.Button {
    static {
        GObject.registerClass(this);
    }

    #settings;

    constructor(settings) {
        super({
            icon_name: 'edit-paste-symbolic',
            tooltip_text: _(
                'Paste either the "otpauth://" URI, or the QR code image.',
            ),
            valign: Gtk.Align.CENTER,
        });

        this.#settings = settings;
    }

    async on_clicked() {
        try {
            const clipboard = this.get_clipboard();

            let text = null;

            if (clipboard.formats.contain_mime_type('text/plain;charset=utf-8'))
                text = await clipboard.read_text_async(null);
            else {
                const texture = await clipboard.read_texture_async(null);
                if (!texture) return;

                const args = await getQRReaderCommand(
                    this.#settings,
                    this.root,
                );
                if (!args) return;
                text = await readQRImage(args, texture.save_to_png_bytes());
            }

            if (text)
                this.activate_action(
                    'import.uri',
                    GLib.Variant.new_string(text),
                );
        } catch (e) {
            reportError(this.root, e);
        }
    }
}

class ScanScreenButton extends Gtk.Button {
    static {
        GObject.registerClass(this);
    }

    #settings;

    constructor(settings) {
        const label = _('Scan QR code from the screen');
        super({
            icon_name: 'qr-code-scan-symbolic',
            tooltip_text: label,
            valign: Gtk.Align.CENTER,
        });
        this.update_property([Gtk.AccessibleProperty.LABEL], [label]);

        this.#settings = settings;
    }

    async on_clicked() {
        this.sensitive = false;
        try {
            // Fail early, before the screen is captured.
            const args = await getQRReaderCommand(this.#settings, this.root);
            if (!args) return;

            const dialog = this.root;
            const windows = [dialog.transient_for, dialog].filter(Boolean);
            const img_bytes = await selectScreenRegion(windows);
            if (!img_bytes) return;

            const lines = (await readQRImage(args, img_bytes))
                .split('\n')
                .map((s) => s.trim())
                .filter(Boolean);
            if (lines.length === 0)
                throw new Error(_('No QR code found in the selected area.'));
            if (lines.length > 1)
                throw new Error(
                    _('More than one QR code found. Select only one.'),
                );

            this.activate_action(
                'import.uri',
                GLib.Variant.new_string(lines[0]),
            );
        } catch (e) {
            reportError(this.root, e);
        } finally {
            this.sensitive = true;
        }
    }
}

const TYPE_LIST = ['TOTP', 'HOTP'];
const SECRET_TYPE_LIST = ['Base32', 'Base64'];
const DIGITS_LIST = ['5', '6', '7', '8'];
const PERIOD_LIST = ['15', '30', '45', '60'];
const ALGORITHM_LIST = ['SHA-1', 'SHA-256', 'SHA-384', 'SHA-512'];

class SecretDialog extends Gtk.Dialog {
    static {
        GObject.registerClass(this);
    }

    #resolve;
    #ui = {};

    constructor({ title, otp, settings }) {
        const fields = otp.fields_non_destructive();

        super({
            title: title,
            default_width: 500,
            // WORKAROUND: need header bar, otherwise the dialog is not centered
            use_header_bar: true,
        });

        insertActionGroup(this, 'import', [
            {
                name: 'uri',
                parameter_type: 's',
                activate: (action, arg) => this.importURI(arg.unpack()),
            },
        ]);

        const group = new Adw.PreferencesGroup({
            title: title,
            margin_bottom: 12,
            margin_top: 12,
            margin_start: 12,
            margin_end: 12,
        });
        this.get_content_area().append(group);

        const box = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 6,
        });
        group.set_header_suffix(box);

        box.append(new ScanScreenButton(settings));
        box.append(new PasteButton(settings));
        box.append(new ScanQRButton(settings));

        // UI: type
        this.#ui.type_drop = new Gtk.DropDown({
            model: makeStringList(...TYPE_LIST),
            selected: TYPE_LIST.indexOf(fields.type),
        });

        this.#ui.type_drop.connect('notify::selected-item', () =>
            this.changedOTPtype(),
        );
        this.#ui.type = new Adw.ActionRow({
            title: _('Type'),
            subtitle: _('Select between time-based or counter-based OTP.'),
        });
        this.#ui.type.add_suffix(this.#ui.type_drop);
        group.add(this.#ui.type);

        // UI: issuer
        this.#ui.issuer = new EntryRow({
            title: _('Issuer'),
            text: fields.issuer,
            tooltip_text: _(
                'The name of the organization (Google, Facebook, etc) that issued the OTP.',
            ),
        });
        group.add(this.#ui.issuer);

        // UI: name
        this.#ui.name = new EntryRow({
            title: _('Name'),
            text: fields.name,
        });
        group.add(this.#ui.name);

        // UI: secret
        this.#ui.secret = new EntryRow({
            title: _('Secret'),
            text: fields.secret,
            tooltip_text: _('The shared secret key.'),
        });
        this.#ui.secret_type = new Gtk.DropDown({
            model: makeStringList(...SECRET_TYPE_LIST),
            selected: 0,
            tooltip_text: _('How the secret key is encoded.'),
        });
        this.#ui.secret.add_suffix(this.#ui.secret_type);
        group.add(this.#ui.secret);

        // UI: digits
        this.#ui.digits = new Adw.ComboRow({
            title: _('Digits'),
            title_lines: 1,
            model: makeStringList(...DIGITS_LIST),
            selected: DIGITS_LIST.indexOf(fields.digits),
            tooltip_text: _('How many digits in the code.'),
        });
        group.add(this.#ui.digits);

        // UI: period
        this.#ui.period = new Adw.ComboRow({
            title: _('Period'),
            title_lines: 1,
            subtitle: _('Time between code updates, in seconds.'),
            subtitle_lines: 1,
            model: makeStringList(...PERIOD_LIST),
            selected: PERIOD_LIST.indexOf(fields.period || '30'),
        });
        group.add(this.#ui.period);

        // UI: counter
        const counter = parseInt(fields.counter || '0');
        this.#ui.counter = new SpinRow({
            title: _('Counter'),
            tooltip_text: _(
                'This counter must be synchronized with the server, and it increments every time a code is generated.',
            ),
            adjustment: new Gtk.Adjustment({
                value: counter,
                lower: 0,
                upper: Number.MAX_SAFE_INTEGER,
                step_increment: 1,
                page_increment: 10,
            }),
            numeric: true,
            width_chars: 5,
            value: counter,
        });
        group.add(this.#ui.counter);

        // UI: algorithm
        this.#ui.algorithm = new Adw.ComboRow({
            title: _('Algorithm'),
            title_lines: 1,
            model: makeStringList(...ALGORITHM_LIST),
            selected: ALGORITHM_LIST.indexOf(fields.algorithm),
            tooltip_text: _('The hash algorithm used to generate codes.'),
        });
        group.add(this.#ui.algorithm);

        // UI: confirm/cancel buttons
        this.add_button(_('_Cancel'), Gtk.ResponseType.CANCEL);

        const ok_button = this.add_button(_('_OK'), Gtk.ResponseType.OK);
        ok_button.add_css_class('suggested-action');
        this.set_default_widget(ok_button);

        // make sure the Issuer is focused
        this.#ui.issuer.grab_focus();

        this.changedOTPtype();
    }

    on_close_request() {
        this.#resolve = null;
        this.#ui = null;
        return false;
    }

    on_response(response) {
        this.#resolve(response === Gtk.ResponseType.OK ? this.getOTP() : null);
        this.close();
    }

    getOTP() {
        let secret = this.#ui.secret.text;
        if (this.#ui.secret_type.selected_item.string === 'Base64')
            secret = Base32.encode(GLib.base64_decode(secret));

        const type = this.#ui.type_drop.selected_item.string;
        if (type === 'TOTP')
            return new TOTP({
                issuer: this.#ui.issuer.text,
                name: this.#ui.name.text,
                secret: secret,
                digits: parseInt(this.#ui.digits.selected_item.string),
                period: parseInt(this.#ui.period.selected_item.string),
                algorithm: this.#ui.algorithm.selected_item.string,
            });
        if (type === 'HOTP')
            return new HOTP({
                issuer: this.#ui.issuer.text,
                name: this.#ui.name.text,
                secret: secret,
                digits: parseInt(this.#ui.digits.selected_item.string),
                counter: this.#ui.counter.value,
                algorithm: this.#ui.algorithm.selected_item.string,
            });
        throw new Error(`BUG: type is ${type}`);
    }

    setOTP(otp) {
        const fields = otp.fields();
        this.#ui.type_drop.selected = TYPE_LIST.indexOf(fields.type);
        this.#ui.issuer.text = fields.issuer;
        this.#ui.name.text = fields.name;
        this.#ui.secret.text = fields.secret;
        this.#ui.secret_type.selected = 0;
        this.#ui.digits.selected = DIGITS_LIST.indexOf(
            fields.digits.toString(),
        );
        if ('period' in fields)
            this.#ui.period.selected = PERIOD_LIST.indexOf(
                fields.period.toString(),
            );
        if ('counter' in fields) this.#ui.counter.value = fields.period;
        this.#ui.algorithm.selected = ALGORITHM_LIST.indexOf(fields.algorithm);
    }

    changedOTPtype() {
        if (!this.#ui.type_drop.selected_item) return;
        const type = this.#ui.type_drop.selected_item.string;
        if (type === 'TOTP') {
            this.#ui.counter.visible = false;
            this.#ui.period.visible = true;
        } else if (type === 'HOTP') {
            this.#ui.period.visible = false;
            this.#ui.counter.visible = true;
        } else {
            throw new Error(`BUG: type is ${type}`);
        }
    }

    choose(parent) {
        this.transient_for = parent;
        this.modal = !!parent;
        this.visible = true;

        return new Promise((resolve) => {
            this.#resolve = resolve;
        });
    }

    importURI(uri) {
        try {
            const otp = uri2OTP(uri);
            this.setOTP(otp);
        } catch (e) {
            reportError(this.root, e);
        }
    }
}

class CopyCodeButton extends Gtk.Button {
    static {
        GObject.registerClass(this);
    }

    #controller;
    #label;
    #level;
    #otp;

    constructor(otp) {
        super({
            tooltip_text: _('Copy code to clipboard.'),
            valign: Gtk.Align.CENTER,
        });

        this.#otp = otp;

        const box = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 6,
        });
        this.set_child(box);

        box.append(
            new Gtk.Image({
                icon_name: 'edit-copy-symbolic',
            }),
        );

        this.#label = new Gtk.Label({
            label: _('Unlock'),
            use_markup: false,
            width_chars: 10,
        });
        box.append(this.#label);

        if (this.#otp.type === 'TOTP') {
            this.#level = new Gtk.LevelBar({
                inverted: true,
                max_value: this.#otp.period,
                min_value: 0,
                mode: Gtk.LevelBarMode.CONTINUOUS,
                orientation: Gtk.Orientation.VERTICAL,
            });
            this.#level.add_css_class('totp-code-level');
            this.#level.add_offset_value('full', this.#otp.period);
            this.#level.add_offset_value('high', 10);
            this.#level.add_offset_value('low', 5);

            box.append(this.#level);
        }

        // The countdown/refresh logic is shared with the panel indicator; see
        // code-controller.js.
        this.#controller = new CodeController(
            this.#otp,
            this.render.bind(this),
        );
        this.#controller.start();
    }

    destroy() {
        this.#controller.stop();
    }

    render({ locked, code, remaining, type, error }) {
        if (error) {
            this.sensitive = false;
            return;
        }

        if (locked) {
            if (type === 'TOTP') this.#level.value = 0;
            this.#label.label = _('Unlock');
            this.#label.use_markup = false;
            return;
        }

        if (type === 'TOTP') this.#level.value = remaining;
        this.#label.label = `<tt>${code}</tt>`;
        this.#label.use_markup = true;
    }

    async on_clicked() {
        try {
            this.#otp.secret = await SecretUtils.getSecret(this.#otp);
            const code = this.#otp.code();
            if (this.#otp.type === 'HOTP')
                this.#otp.counter = await SecretUtils.incrementHOTP(this.#otp);
            const arg = new GLib.Variant('(ssb)', [
                code,
                _('OTP code copied to clipboard.'),
                false,
            ]);
            this.activate_action('otp.copy-to-clipboard', arg);
        } catch (e) {
            reportError(this.root, e);
        }
    }
}

class ExportQRWindow extends Gtk.Window {
    static {
        GObject.registerClass(this);
    }

    constructor(parent, img_stream) {
        super({
            transient_for: parent,
            modal: true,
            title: _('QR code'),
        });
        this.add_css_class('qr-export-window');

        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
        });
        this.set_child(box);

        const pbuf = GdkPixbuf.Pixbuf.new_from_stream(img_stream, null);

        const pic = new Gtk.Picture({
            hexpand: true,
            vexpand: true,
            height_request: 400,
            width_request: 400,
        });
        pic.set_pixbuf(pbuf);
        box.append(pic);

        const button = new Gtk.Button({
            label: _('_Close'),
            use_underline: true,
        });
        button.connect('clicked', () => this.close());
        box.append(button);
    }
}

class MoveButton extends Gtk.Button {
    static {
        GObject.registerClass(this);
    }

    #direction;
    #group;
    #row;

    constructor(group, row, direction) {
        super({
            icon_name: direction < 0 ? 'go-up-symbolic' : 'go-down-symbolic',
            tooltip_text:
                direction < 0
                    ? _(
                          'Move this secret up; hold down the SHIFT key to move to the top of the list.',
                      )
                    : _(
                          'Move this secret down; hold down the SHIFT key to move to the bottom of the list.',
                      ),
        });
        this.add_css_class('flat');
        this.add_css_class('otp-sort-button');
        this.#group = group;
        this.#row = row;
        this.#direction = direction;
    }

    destroy() {
        this.#group = null;
        this.#row = null;
    }

    on_clicked() {
        const display = Gdk.Display.get_default();
        const seat = display.get_default_seat();
        const kb = seat.get_keyboard();
        const modifier = kb.modifier_state;
        const shift_pressed = !!(modifier & Gdk.ModifierType.SHIFT_MASK);
        let offset = this.#direction;
        if (shift_pressed) offset *= Infinity;
        this.#group.moveBy(this.#row, offset);
    }
}

class SecretRow extends Adw.ActionRow {
    static {
        GObject.registerClass(this);
    }

    #copy_code_button;
    #down_button;
    #up_button;

    // icons: an IssuerIconResolver, or null when issuer icons are not in use.
    constructor(otp, group, icons) {
        super({
            title: otp.issuer,
            title_lines: 1,
            subtitle: otp.name,
            subtitle_lines: 1,
        });

        this._otp = otp; // used by storeAllRowsOrders()

        // add_prefix() prepends, so the avatar goes first to end up between
        // the move buttons and the title.
        if (icons) this.add_prefix(makeIssuerAvatar(otp, icons));

        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 0,
            homogeneous: true,
        });
        this.add_prefix(box);

        this.#up_button = new MoveButton(group, this, -1);
        this.#down_button = new MoveButton(group, this, +1);
        box.append(this.#up_button);
        box.append(this.#down_button);

        this.#copy_code_button = new CopyCodeButton(otp);
        this.add_suffix(this.#copy_code_button);

        const menu = new Gio.Menu();

        // helper function
        const add_item = (label, action) => {
            const item = new Gio.MenuItem();
            item.set_label(label);
            item.set_action_and_target_value(action, OTP2variant(otp));
            menu.append_item(item);
        };

        add_item(_('_Edit...'), 'otp.edit-secret');

        if (icons) add_item(_('Choose _Icon...'), 'otp.choose-icon');

        add_item(_('_Copy to clipboard'), 'otp.export-secret-clipboard');

        add_item(_('Export to _QR code...'), 'otp.export-secret-qr');

        add_item(_('_Remove'), 'otp.remove-secret');

        this.add_suffix(
            new Gtk.MenuButton({
                icon_name: 'open-menu-symbolic',
                valign: Gtk.Align.CENTER,
                menu_model: menu,
            }),
        );
    }

    destroy() {
        this.#up_button = null;
        this.#down_button = null;

        this.#copy_code_button.destroy();
        this.#copy_code_button = null;
    }

    updateButtons() {
        this.#up_button.sensitive = !!this.get_prev_sibling();
        this.#down_button.sensitive = !!this.get_next_sibling();
    }
}

class ImportURIsDialog extends Gtk.Dialog {
    static {
        GObject.registerClass(this);
    }

    #buffer;
    #resolve;

    constructor(settings) {
        super({
            title: _('Importing "otpauth://" URIs'),
            default_width: 600,
            default_height: 400,
            use_header_bar: true,
        });
        this.add_css_class('import-uris-dialog');

        insertActionGroup(this, 'import', [
            {
                name: 'uri',
                parameter_type: 's',
                activate: (action, arg) => this.importURI(arg.unpack()),
            },
        ]);

        const vbox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 6,
        });
        vbox.add_css_class('import-uris-vbox');
        this.set_child(vbox);

        const hbox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 6,
        });
        vbox.append(hbox);

        const heading = new Gtk.Label({
            label: _(
                'Paste all "otpauth://" URIs you want to import, one per line.',
            ),
            hexpand: true,
        });
        hbox.append(heading);

        hbox.append(new PasteButton(settings));
        hbox.append(new ScanQRButton(settings));

        this.#buffer = new Gtk.TextBuffer();

        const scroll = new Gtk.ScrolledWindow({
            vexpand: true,
            hexpand: true,
            child: new Gtk.TextView({
                monospace: true,
                buffer: this.#buffer,
            }),
        });
        vbox.append(scroll);

        // UI: import/cancel buttons
        this.add_button(_('_Cancel'), Gtk.ResponseType.CANCEL);

        const import_button = this.add_button(
            _('_Import'),
            Gtk.ResponseType.OK,
        );
        import_button.add_css_class('suggested-action');
        this.set_default_widget(import_button);
    }

    on_response(response) {
        this.#resolve(response === Gtk.ResponseType.OK ? this.getText() : null);
        this.close();
    }

    getText() {
        return this.#buffer.text;
    }

    choose(parent) {
        this.transient_for = parent;
        this.modal = !!parent;
        this.visible = true;

        return new Promise((resolve) => {
            this.#resolve = resolve;
        });
    }

    importURI(uri) {
        const iter = this.#buffer.get_end_iter();
        this.#buffer.insert(iter, uri + '\n', -1);
    }
}

class LockButton extends Gtk.Button {
    static {
        GObject.registerClass(this);
    }

    #locked = true;

    constructor(args) {
        super({
            icon_name: 'dialog-password-symbolic',
            ...args,
        });

        this.updateState();
    }

    async updateState() {
        try {
            this.#locked = await SecretUtils.isOTPCollectionLocked();
            if (this.#locked) {
                this.icon_name = 'changes-prevent-symbolic';
                this.tooltip_text = _('Unlock OTP secrets...');
            } else {
                this.icon_name = 'changes-allow-symbolic';
                this.tooltip_text = _('Lock OTP secrets');
            }
        } catch (e) {
            logDebug(e);
        }
    }

    async on_clicked() {
        try {
            if (this.#locked) await SecretUtils.unlockOTPCollection();
            else await SecretUtils.lockOTPCollection();
            await this.updateState();
            this.activate_action('otp.refresh', null);
        } catch (e) {
            reportError(this.root, e);
        }
    }
}

class SecretsGroup extends Adw.PreferencesGroup {
    static {
        GObject.registerClass(this);
    }

    #clipboard_clear_source = 0;
    #icons = null;
    #lock_button;
    #refresh_generation = 0;
    #rows = [];
    #settings;
    #settings_handlers = [];

    constructor(application_id, settings) {
        super({
            title: _('Secrets'),
            description: _('A list of all OTP secrets from the keyring.'),
        });

        insertActionGroup(this, 'otp', [
            {
                name: 'create',
                activate: () => this.createSecret(),
            },
            {
                name: 'refresh',
                activate: () => this.refreshRows(),
            },
            {
                name: 'copy-to-clipboard',
                parameter_type: '(ssb)',
                activate: (action, args) =>
                    this.copyToClipboard(...args.recursiveUnpack()),
            },
            {
                name: 'edit-secret',
                parameter_type: 'a{sv}',
                activate: (action, args) => this.editSecret(variant2OTP(args)),
            },
            {
                name: 'choose-icon',
                parameter_type: 'a{sv}',
                activate: (action, args) => this.chooseIcon(variant2OTP(args)),
            },
            {
                name: 'export-secret-clipboard',
                parameter_type: 'a{sv}',
                activate: (action, args) =>
                    this.exportSecretClipboard(variant2OTP(args)),
            },
            {
                name: 'export-secret-qr',
                parameter_type: 'a{sv}',
                activate: (action, args) =>
                    this.exportSecretQR(variant2OTP(args)),
            },
            {
                name: 'remove-secret',
                parameter_type: 'a{sv}',
                activate: (action, args) =>
                    this.removeSecret(variant2OTP(args)),
            },
        ]);

        const listbox = findListBoxChild(this);
        listbox?.set_sort_func(this.rowSortFunc.bind(this));

        this.#settings = settings;
        // Redraw the avatars when icons are turned on/off or an icon is
        // picked for an issuer.
        for (const key of [SHOW_ICONS_KEY, OVERRIDES_KEY]) {
            this.#settings_handlers.push(
                settings.connect(`changed::${key}`, () => this.refreshRows()),
            );
        }

        const box = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 6,
        });
        this.set_header_suffix(box);

        this.#lock_button = new LockButton({ valign: Gtk.Align.CENTER });
        box.append(this.#lock_button);

        box.append(
            new Gtk.Button({
                icon_name: 'document-new-symbolic',
                tooltip_text: _('Add secret...'),
                action_name: 'otp.create',
                valign: Gtk.Align.CENTER,
            }),
        );

        box.append(
            new Gtk.Button({
                icon_name: 'view-refresh-symbolic',
                tooltip_text: _('Refresh secrets.'),
                action_name: 'otp.refresh',
                valign: Gtk.Align.CENTER,
            }),
        );

        this.refreshRows();
    }

    destroy() {
        this.cancelClipboardClear();
        this.clearRows();
        this.#lock_button = null;
        this.#settings_handlers.forEach((id) => this.#settings.disconnect(id));
        this.#settings_handlers = [];
        this.#settings = null;
        this.#icons = null;
    }

    clearRows() {
        this.#rows.forEach((row) => {
            this.remove(row);
            row.destroy();
        });
        this.#rows = [];
    }

    async refreshRows() {
        // Refreshes can overlap (button, settings change, import). Only the
        // latest one gets to fill the list.
        const generation = ++this.#refresh_generation;
        try {
            const locked = await SecretUtils.isOTPCollectionLocked();
            const [items, icons] = locked
                ? [[], null]
                : await Promise.all([
                      SecretUtils.getOTPItems(),
                      loadIssuerIcons(this.#settings),
                  ]);
            if (generation !== this.#refresh_generation) return;
            this.clearRows();
            this.#icons = icons;
            if (locked) return;
            this.#lock_button.updateState();
            items.forEach((item) => {
                const attr = item.get_attributes();
                const otp = dict2OTP(attr);
                const row = new SecretRow(otp, this, icons);
                this.#rows.push(row);
                this.add(row);
            });
            this.#rows.forEach((r) => r.updateButtons());
        } catch (e) {
            logDebug(e);
        }
    }

    async createSecret() {
        try {
            const dialog = new SecretDialog({
                title: _('Creating new OTP secret'),
                otp: new TOTP(),
                settings: this.#settings,
            });

            const otp = await dialog.choose(this.root);
            if (!otp) return;

            const n = this.#rows.length;
            await SecretUtils.createOTPItem(otp, n);
            this.root?.add_toast(
                new Adw.Toast({ title: _('Created new secret.') }),
            );
            await this.refreshRows();
        } catch (e) {
            reportError(this.root, e);
        }
    }

    async importSecrets() {
        try {
            const dialog = new ImportURIsDialog(this.#settings);
            const text = await dialog.choose(this.root);
            if (!text) return; // canceled or empty text

            const n = this.#rows.length;
            const uris = GLib.Uri.list_extract_uris(text);

            let successes = 0;
            for (let i = 0; i < uris.length; ++i) {
                try {
                    const otp = uri2OTP(uris[i]);
                    // eslint-disable-next-line no-await-in-loop
                    await SecretUtils.createOTPItem(otp, n + i);
                    ++successes;
                } catch (e) {
                    logDebug(e);
                }
            }
            this.root?.add_toast(
                new Adw.Toast({
                    title: _('Imported secrets:') + ` ${successes}`,
                }),
            );

            await this.refreshRows();
        } catch (e) {
            reportError(this.root, e);
        }
    }

    async removeAllSecrets() {
        try {
            const items = await SecretUtils.getOTPItems();
            if (items.length === 0) {
                this.root?.add_toast(
                    new Adw.Toast({
                        title: _('There are no secrets to remove.'),
                    }),
                );
                return;
            }

            const cancel_response = 0;
            const delete_response = 1;
            const dialog = new AlertDialog({
                message: _('Remove all OTP secrets?'),
                detail:
                    _('This permanently deletes all') +
                    ` ${items.length} ` +
                    _('OTP secrets from the keyring. This cannot be undone.'),
                modal: true,
                default_button: cancel_response,
                cancel_button: cancel_response,
                buttons: [_('_Cancel'), _('_Delete All')],
            });

            const response = await dialog.choose(this.root, null);
            if (response !== delete_response) return;

            let removed = 0;
            for (const item of items) {
                try {
                    // eslint-disable-next-line no-await-in-loop
                    await SecretUtils.removeOTPItem(
                        dict2OTP(item.get_attributes()),
                    );
                    ++removed;
                } catch (e) {
                    logDebug(e);
                }
            }

            this.root?.add_toast(
                new Adw.Toast({ title: _('Removed secrets:') + ` ${removed}` }),
            );
            await this.refreshRows();
        } catch (e) {
            reportError(this.root, e);
        }
    }

    // Store the UI order in the keyring as their labels

    async storeOneRowOrder(row) {
        try {
            const idx = this.#rows.indexOf(row);
            const otp = row._otp;
            await SecretUtils.updateOTPOrder(otp, idx);
        } catch (e) {
            logDebug(e);
        }
    }

    async storeAllRowsOrders() {
        try {
            for (let i = 0; i < this.#rows.length; ++i) {
                const otp = this.#rows[i]._otp;
                // eslint-disable-next-line no-await-in-loop
                await SecretUtils.updateOTPOrder(otp, i);
            }
        } catch (e) {
            logDebug(e);
        }
    }

    moveBy(row, offset) {
        const i = this.#rows.indexOf(row);
        if (i === -1)
            throw Error(`Trying to move a row that was not found: ${row}`);

        if (isFinite(offset)) {
            const j = i + offset;
            if (j < 0 || j >= this.#rows.length) return;
            // swap them
            [this.#rows[i], this.#rows[j]] = [this.#rows[j], this.#rows[i]];
            this.storeOneRowOrder(this.#rows[i]); // no await
            this.storeOneRowOrder(this.#rows[j]); // no await
        } else {
            this.#rows.splice(i, 1);
            if (offset < 0) {
                // move all the way to the front
                this.#rows.unshift(row);
            } else {
                // move all the way to the back
                this.#rows.push(row);
            }
            this.storeAllRowsOrders(); // no await
        }

        row.parent.invalidate_sort();
        this.#rows.forEach((r) => r.updateButtons());
    }

    rowSortFunc(rowI, rowJ) {
        const i = this.#rows.indexOf(rowI);
        const j = this.#rows.indexOf(rowJ);
        return i - j;
    }

    copyToClipboard(text, title, sensitive) {
        // this runs outside gnome-shell, so we use GDK
        const display = Gdk.Display.get_default();
        const clipboard1 = display.get_primary_clipboard();
        const clipboard2 = display.get_clipboard();
        clipboard1.set(text);
        clipboard2.set(text);

        this.cancelClipboardClear();

        if (sensitive) {
            const delay = this.#settings.get_uint('clipboard-clear-delay');
            this.#clipboard_clear_source = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                delay * 1000,
                this.clipboardClear.bind(this),
            );
        }

        if (!title) return;

        this.root?.add_toast(new Adw.Toast({ title: title }));
    }

    clipboardClear() {
        this.cancelClipboardClear();
        try {
            const display = Gdk.Display.get_default();
            const clipboard1 = display.get_primary_clipboard();
            const clipboard2 = display.get_clipboard();
            if (clipboard1.local) clipboard1.set(null);
            if (clipboard2.local) clipboard2.set(null);
        } catch (e) {
            logDebug(e);
        }
        return GLib.SOURCE_REMOVE;
    }

    cancelClipboardClear() {
        if (!this.#clipboard_clear_source) return;
        GLib.Source.remove(this.#clipboard_clear_source);
        this.#clipboard_clear_source = 0;
    }

    async editSecret(otp) {
        try {
            otp.secret = await SecretUtils.getSecret(otp);
            if (otp.type === 'HOTP') {
                const item = await SecretUtils.getOTPItem(otp);
                const attr = item.get_attributes();
                otp.counter = parseInt(attr.counter);
            }
            const dialog = new SecretDialog({
                title: _('Editing OTP secret'),
                otp: otp,
                settings: this.#settings,
            });

            const new_otp = await dialog.choose(this.root);
            if (!new_otp) return;

            await SecretUtils.updateOTPItem(otp, new_otp);
            otp.wipe_secret();
            await this.refreshRows();
        } catch (e) {
            reportError(this.root, e);
        }
    }

    async chooseIcon(otp) {
        try {
            const icons = this.#icons;
            if (!icons) return;
            const dialog = new IconPickerDialog({
                otp,
                packs: icons.packs,
                mode: icons.modeFor(otp),
            });
            const result = await dialog.choose(this.root);
            if (!result) return;
            // Saving the override fires changed::, which refreshes the rows.
            setOverride(this.#settings, otp, result.ref);
        } catch (e) {
            reportError(this.root, e);
        }
    }

    async exportSecretClipboard(otp) {
        try {
            otp.secret = await SecretUtils.getSecret(otp);
            const uri = otp.uri();
            this.copyToClipboard(
                uri,
                _('Copied secret URI to clipboard.'),
                true,
            );
        } catch (e) {
            reportError(this.root, e);
        }
    }

    async exportSecretQR(otp) {
        try {
            otp.secret = await SecretUtils.getSecret(otp);
            const uri = otp.uri();

            const te = new TextEncoder();
            const uri_data = te.encode(uri);

            const args = parseCommand(this.#settings, 'qrencode-cmd');

            const proc = Gio.Subprocess.new(
                args,
                Gio.SubprocessFlags.STDIN_PIPE |
                    Gio.SubprocessFlags.STDOUT_PIPE |
                    Gio.SubprocessFlags.STDERR_PIPE,
            );

            /*
             * WORKAROUND: `.communicate_async()` will randomly fail with a broken pipe
             * error, so we have to use the blocking API instead.
             */
            const [, stdout, stderr] = proc.communicate(uri_data, null);

            const status = proc.get_exit_status();
            if (status) {
                if (stderr) {
                    const td = new TextDecoder();
                    const stderr_text = td.decode(stderr.get_data());
                    throw new Error(stderr_text);
                } else throw new Error(`Process exited with status: ${status}`);
            }

            if (!stdout) throw new Error('Empty stdout');

            const img_stream = Gio.MemoryInputStream.new_from_bytes(stdout);
            const export_window = new ExportQRWindow(this.root, img_stream);
            export_window.show();
        } catch (e) {
            reportError(this.root, e);
        }
    }

    async removeSecret(otp) {
        try {
            const cancel_response = 0;
            const delete_response = 1;
            const buttons = [_('_Cancel'), _('_Delete')];
            const label = makeLabel(otp);
            const dialog = new AlertDialog({
                message: _('Deleting OTP secret'),
                detail: _('Deleting secret:') + ` "${label}"`,
                modal: true,
                default_button: delete_response,
                cancel_button: cancel_response,
                buttons: buttons,
            });

            const response = await dialog.choose(this.root, null);
            if (response === delete_response) {
                const success = await SecretUtils.removeOTPItem(otp);
                if (!success)
                    throw new Error(
                        _('Failed to remove secret. Is it locked?'),
                    );
                this.root?.add_toast(
                    new Adw.Toast({
                        title: _('Deleted secret:') + ` "${label}"`,
                    }),
                );
                await this.refreshRows();
                await this.storeAllRowsOrders();
            }
        } catch (e) {
            reportError(this.root, e);
        }
    }
}

class CmdSettingRow extends EntryRow {
    static {
        GObject.registerClass(this);
    }

    #key;
    #settings;

    constructor({ settings, key, ...args }) {
        super(args);
        this.add_css_class('command-entry');

        this.#key = key;
        this.#settings = settings;

        this.#settings.bind(key, this, 'text', Gio.SettingsBindFlags.DEFAULT);

        insertActionGroup(this, 'cmd', [
            {
                name: 'reset',
                activate: () => this.resetSetting(),
            },
        ]);

        this.add_suffix(
            new Gtk.Button({
                icon_name: 'edit-clear-symbolic',
                tooltip_text: _('Clear the command.'),
                action_name: 'cmd.reset',
                valign: Gtk.Align.CENTER,
            }),
        );
    }

    destroy() {
        this.#settings = null;
    }

    resetSetting() {
        this.#settings.reset(this.#key);
    }
}

class OptionsGroup extends Adw.PreferencesGroup {
    static {
        GObject.registerClass(this);
    }

    #qrencode;
    #qrimage;
    #qrscan;

    constructor(settings, onRemoveAll) {
        super({
            title: _('Options'),
        });

        const unlock_row = new Adw.ActionRow({
            title: _('Unlock when the menu opens'),
            subtitle: _(
                'Ask for the keyring password as soon as the panel menu opens, instead of waiting for "Unlock OTP secrets...".',
            ),
        });
        const unlock_switch = new Gtk.Switch({ valign: Gtk.Align.CENTER });
        settings.bind(
            'unlock-on-open',
            unlock_switch,
            'active',
            Gio.SettingsBindFlags.DEFAULT,
        );
        unlock_row.add_suffix(unlock_switch);
        unlock_row.activatable_widget = unlock_switch;
        this.add(unlock_row);

        this.#qrencode = new CmdSettingRow({
            settings: settings,
            key: 'qrencode-cmd',
            title: _('QR generator'),
            tooltip_text:
                _(
                    'This command must read text from standard input, and write an image to the standard output.',
                ) +
                '\n' +
                _('Example:') +
                ' "qrencode --size=10 --output=-"',
        });
        this.add(this.#qrencode);

        this.#qrimage = new CmdSettingRow({
            settings: settings,
            key: 'qrimage-cmd',
            title: _('QR reader'),
            tooltip_text:
                _(
                    'This command must read an image from the standard input, and print the decoded URI to the standard output.',
                ) +
                '\n' +
                _('Example:') +
                ' "zbarimg --raw --quiet --nodbus -"',
        });
        this.add(this.#qrimage);

        this.#qrscan = new CmdSettingRow({
            settings: settings,
            key: 'qrscan-cmd',
            title: _('QR scanner'),
            tooltip_text:
                _(
                    'This command must capture an image from a camera, and print the decoded URI to the standard output.',
                ) +
                '\n' +
                _('Example:') +
                ' "zbarcam --raw --quiet --oneshot"',
        });
        this.add(this.#qrscan);

        const cb_clear_delay = new SpinRow({
            title: _('Clipboard clear delay'),
            subtitle: _(
                'Sensitive data is cleared from the clipboard after this many seconds.',
            ),
            tooltip_text: _(
                'When exporting sensitive data ("otpauth://" URIs) they will be cleared from the clipboard after this time has passed. Authentication codes are not cleared.',
            ),
            adjustment: new Gtk.Adjustment({
                value: 30,
                lower: 1,
                upper: Number.MAX_SAFE_INTEGER,
                step_increment: 1,
                page_increment: 10,
            }),
            numeric: true,
            width_chars: 5,
            value: 30,
        });
        settings.bind(
            'clipboard-clear-delay',
            cb_clear_delay,
            'value',
            Gio.SettingsBindFlags.DEFAULT,
        );

        this.add(cb_clear_delay);

        // Danger zone: permanently remove every stored OTP secret.
        const remove_all_row = new Adw.ActionRow({
            title: _('Remove all secrets'),
            subtitle: _(
                'Permanently delete every OTP secret from the keyring.',
            ),
        });
        const remove_all_button = new Gtk.Button({
            label: _('Remove All'),
            valign: Gtk.Align.CENTER,
        });
        remove_all_button.add_css_class('destructive-action');
        remove_all_button.connect('clicked', () => onRemoveAll());
        remove_all_row.add_suffix(remove_all_button);
        this.add(remove_all_row);
    }

    destroy() {
        this.#qrencode?.destroy();
        this.#qrencode = null;

        this.#qrimage?.destroy();
        this.#qrimage = null;

        this.#qrscan?.destroy();
        this.#qrscan = null;
    }
}

class TOTPPreferencesPage extends Adw.PreferencesPage {
    static {
        GObject.registerClass(this);
    }

    #backup_group;
    #icons_group;
    #options_group;
    #provider;
    #resource;
    #secrets_group;
    #settings;

    constructor(path, application_id, settings) {
        super();

        /*
         * Note: icons need to be loaded from gresource, not from filesystem, in order
         * to be theme-recolored.
         */
        this.#resource = Gio.Resource.load(`${path}/icons.gresource`);
        Gio.resources_register(this.#resource);
        const theme = Gtk.IconTheme.get_for_display(Gdk.Display.get_default());
        const res_path = '/io/brunosilva/quicktotp/icons';
        if (!theme.get_resource_path().includes(res_path))
            theme.add_resource_path(res_path);

        this.#provider = new Gtk.CssProvider();
        this.#provider.load_from_path(`${path}/src/prefs/prefs.css`);
        Gtk.StyleContext.add_provider_for_display(
            Gdk.Display.get_default(),
            this.#provider,
            Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION,
        );

        this.#settings = settings;

        this.#secrets_group = new SecretsGroup(application_id, this.#settings);
        this.add(this.#secrets_group);

        this.#backup_group = new BackupRestoreGroup(
            () => this.#secrets_group?.refreshRows(),
            () => this.#secrets_group?.importSecrets(),
        );
        this.add(this.#backup_group);

        this.#icons_group = new IssuerIconsGroup(this.#settings, () =>
            this.#secrets_group?.refreshRows(),
        );
        this.add(this.#icons_group);

        this.#options_group = new OptionsGroup(this.#settings, () =>
            this.#secrets_group?.removeAllSecrets(),
        );
        this.add(this.#options_group);
    }

    destroy() {
        this.#settings = null;

        if (this.#options_group) {
            this.remove(this.#options_group);
            this.#options_group?.destroy();
            this.#options_group = null;
        }

        if (this.#backup_group) {
            this.remove(this.#backup_group);
            this.#backup_group = null;
        }

        if (this.#icons_group) {
            this.remove(this.#icons_group);
            this.#icons_group = null;
        }

        if (this.#secrets_group) {
            this.remove(this.#secrets_group);
            this.#secrets_group?.destroy();
            this.#secrets_group = null;
        }

        if (this.#provider) {
            Gtk.StyleContext.remove_provider_for_display(
                Gdk.Display.get_default(),
                this.#provider,
            );
            this.#provider = null;
        }

        if (this.#resource) {
            Gio.resources_unregister(this.#resource);
            this.#resource = null;
        }
    }
}

export default class TOTPPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const app = window.get_application();
        const app_id = app?.application_id ?? 'org.gnome.Extensions';

        const page = new TOTPPreferencesPage(
            this.path,
            app_id,
            this.getSettings(),
        );

        window.add(page);
        window.connect('close-request', () => {
            page.destroy();
            return false;
        });
    }
}
