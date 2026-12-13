# immich-insv360

Interactive 360 playback of **Insta360 `.insv` videos inside [Immich](https://immich.app)**. No conversion and no extra copies.

Immich can store `.insv` files, but plays them as the raw dual-fisheye "goggles" image. This adds a player to Immich's web viewer. When you open an `.insv` video it streams the original from Immich and de-warps the two fisheye lenses onto a sphere live in the browser. Drag to look around, scroll or pinch to zoom, and press play.

- **Two-file recordings** (`VID_…_00_NNN.insv` + `VID_…_10_NNN.insv`, one file per lens, used by 5.7K modes): open either file. The player finds the other one in Immich and plays both in sync.
- **Single-file recordings** (both lenses side by side): work as they are.
- The seam between the lenses is blended. A settings menu adjusts lens field of view, seam blend, starting direction, and stream quality.
- It uses WebGL on the GPU, and falls back to a lower-resolution CPU renderer when the browser has no WebGL.
- "Goggles view" switches back to Immich's normal player for that clip.
- Only the web app is affected. Nothing in Immich's database or library is changed.

## Install (server-side, works in every browser)

Requires Immich running with Docker Compose.

1. Copy the `insv360` folder and `docker-compose.override.yml` into the folder that holds Immich's `docker-compose.yml`.
2. Run:

   ```bash
   docker compose up -d
   ```

3. Hard-reload Immich in your browser (Ctrl+Shift+R) and open an `.insv` video.

Docker Compose merges `docker-compose.override.yml` into Immich's compose file automatically, so Immich's own file stays untouched. The override mounts the `insv360` folder into Immich's web root. On each container start, it adds one `<script>` tag to Immich's `index.html`, then starts Immich normally. Immich upgrades keep working, because the tag is re-added on every start.

If you already have a `docker-compose.override.yml`, merge the `volumes` and `command` keys from this one into it.

**Update:** replace `insv360/insv360.user.js` and reload the browser.
**Uninstall:** delete `docker-compose.override.yml` and run `docker compose up -d`.

## Install (userscript, per browser)

If you'd rather not change the server, install `insv360/insv360.user.js` in [Violentmonkey](https://violentmonkey.github.io/) or [Tampermonkey](https://www.tampermonkey.net/). Change its `@match` line to your Immich address, e.g. `// @match https://photos.example.com/*`.

## Limits

- **Immich mobile apps** are native, so they can't load the player. Mobile *browsers* work, with touch drag and pinch.
- **Bandwidth.** By default the player streams the original files. A 5.7K two-file recording is two high-bitrate streams at once, which is fine on a home network but may buffer remotely. The settings menu has a lighter "Immich playback" option.
- **Decoding.** 5.7K recordings mean two 2880×2880 H.264 videos decoding together. Desktop browsers manage it; older phones may not.
- **No horizon levelling.** The camera's gyro data isn't used, so clips filmed tilted look tilted.
- **One lens missing.** If only one file of a two-file recording is in Immich, half the sphere is black and the player says which file is missing.
- **Shared links.** These play single-file recordings fully. For two-file recordings they show one lens, because a shared link can't search for the matching file.
- **Two video tracks in one file.** Some camera modes store both lenses this way. Browsers play only the first track, so these show one lens.
- **Projection.** It uses a plain equidistant fisheye model (about 200° per lens by default) with a blended seam. That isn't Insta360 Studio's calibrated optical-flow stitching, so close objects at the seam can look doubled.
- **Immich layout.** The player hooks into Immich's web viewer (`#immich-asset-viewer`). A major Immich UI change could need an update.

## WebGL / hardware acceleration

If the player shows a note about reduced quality, the browser isn't providing WebGL. In Chrome, enable *Settings → System → Use graphics acceleration when available* and check `chrome://gpu`. In Firefox, check that `webgl.disabled` is `false` in `about:config`. HTTPS isn't required.

## `._` files

Files named like `._VID_…insv` are macOS AppleDouble metadata, created when footage is copied through a Mac. They are about 4 KB, contain no video, and can be deleted. The player ignores them.

## Optional converter

`converter/` is a separate background service for people who also want stitched copies, e.g. to watch in the mobile app or share outside Immich. Through the Immich API it:

1. finds `.insv` recordings
2. stitches them with ffmpeg into equirectangular MP4s tagged as 360 (Immich's built-in 360 viewer picks these up)
3. uploads them with the original date
4. stacks the originals underneath

The originals are never modified. It isn't needed for the in-browser player.

```bash
cd converter
cp .env.example .env   # set IMMICH_API_KEY and UPLOAD_LOCATION
docker compose run --rm -e DRY_RUN=1 insv360-converter --once   # see what it would do
docker compose up -d --build
```

API key permissions: `asset.read`, `asset.upload`, `asset.download`, `stack.create` (plus `asset.update` for `HIDE_ORIGINALS=archive`, `asset.delete` for `APPLEDOUBLE=trash`). Stitching runs on the CPU and takes roughly as long as, or longer than, the footage itself. All settings are in `.env.example`.

## How it works

The player runs in the page:

1. It watches Immich's URL for an open asset.
2. It looks the asset up through Immich's API, using the browser's existing session.
3. If the asset is an `.insv`, it finds the partner lens file and pauses Immich's native player.
4. It overlays a canvas. Each frame, a fragment shader turns the view direction of every screen pixel into coordinates on the matching fisheye image and blends the two lenses across the seam.

## License

MIT
