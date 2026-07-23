# ropro-patcher

Basically gives you free RoPro Rex after patching.

## Usage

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
3. Choose **Load unpacked** and select `dist/ropro`.

Keep the selected unpacked directory in place. After rebuilding it, use the
extension page's reload button or fully restart the browser.

The ZIP contains the same extension with `manifest.json` at its root. Extract it
before using **Load unpacked**.
