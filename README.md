# Watermark-Free Sora Beta Extension

This repo contains the browser extension only.

It is meant for beta testers who want to load the extension unpacked in
Brave or Chrome while using the official Watermark-Free Sora helper app.

## What You Need

- Brave or Chrome
- The official helper app from [skye.page](https://www.skye.page/watermark-free-sora/)

## Install The Helper App First

1. Download the helper app from [skye.page](https://www.skye.page/watermark-free-sora/).
2. On macOS, drag `Watermark-Free Sora.app` into `Applications`.
3. Open the helper app once and follow the setup flow.
4. When the Android emulator opens, sign in there with your email and password.

The extension depends on the helper app. It will not work correctly without it.

## Install The Extension In Brave Or Chrome

1. Download this repo as a ZIP or clone it.
2. Extract it if needed.
3. Open `brave://extensions` in Brave or `chrome://extensions` in Chrome.
4. Turn on `Developer mode`.
5. Click `Load unpacked`.
6. Select this folder:

   `watermark-free-sora-extension-beta`

   Make sure you select the folder that contains `manifest.json`.

## Use It

1. Open [sora.chatgpt.com](https://sora.chatgpt.com/).
2. Click the extension icon if you want to check connection status.
3. If setup is not finished yet, use the in-page setup button or the helper app.
4. Once connected, the page tools will let you bulk-save posts, drafts, and cameos.

## Updating

When a new beta build is published:

1. Pull the latest repo changes or download the new ZIP.
2. Replace your local copy of this folder.
3. Go back to `brave://extensions` or `chrome://extensions`.
4. Click the reload button on the Watermark-Free Sora extension card.

## Notes

- This repo is intentionally extension-only.
- The helper app is distributed separately.
- If you downloaded the repo as a ZIP from GitHub, unpack it before using `Load unpacked`.
