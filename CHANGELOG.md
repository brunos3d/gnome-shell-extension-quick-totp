# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Scan QR code from the screen** button in the secret dialog, next to the
  paste and camera buttons. It takes a screenshot through the XDG Desktop
  Portal, lets you drag over the QR code, and reads it with the configured QR
  reader. The screenshot never reaches the clipboard, and the file the portal
  writes is deleted right away.

### Changed

- Reading a QR code from the clipboard or the screen with no QR reader set no
  longer just shows an error: when ZBar is installed, it asks whether to
  use `zbarimg`, and otherwise explains how to install it.

## [1.2.0] - 2026-12-01

### Added

- Issuer icons (#12). Import an icon pack in the Aegis format, such as
  `aegis-icons.zip`, from **Settings → Issuer Icons**, and every entry in the
  panel menu and the preferences window shows its issuer's logo. Entries
  without a match show an initials avatar styled like `AdwAvatar`. Icons are
  matched by issuer name, and **Choose Icon…** in an entry's menu picks one by
  hand for that issuer. Packs are stored in
  `~/.local/share/quick-totp/icon-packs`; nothing is bundled or downloaded. See
  `docs/issuer-icons.md`.
- GSettings keys `show-issuer-icons` and `issuer-icon-overrides`.
- **Unlock when the menu opens** option (GSettings key `unlock-on-open`, off
  by default). When the OTP secrets are locked, opening the panel menu asks for
  the keyring password right away.

### Changed

- **Lock OTP secrets** and **Unlock OTP secrets...** no longer close the panel
  menu: the list is cleared or filled in place. When the keyring password
  prompt closes the menu, the menu reopens with the codes once the secrets are
  unlocked, so a second click on the panel icon is no longer needed.
- New README cover and a screenshot gallery in `docs/screenshots/` (#18).

### Fixed

- The "Backup & Restore" group in the preferences had no title, and GTK logged
  `Failed to set text 'Backup & Restore' from markup`. The title is now
  escaped before being set as markup.

## [1.1.4] - 2026-12-01

### Fixed

- Locking, unlocking and checking the lock state of the OTP keyring failed
  with `No such secret item at path: /org/freedesktop/secrets/collection/login/N`
  when any collection in the keyring had a broken item, even one unrelated to
  this extension. The OTP collection is now read without loading the items of
  every collection (#10).
- `lockOTPCollection()` and `unlockOTPCollection()` always reported failure
  because they compared the `[count, objects]` result array with zero.

## [1.1.3]

### Fixed

- Panel menu rows failed to build on GNOME Shell 51 with
  `No property vertical on StBoxLayout`, which broke the OTP list.

### Changed

- The panel item's text box now sets its orientation through
  `Clutter.Orientation` on GNOME Shell 48 and newer, matching the guide's
  GNOME 48 migration, since the `vertical` property of St widgets was removed
  in GNOME Shell 51. Older shells keep using `vertical`, which is guarded at
  runtime so GNOME Shell 45–47 stays supported.

## [1.1.2] - 2026-07-30

### Fixed

- Extended the `QUICK_TOTP_DEBUG=1` logging gate from 1.1.1 to the panel
  indicator and the Backup & Restore group, so no extension code writes to the
  logs during normal operation.

### Changed

- The gated logger now lives in a shared module (`src/lib/utils/debug.js`)
  instead of per-file copies.

## [1.1.1] - 2026-07-30

### Fixed

- Gated the diagnostic logging in the preferences behind the
  `QUICK_TOTP_DEBUG=1` environment flag, so normal operation stays quiet in
  the logs (EGO warning about excessive ungated console logging).

## [1.1.0] - 2026-07-30

Addresses the extensions.gnome.org review feedback and adopts the
[GJS style guide](https://gjs.guide/guides/gjs/style-guide.html).

### Changed

- **The QR commands no longer have default values.** The QR generator, reader
  and scanner commands in the preferences are empty until you configure them.
  Using a QR feature without a configured command shows an error pointing to
  the Options section, and the tooltips and schema descriptions suggest the
  previously bundled commands (`qrencode`, `zbarimg`, `zbarcam`) as examples.
  Existing installs that customized these settings keep their values.
- Reorganized the source tree by process: `src/shell/` runs only in
  gnome-shell, `src/prefs/` only in the preferences dialog, and `src/lib/` is
  shared, following the review guidelines on process isolation.
- Class initialization now only registers the GType; widget actions are set up
  per instance.
- Adopted the GJS style guide tooling: `.editorconfig`, Prettier with 4-space
  indentation and single quotes, and the guide's ESLint configuration
  (`npm run lint`). The code passes with zero errors.
- Logging uses `console.error()` instead of the deprecated `logError()`.

### Fixed

- Removed unnecessary optional call checks and unused code flagged by the
  review, and a redundant page removal when closing the preferences window.
- A version bump now rebuilds the extension pack (`metadata.json` was missing
  from the Makefile dependencies).

## [1.0.0] - 2026-07-13

First release of **Quick TOTP**, an independently maintained fork of the original
[TOTP](https://github.com/dkosmari/gnome-shell-extension-totp) extension by
Daniel Kosmari. It establishes the fork's own identity, modernizes the code and
documentation, and adds comprehensive import & export — while keeping the
lightweight experience of the original.

### Added

- **Scrollable OTP list** in the panel menu, capped to a sensible fraction of the
  screen height so long lists never overflow the display.
- **Search / filter field** that focuses automatically when the menu opens and
  filters entries live by issuer, account, and other non-secret attributes.
- **Show / hide codes toggle** to mask all codes at once.
- **Live countdown** for every TOTP entry, with a subtle circular progress ring
  that changes color as the code nears expiry.
- **Full keyboard navigation**: Arrow keys and Tab move between the search field
  and entries, Enter copies the focused (or first matching) code, and Escape
  clears the search before closing the menu.
- **Empty and no-match states** with clear messaging.
- **Comprehensive import**: `otpauth://` URIs (single/multiple/QR), URI-list
  files, Google Authenticator migration QR codes (`otpauth-migration://`), GNOME
  Authenticator (current and legacy), Aegis (plaintext), andOTP (plaintext),
  FreeOTP+, Bitwarden (unencrypted), Raivo OTP (JSON), and Quick TOTP's own JSON.
  TOTP, HOTP, and Steam tokens are all supported.
- **Comprehensive export**: Quick TOTP JSON, `otpauth://` URI list, GNOME
  Authenticator / andOTP, Aegis (plaintext), FreeOTP+, and per-account QR codes.
- **Backup & Restore** preferences group with a native Adwaita workflow:
  auto-detecting file import with a confirmation summary, and per-format export
  with an unencrypted-file warning.
- **Remove all secrets** action, with a confirmation dialog, in the preferences
  window.
- A clean, toolkit-agnostic import/export engine under `src/io/` (shared model,
  parsers, serializers, validators, format registry, and services), with a
  minimal built-in Base64 and Protobuf decoder — no new runtime dependencies.
- A dependency-free test suite (`npm test`) covering parsers, serializers,
  round-trips, validation, malformed input, and scaling (up to 1000 accounts).
- Project documentation: `README`, `DISCLAIMER.md`, `SECURITY.md`,
  `CONTRIBUTING.md`, this `CHANGELOG.md`, and `docs/import-export.md`.
- A visual identity (`assets/logo.svg`, `icon.svg`, `social-preview.svg`) and a
  demo screencast.
- npm scripts for building, packing, installing, and development tasks.

### Changed

- Rebranded the project to **Quick TOTP** across metadata, documentation, and
  user-facing strings.
- Adopted a distinct extension identity: UUID `quick-totp@brunosilva.io`,
  GSettings schema `org.gnome.shell.extensions.quick-totp`, and gettext domain
  `quick-totp@brunosilva.io`.
- Extracted a toolkit-agnostic `CodeController` that drives the live
  code-and-countdown behavior, removing duplicated timer logic between the
  preferences window (GTK) and the panel indicator (St/Clutter).
- Refactored the countdown indicator to a thin stroked ring, and refined menu
  typography and spacing to follow GNOME's conventions.
- Reorganized the source tree under `src/` (kebab-case modules) and adopted
  Prettier for consistent formatting.
- Moved the OTP-URI import into the Backup & Restore section and removed the
  unsafe "export all secrets to the clipboard" action.
- Restructured `AUTHORS` to credit the original author and the current
  maintainer, and replaced the legacy Mercurial `.hgignore` with `.gitignore`.

### Security

- Secrets are stored locally in the GNOME Keyring and wiped from memory
  immediately after use; nothing is transmitted to any external server.
- Imported files are treated as untrusted: every account is validated (type,
  algorithm, digits, period/counter, issuer/name, Base32 secret) before being
  stored, invalid entries are reported rather than dropped, and nothing in a file
  is executed.
- Exports are unencrypted and warn before writing; encrypted backup variants are
  intentionally unsupported (documented in `src/io/crypto/`).

### Fixed

- Added defensive error handling for a race where the live-code callback could
  fire after its widgets were destroyed (e.g. while the menu was closing).
- Corrected a typo ("configurablle") in the extension description.

### Compatibility

- The libsecret schema name used to store OTP secrets is intentionally unchanged,
  so secrets created by the original extension are discovered automatically after
  switching to Quick TOTP. See the migration notes in the README.
- Runs on GNOME Shell 45–50.
- All original copyright notices and GPL-3.0-or-later licensing are preserved.
- Import/export concepts and some test fixtures are derived from GNOME
  Authenticator (GPL-3.0-or-later); see `docs/import-export.md`.

[Unreleased]: https://github.com/brunos3d/gnome-shell-extension-quick-totp/compare/v1.2.0...HEAD
[1.2.0]: https://github.com/brunos3d/gnome-shell-extension-quick-totp/releases/tag/v1.2.0
[1.1.4]: https://github.com/brunos3d/gnome-shell-extension-quick-totp/releases/tag/v1.1.4
[1.1.3]: https://github.com/brunos3d/gnome-shell-extension-quick-totp/releases/tag/v1.1.3
[1.1.2]: https://github.com/brunos3d/gnome-shell-extension-quick-totp/releases/tag/v1.1.2
[1.1.1]: https://github.com/brunos3d/gnome-shell-extension-quick-totp/releases/tag/v1.1.1
[1.1.0]: https://github.com/brunos3d/gnome-shell-extension-quick-totp/releases/tag/v1.1.0
[1.0.0]: https://github.com/brunos3d/gnome-shell-extension-quick-totp/releases/tag/v1.0.0
