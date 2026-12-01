# Issuer icons

Quick TOTP can show the logo of each service next to its codes, in the panel
menu and in the preferences window. Logos come from icon packs you import
once. The extension ships no logos and never downloads anything.

![Issuer icons in the panel menu and in the preferences window](../assets/issuer-icons.png)

## Quick start

1. Download `aegis-icons.zip` from the
   [aegis-icons releases](https://github.com/aegis-icons/aegis-icons/releases/latest)
   (also linked from **Settings → Issuer Icons → Get icon packs**). It covers
   over 1,000 services.
2. Open **Settings → Issuer Icons → Import icon pack…** and pick the zip file.
3. Open the panel menu. Entries whose issuer matches an icon show the logo, and
   the others show an avatar with their initials.

To update the pack later, import the newer zip. A pack with the same `uuid`
replaces the installed one.

## How an icon is chosen

For each entry Quick TOTP looks, in order, for:

1. an icon you picked by hand for that issuer (see below);
2. an icon whose name or issuer list equals the entry's issuer, ignoring case,
   spaces, punctuation and accents (`GitHub`, `github` and `Git Hub` are the
   same);
3. a domain-style issuer reduced to its name (`github.com` and
   `accounts.google.com` match `GitHub` and `Google`);
4. an icon key the issuer starts with, preferring the longest one
   (`Microsoft account` matches `Microsoft`, `Google Cloud Platform` matches
   `Google Cloud`). Keys shorter than three characters only match exactly, so
   `Xbox` does not get the `X` logo.

Matches in the middle of the issuer are not used, because they pick wrong logos
too often. If nothing matches, the entry shows its initials, with the same
colors GNOME uses for `AdwAvatar`.

When more than one pack is installed, packs are checked in alphabetical order
of their names.

## Choosing an icon by hand

Some issuers have names that don't match any icon (`AWS` versus the
`Amazon Web Services` icon, for example). Open the entry's menu in the Secrets
list and select **Choose Icon…**:

![Icon picker](../assets/issuer-icons-picker.png)

- Search and click an icon to use it.
- **Use Initials** always shows the initials avatar for that issuer.
- **Match Automatically** removes your choice and goes back to the rules above.

The choice applies to every entry with the same issuer, and it is stored in the
`issuer-icon-overrides` GSettings key. Nothing is written to the keyring. If you
rename an issuer, its old choice stops applying.

```sh
gsettings --schemadir ~/.local/share/gnome-shell/extensions/quick-totp@brunosilva.io/schemas \
    get org.gnome.shell.extensions.quick-totp issuer-icon-overrides
# {'aws': 'c1018b93-4e8c-490a-b575-30dde62a833e/icons/1_Primary/Amazon Web Services.svg'}
```

## Turning icons off

**Settings → Issuer Icons → Show issuer icons** switches the feature off
without removing any pack. With icons off, or with no pack installed, both menus
look exactly as before, with the copy icon in the panel.

## Where packs are stored

```
~/.local/share/quick-totp/icon-packs/<pack uuid>/pack.json
~/.local/share/quick-totp/icon-packs/<pack uuid>/icons/...
```

The folder is outside the extension directory, so packs survive extension
updates. Removing a pack in the settings deletes its folder. Uninstalling the
extension leaves the folder in place; delete it by hand if you want it gone.

## Making your own pack

Quick TOTP reads the
[Aegis icon pack format](https://github.com/beemdevelopment/Aegis/blob/master/docs/iconpacks.md),
so a pack made for Aegis works here and the other way around. A pack is a zip
file with a `pack.json` at its root (or inside a single top-level folder) and
the icon files it lists:

```
my-icons.zip
├── pack.json
└── icons/
    ├── homelab.svg
    └── company-vpn.png
```

```json
{
    "uuid": "6f1c3a52-9e0d-4b7a-8a3e-2f4d5c6b7a81",
    "name": "My icons",
    "version": 1,
    "icons": [
        {
            "name": "Home Lab",
            "filename": "icons/homelab.svg",
            "category": null,
            "issuer": ["Home Lab", "My Home NAS"]
        },
        {
            "name": "Company VPN",
            "filename": "icons/company-vpn.png",
            "category": null,
            "issuer": ["ACME VPN"]
        }
    ]
}
```

- `uuid` identifies the pack. Generate one with `uuidgen` and keep it when you
  publish a new version, so the import replaces the old one.
- `issuer` lists every issuer name the icon should match. The `name` field is
  matched too.
- Supported image types are SVG, PNG and JPEG. Square images with a transparent
  or circular background look best, since the preferences window crops icons to
  a circle.

```sh
cd my-icons && zip -r ../my-icons.zip pack.json icons
```

## Limits and safety

Imported archives are treated as untrusted input:

- only files listed in `pack.json` are extracted, and only SVG, PNG and JPEG;
- paths that are absolute, contain `..` or start with a dot are rejected;
- each icon is limited to 1 MiB, a pack to 64 MiB and 10,000 icons;
- encrypted and ZIP64 archives are not supported;
- an import is written to a hidden staging folder and moved into place only when
  it completes.

The zip reader is a small built-in parser (`src/lib/icons/zip.js`), so no
external tool such as `unzip` is executed.

## Design notes

Bundling a pack with the extension was rejected: it would add megabytes to every
install, put third-party trademarks in the extensions.gnome.org package, and
tie icon updates to extension releases. Fetching logos from the network on
demand was rejected too: it would tell a remote server which services you use
two-factor authentication with, and it would fail offline. A local, user
imported pack avoids both problems and reuses the format the Aegis community
already maintains.

## Credits

The pack format and the icons in `aegis-icons.zip` come from the
[aegis-icons](https://aegis-icons.github.io/) project and from
[Aegis Authenticator](https://getaegis.app/). The automatic matching rules are
based on Aegis' icon suggestions, adapted to pick a single icon without asking.
Logos remain the trademarks of their respective owners.
