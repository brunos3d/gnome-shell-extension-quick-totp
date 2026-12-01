/* issuer-icons.js
 * Copyright (C) 2026  Bruno Silva
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Preferences UI for issuer icons:
 *   - IssuerIconsGroup: the on/off switch and the installed icon packs;
 *   - IconPickerDialog: picks the icon for one issuer by hand;
 *   - makeIssuerAvatar(): the AdwAvatar shown at the start of a secret row.
 */

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';
import Pango from 'gi://Pango';

import {
    gettext as _,
    ngettext,
} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {
    avatarText,
    makeIconRef,
    searchIcons,
} from '../lib/icons/icon-pack.js';
import {
    OVERRIDE_INITIALS,
    SHOW_ICONS_KEY,
    iconFile,
    loadIconPacks,
} from '../lib/icons/icon-store.js';
import { installIconPackArchive, removeIconPack } from './icon-pack-install.js';
import { logDebug } from '../lib/utils/debug.js';

Gio._promisify(Gtk.FileDialog.prototype, 'open', 'open_finish');
Gio._promisify(Gtk.UriLauncher.prototype, 'launch', 'launch_finish');

const AEGIS_ICONS_URL = 'https://aegis-icons.github.io/';
const AVATAR_SIZE = 32;
const PICKER_ICON_SIZE = 48;
// Render at 2x so icons stay sharp on HiDPI screens.
const RENDER_SCALE = 2;

function iconCount(n) {
    return ngettext('%d icon', '%d icons', n).replace('%d', `${n}`);
}

function loadPaintable(file, size) {
    return Gtk.IconPaintable.new_for_file(file, size, RENDER_SCALE);
}

/*
 * The avatar at the start of a secret row: the issuer logo when one resolves,
 * otherwise AdwAvatar's own initials, which the panel menu imitates.
 */
export function makeIssuerAvatar(otp, icons) {
    const avatar = new Adw.Avatar({
        size: AVATAR_SIZE,
        text: avatarText(otp),
        show_initials: true,
        valign: Gtk.Align.CENTER,
    });
    const file = icons.resolve(otp);
    if (file) {
        try {
            avatar.custom_image = loadPaintable(file, AVATAR_SIZE);
        } catch (e) {
            logDebug(e);
        }
    }
    return avatar;
}

export const IssuerIconsGroup = GObject.registerClass(
    class IssuerIconsGroup extends Adw.PreferencesGroup {
        #onChanged;
        #pack_rows = [];
        #empty_row;
        #import_row;
        #get_row;

        // onChanged() is invoked whenever packs are added or removed, so the
        // secrets list can refresh its avatars.
        constructor(settings, onChanged) {
            super({
                title: _('Issuer Icons'),
                description: _(
                    'Show the logo of each service next to its codes. Icons come from icon packs on this computer; nothing is downloaded.',
                ),
            });
            this.#onChanged = onChanged;

            const show_row = new Adw.ActionRow({
                title: _('Show issuer icons'),
                subtitle: _(
                    'Entries without a matching icon show their initials.',
                ),
            });
            const show_switch = new Gtk.Switch({ valign: Gtk.Align.CENTER });
            settings.bind(
                SHOW_ICONS_KEY,
                show_switch,
                'active',
                Gio.SettingsBindFlags.DEFAULT,
            );
            show_row.add_suffix(show_switch);
            show_row.activatable_widget = show_switch;
            this.add(show_row);

            this.#empty_row = new Adw.ActionRow({
                title: _('No icon packs installed'),
                subtitle: _(
                    'Import an icon pack in the Aegis format, such as the one from aegis-icons.',
                ),
            });
            this.#empty_row.add_prefix(
                new Gtk.Image({ icon_name: 'image-missing-symbolic' }),
            );
            this.add(this.#empty_row);

            this.#import_row = new Adw.ActionRow({
                title: _('Import icon pack…'),
                subtitle: _(
                    'A .zip file with a pack.json. Importing a newer version replaces the old one.',
                ),
                activatable: true,
            });
            this.#import_row.add_prefix(
                new Gtk.Image({ icon_name: 'document-import-symbolic' }),
            );
            this.#import_row.add_suffix(
                new Gtk.Image({ icon_name: 'go-next-symbolic' }),
            );
            this.#import_row.connect('activated', () => this.#importPack());
            this.add(this.#import_row);

            this.#get_row = new Adw.ActionRow({
                title: _('Get icon packs'),
                subtitle: _(
                    'Download aegis-icons.zip from the aegis-icons website (over 1,000 services).',
                ),
                activatable: true,
            });
            this.#get_row.add_prefix(
                new Gtk.Image({ icon_name: 'folder-download-symbolic' }),
            );
            this.#get_row.add_suffix(
                new Gtk.Image({ icon_name: 'adw-external-link-symbolic' }),
            );
            this.#get_row.connect('activated', () => this.#openWebsite());
            this.add(this.#get_row);

            this.refresh();
        }

        async refresh() {
            try {
                const packs = await loadIconPacks();
                this.#pack_rows.forEach((row) => this.remove(row));
                this.#pack_rows = packs.map((pack) => this.#makePackRow(pack));
                // Keep the packs above the action rows: re-add those last.
                this.remove(this.#import_row);
                this.remove(this.#get_row);
                this.#pack_rows.forEach((row) => this.add(row));
                this.add(this.#import_row);
                this.add(this.#get_row);
                this.#empty_row.visible = packs.length === 0;
            } catch (e) {
                logDebug(e);
            }
        }

        #makePackRow(pack) {
            const row = new Adw.ActionRow({
                // Pack names come from untrusted files and row titles use markup.
                title: GLib.markup_escape_text(pack.name, -1),
                subtitle:
                    iconCount(pack.icons.length) +
                    (pack.version
                        ? `  ·  ${_('version')} ${pack.version}`
                        : ''),
            });
            row.add_prefix(
                new Gtk.Image({ icon_name: 'folder-pictures-symbolic' }),
            );
            const remove_button = new Gtk.Button({
                icon_name: 'user-trash-symbolic',
                tooltip_text: _('Remove icon pack'),
                valign: Gtk.Align.CENTER,
            });
            remove_button.add_css_class('flat');
            remove_button.connect('clicked', () => this.#removePack(pack));
            row.add_suffix(remove_button);
            return row;
        }

        async #importPack() {
            try {
                const dialog = new Gtk.FileDialog({
                    title: _('Import icon pack'),
                });
                const filters = new Gio.ListStore({
                    item_type: Gtk.FileFilter,
                });
                const zip_filter = new Gtk.FileFilter({
                    name: _('Icon packs (.zip)'),
                });
                zip_filter.add_suffix('zip');
                zip_filter.add_mime_type('application/zip');
                filters.append(zip_filter);
                dialog.set_filters(filters);

                let file;
                try {
                    file = await dialog.open(this.root, null);
                } catch {
                    return; // dismissed
                }
                if (!file) return;

                this.#import_row.sensitive = false;
                const pack = await installIconPackArchive(file);
                this.#notify(
                    _('Imported icon pack:') +
                        ` ${pack.name} (${iconCount(pack.icons.length)})`,
                );
                await this.refresh();
                this.#onChanged();
            } catch (e) {
                logDebug(e);
                this.#notify(_('Import failed:') + ` ${_(e.message)}`);
            } finally {
                this.#import_row.sensitive = true;
            }
        }

        async #removePack(pack) {
            try {
                removeIconPack(pack);
                this.#notify(_('Removed icon pack:') + ` ${pack.name}`);
                await this.refresh();
                this.#onChanged();
            } catch (e) {
                logDebug(e);
                this.#notify(
                    _('Could not remove the icon pack:') + ` ${_(e.message)}`,
                );
            }
        }

        async #openWebsite() {
            try {
                await new Gtk.UriLauncher({ uri: AEGIS_ICONS_URL }).launch(
                    this.root,
                    null,
                );
            } catch (e) {
                logDebug(e);
            }
        }

        #notify(message) {
            this.root?.add_toast(new Adw.Toast({ title: message, timeout: 5 }));
        }
    },
);

/*
 * Picks the icon for every account of one issuer. choose() resolves to:
 *   { ref: '<uuid>/<file>' }  a specific icon;
 *   { ref: OVERRIDE_INITIALS } always show the initials;
 *   { ref: null }             back to automatic matching;
 *   null                      cancelled.
 */
export const IconPickerDialog = GObject.registerClass(
    class IconPickerDialog extends Adw.Window {
        #resolve = null;
        #packs;
        #results = [];
        #model;
        #search;
        #stack;

        constructor({ otp, packs, mode }) {
            super({
                default_width: 560,
                default_height: 620,
                modal: true,
            });
            this.#packs = packs;
            const issuer = avatarText(otp);

            const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL });
            this.set_content(box);

            const header = new Adw.HeaderBar({
                title_widget: new Adw.WindowTitle({
                    title: _('Choose Icon'),
                    subtitle: issuer,
                }),
            });
            box.append(header);

            this.#search = new Gtk.SearchEntry({
                placeholder_text: _('Search icons…'),
                margin_top: 6,
                margin_bottom: 6,
                margin_start: 12,
                margin_end: 12,
            });
            this.#search.connect('search-changed', () => this.#filter());
            this.#search.connect('activate', () => this.#activate(0));
            box.append(this.#search);

            this.#model = new Gtk.StringList();
            const factory = new Gtk.SignalListItemFactory();
            factory.connect('setup', (f, item) => this.#setupItem(item));
            factory.connect('bind', (f, item) => this.#bindItem(item));
            const grid = new Gtk.GridView({
                model: new Gtk.NoSelection({ model: this.#model }),
                factory,
                min_columns: 3,
                max_columns: 6,
                single_click_activate: true,
            });
            grid.connect('activate', (g, position) => this.#activate(position));

            this.#stack = new Gtk.Stack({ vexpand: true });
            this.#stack.add_named(
                new Gtk.ScrolledWindow({
                    child: grid,
                    hscrollbar_policy: Gtk.PolicyType.NEVER,
                }),
                'grid',
            );
            this.#stack.add_named(
                new Adw.StatusPage({
                    icon_name: 'edit-find-symbolic',
                    title: _('No Icons Found'),
                    description: _(
                        'Try another name, or use the initials instead.',
                    ),
                }),
                'empty',
            );
            box.append(this.#stack);

            const actions = new Gtk.ActionBar();
            const initials_button = new Gtk.Button({
                label: _('Use Initials'),
                tooltip_text: _('Always show the initials for this issuer.'),
            });
            initials_button.connect('clicked', () =>
                this.#finish({ ref: OVERRIDE_INITIALS }),
            );
            const auto_button = new Gtk.Button({
                label: _('Match Automatically'),
                tooltip_text: _(
                    'Pick the icon from the issuer name, as for new entries.',
                ),
            });
            auto_button.connect('clicked', () => this.#finish({ ref: null }));
            if (mode === 'initials')
                initials_button.add_css_class('suggested-action');
            if (mode === 'auto') auto_button.add_css_class('suggested-action');
            actions.pack_start(initials_button);
            actions.pack_end(auto_button);
            box.append(actions);

            // Start with the icons matching the issuer; fall back to the whole
            // list when the issuer matches nothing.
            this.#search.text = searchIcons(packs, issuer).length ? issuer : '';
            this.#filter();
        }

        #setupItem(item) {
            const box = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL,
                spacing: 6,
                margin_top: 6,
                margin_bottom: 6,
                margin_start: 6,
                margin_end: 6,
            });
            box.append(new Gtk.Image({ pixel_size: PICKER_ICON_SIZE }));
            const label = new Gtk.Label({
                ellipsize: Pango.EllipsizeMode.END,
                max_width_chars: 12,
                width_chars: 12,
            });
            label.add_css_class('caption');
            box.append(label);
            item.child = box;
        }

        #bindItem(item) {
            const { pack, icon } = this.#results[parseInt(item.item.string)];
            const image = item.child.get_first_child();
            const label = image.get_next_sibling();
            try {
                image.paintable = loadPaintable(
                    iconFile(pack, icon),
                    PICKER_ICON_SIZE,
                );
            } catch (e) {
                logDebug(e);
                image.icon_name = 'image-missing-symbolic';
            }
            label.label = icon.name;
            item.child.tooltip_text =
                this.#packs.length > 1
                    ? `${icon.name} (${pack.name})`
                    : icon.name;
        }

        #filter() {
            this.#results = searchIcons(this.#packs, this.#search.text);
            const ids = this.#results.map((r, i) => `${i}`);
            this.#model.splice(0, this.#model.get_n_items(), ids);
            this.#stack.visible_child_name = ids.length ? 'grid' : 'empty';
        }

        #activate(position) {
            const result = this.#results[position];
            if (result)
                this.#finish({ ref: makeIconRef(result.pack, result.icon) });
        }

        #finish(value) {
            this.#resolve?.(value);
            this.#resolve = null;
            this.close();
        }

        vfunc_close_request() {
            this.#resolve?.(null);
            this.#resolve = null;
            return super.vfunc_close_request();
        }

        choose(parent) {
            this.transient_for = parent;
            this.present();
            return new Promise((resolve) => {
                this.#resolve = resolve;
            });
        }
    },
);
