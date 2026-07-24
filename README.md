# ropro-patcher

Basically gives you free RoPro Rex after patching.

## Download

Download the versioned `ropro-v<version>.zip` from the
[latest release](https://github.com/namecallfilter/ropro-patcher/releases/latest), then extract it before loading it as
an unpacked extension. All versions are available on the
[Releases page](https://github.com/namecallfilter/ropro-patcher/releases).

## Build locally

[Install Bun](https://bun.sh/docs/installation), then run:

```bash
bun install
bun run patch
```

The default mode writes an unpacked extension with `manifest.json` at its root:

```text
dist/ropro/
```

ZIP mode:

```bash
bun run patch --zip
```

`--zip` writes `dist/ropro.zip`. Use `--output <path>` to choose the exact output
and `--force` to replace it.

The patcher removes the Chrome Web Store `update_url` and `_metadata` because the
store metadata is invalid after modifying `background.js`.

## Install in Chromium

1. Open `chrome://extensions` (or the equivalent page in your Chromium browser).
2. Enable **Developer mode**.
3. Choose **Load unpacked** and select the extracted release directory, or `dist/ropro` if you built it locally.

Keep the selected unpacked directory in place. After rebuilding it, use the
extension page's reload button or fully restart the browser.
