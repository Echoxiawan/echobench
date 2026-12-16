# Desktop app and online updates

EchoBench keeps its browser workflow and also provides an Electron desktop shell. The desktop app reuses the same frontend, server, and Appium sessions without modifying the user's existing Node, Appium, JDK, adb, or PATH.

## Local development

```bash
npm ci
npm run desktop:dev
```

`desktop:dev` builds `dist`, `dist-server`, and `dist-desktop`, then starts Electron. The main process:

1. starts the local service through `ELECTRON_RUN_AS_NODE`;
2. sets `ECHOBENCH_DATA_DIR` to Electron's `userData`;
3. sets `ECHOBENCH_APP_ROOT` to the app directory;
4. sets `SCRCPY_SERVER_PATH=resources/scrcpy-server`;
5. when `resources/jre` exists, sets `JAVA_HOME` and `PATH` for child processes only.

It never writes system environment variables and never calls `brew`, `winget`, `apt`, or `npm -g`.

## Packaging

Use the repository's `local-package.sh`:

```bash
# Unpacked app directory for local verification (skips code signing)
./local-package.sh --dir

# Installer for the current OS (DMG on macOS)
./local-package.sh --dist

# Bundle the local JRE as well
./local-package.sh --dist --with-jre
```

Or use Electron Builder directly:

```bash
npx electron-builder --dir
npx electron-builder --mac dmg
```

To bundle a JRE:

```bash
npm run desktop:prepare
npx electron-builder --mac dmg
```

`desktop:prepare` copies `JAVA_HOME` into `resources/jre`. The directory is ignored by Git; CI generates it after `actions/setup-java`.

## Installation

Do not run `EchoBench.app` directly from the DMG. The DMG is a read-only volume; dependency installation, Appium caches, and updates can fail. Drag it to Applications first.

The first launch checks system tools such as JDK, adb, scrcpy, and Xcode. CI installers bundle a pinned Android Platform-Tools release, Electron/Node, Appium, drivers, and scrcpy-server; JDK and Xcode still come from the machine or the environment panel. To bundle a JRE, use `./local-package.sh --dist --with-jre`. For a local package with bundled adb, run `node scripts/prepare-platform-tools.mjs` first.

Electron apps launched from Finder do not inherit the full terminal PATH. EchoBench adds common paths such as `/opt/homebrew/bin` and `/usr/local/bin` to child processes so Homebrew-installed tools can be found.

Windows NSIS installs into a user-writable directory by default; Windows does not check iOS/Xcode and only checks JDK, adb, and Android tools. Linux AppImage is a read-only mount; if Appium caches or the install directory cannot be written, use AppImageLauncher or extract the AppImage into a user-writable directory. CI packages for Windows/Linux bundle a JRE through `desktop:prepare`; local builds need `--with-jre`.

## Runtime layout

```text
EchoBench.app / EchoBench.exe
├── dist/                  # frontend
├── dist-server/           # server
├── dist-desktop/          # Electron main process
├── node_modules/          # production dependencies and Appium drivers
├── resources/
│   ├── platform-tools/    # bundled adb (CI package)
│   ├── scrcpy-server
│   └── jre/               # optional
└── userData/
    ├── logs/
    └── ...
```

`electron-builder.yml` uses `asar: false` so the server and Appium can load drivers and dynamic resources from the real filesystem.

## Online updates

Updates come from GitHub Releases: <https://github.com/Echoxiawan/echobench/releases>

Updates follow a manual three-step flow — check, download, then install and restart — and every step is triggered by the user; nothing checks, downloads, or installs in the background:

- check manually from the menu ("Check for updates…");
- reads the GitHub Releases Atom feed first to avoid the anonymous API limit of 60 requests per hour, falling back to the API only when needed; the GitHub Releases API is used to fill in asset download URLs and the sha256 digest;
- every platform shows the version, release notes, and a platform-specific download URL when an update exists;
- macOS offers "Download update": the app downloads the DMG, verifies its sha256 against the GitHub digest, mounts it and stages the new `EchoBench.app`; after the download finishes, the user explicitly clicks "Install and restart"; the install script waits for old processes to exit, replaces the app, removes quarantine, and reopens it; a staged version of the same release is offered for installation again without re-downloading;
- on other platforms or when no DMG is available, clicking "Open download page" opens the installer download in the browser for manual installation;
- each DMG includes `Install EchoBench.command` as a fallback: double-clicking it quits the old version, installs `EchoBench.app` into Applications, removes quarantine, and opens it;
- no automatic in-place update, no `userData` business data changes, no npm install, and no system tool changes.

Publish a tag:

```bash
git tag -a v0.1.0 -m "## EchoBench v0.1.0"
git push origin v0.1.0
```

The repository does not include an interactive release script. Maintainers may use a local `release-tag.sh` (not committed) to bump the version, edit generated notes, commit, tag, and push.

GitHub Actions builds the Windows/macOS/Linux packages and uploads them to the release. The version is stored in `package.json`; Electron reads it with `app.getVersion()` for update checks.

## Signing policy

The current release is **unsigned** by default so the app can run first:

- macOS: unsigned DMG (includes the `Install EchoBench.command` fallback installer). On first launch, use right-click → Open, run the install script, or remove quarantine; there is no silent auto-update — the app is only replaced after the user confirms "Install and restart".
- Windows: unsigned installer; SmartScreen may show an "Unknown publisher" warning.
- Linux: unsigned AppImage works normally.
- Updates: GitHub Releases are checked manually; macOS supports in-app download and user-confirmed install-and-restart, while other platforms show and open the platform installer download URL.

Manual macOS quarantine removal:

```bash
xattr -dr com.apple.quarantine /Applications/EchoBench.app
```

If an Apple Developer Program individual account becomes available later, add Developer ID signing and notarization, then remove `mac.identity: null` from `electron-builder.yml`. Windows signing can be added later with an OV/EV certificate or a cloud signing service.

## Boundaries

- Xcode cannot be bundled. macOS iOS still requires a user-installed Xcode and WDA signing.
- Windows/Linux support Android only.
- The desktop shell currently runs the server with Electron's embedded Node. A separate pinned Node runtime can be added under `resources/runtime` later.
- Real devices/emulators, Appium sessions, and video still need local verification; CI only builds, signs, and publishes.
