#!/usr/bin/env python3
"""
immich-insv360

Finds Insta360 .insv videos in Immich, stitches their dual-fisheye ("goggles")
footage into a standard equirectangular 360 MP4, tags it as 360 so Immich's web
viewer plays it as an interactive sphere, uploads it, and stacks it on top of
the original .insv file(s). The originals are never modified or deleted.

Supported layouts (detected automatically):
  pair         VID_..._00_NNN.insv + VID_..._10_NNN.insv, one lens per file
               (5.7K mode on ONE X2 / X3 and similar)
  sbs          one file, both lenses side by side (width == 2 x height)
  dual-stream  one file holding two video tracks, one per lens

Also reports (and optionally trashes) macOS "._" AppleDouble files that were
uploaded into Immich by mistake. Those are Finder metadata, not media.
"""

import argparse
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

import requests

# ---------------------------------------------------------------- config ----

def env(name, default=None):
    v = os.environ.get(name)
    return v if v not in (None, "") else default


IMMICH_URL = env("IMMICH_URL", "http://immich_server:2283").rstrip("/")
API_KEY = env("IMMICH_API_KEY")
WORK_DIR = Path(env("WORK_DIR", "/work"))
STATE_FILE = Path(env("STATE_FILE", "/state/state.json"))
SCAN_INTERVAL = int(env("SCAN_INTERVAL", "3600"))          # seconds, 0 = run once
OUTPUT_WIDTH = int(env("OUTPUT_WIDTH", "3840"))            # 3840 = 4K, 5760 = 5.7K
LENS_FOV = float(env("LENS_FOV", "200"))                   # degrees per lens
BLEND_DEG = float(env("BLEND_DEG", "10"))                  # seam feather width, 0 = hard seam
YAW = float(env("YAW", "0"))                               # extra rotation of the result
PITCH = float(env("PITCH", "0"))
ROLL = float(env("ROLL", "0"))
SWAP_LENSES = env("SWAP_LENSES", "0") == "1"               # which lens is the "front" view
CRF = env("CRF", "22")
MAX_BITRATE = env("MAX_BITRATE", "40M")                    # keeps playback smooth over the network
PRESET = env("PRESET", "fast")
VIDEO_ENCODER = env("VIDEO_ENCODER", "libx264")
HIDE_ORIGINALS = env("HIDE_ORIGINALS", "stack")            # stack | archive | none
APPLEDOUBLE = env("APPLEDOUBLE", "report")                 # report | trash
MAX_PER_RUN = int(env("MAX_PER_RUN", "0"))                 # 0 = no limit
DRY_RUN = env("DRY_RUN", "0") == "1"
PREVIEW_SECONDS = float(env("PREVIEW_SECONDS", "0"))       # >0: only convert the first N seconds (testing)

DEVICE_ID = "immich-insv360"
OUT_SUFFIX = "_360_preview.mp4" if PREVIEW_SECONDS > 0 else "_360.mp4"

log = logging.getLogger("insv360")

NAME_RE = re.compile(r"^(?P<prefix>.+?)_(?P<lens>00|10)_(?P<num>\d+)\.insv$", re.IGNORECASE)


# ------------------------------------------------------------- immich api ----

class Immich:
    def __init__(self, url, key):
        self.url = url + "/api"
        self.s = requests.Session()
        self.s.headers.update({"x-api-key": key, "Accept": "application/json"})

    def _req(self, method, path, **kw):
        r = self.s.request(method, self.url + path, timeout=kw.pop("timeout", 120), **kw)
        if r.status_code >= 400:
            raise RuntimeError(f"{method} {path} -> {r.status_code}: {r.text[:500]}")
        return r.json() if r.content and "json" in r.headers.get("content-type", "") else None

    def version(self):
        return self._req("GET", "/server/version")

    def search(self, file_name, **extra):
        """All non-trashed assets whose original file name contains file_name."""
        out, page, cursor = [], 1, None
        while True:
            body = {"originalFileName": file_name, "size": 1000, "withStacked": True, **extra}
            if cursor:
                body["cursor"] = cursor
            else:
                body["page"] = page
            res = self._req("POST", "/search/metadata", json=body)
            assets = res["assets"]
            out.extend(assets["items"])
            if assets.get("nextCursor"):
                cursor = assets["nextCursor"]
            elif assets.get("nextPage"):
                page = int(assets["nextPage"])
            else:
                return out

    def download(self, asset_id, dest):
        with self.s.get(f"{self.url}/assets/{asset_id}/original", stream=True, timeout=600) as r:
            r.raise_for_status()
            with open(dest, "wb") as f:
                shutil.copyfileobj(r.raw, f, 8 * 1024 * 1024)

    def upload(self, path, created_at, modified_at):
        base = {"fileCreatedAt": created_at, "fileModifiedAt": modified_at, "filename": path.name}
        legacy = {"deviceAssetId": f"{DEVICE_ID}-{path.name}", "deviceId": DEVICE_ID}
        last = None
        # Newer Immich dropped deviceAssetId/deviceId, older versions require them.
        for data in (base, {**base, **legacy}):
            with open(path, "rb") as f:
                r = self.s.post(self.url + "/assets", data=data,
                                files={"assetData": (path.name, f, "video/mp4")}, timeout=3600)
            if r.status_code < 400:
                return r.json()
            last = f"{r.status_code}: {r.text[:500]}"
            if r.status_code != 400:
                break
        raise RuntimeError(f"upload failed -> {last}")

    def stack(self, ids):
        return self._req("POST", "/stacks", json={"assetIds": ids})

    def archive(self, ids):
        # Newer Immich: PATCH + visibility. Older: PUT + visibility, or PUT + isArchived.
        for method, body in (("PATCH", {"ids": ids, "visibility": "archive"}),
                             ("PUT", {"ids": ids, "visibility": "archive"}),
                             ("PUT", {"ids": ids, "isArchived": True})):
            try:
                return self._req(method, "/assets", json=body)
            except RuntimeError as e:
                last = e
        raise last

    def trash(self, ids):
        self._req("DELETE", "/assets", json={"ids": ids, "force": False})


# ------------------------------------------------------------------ state ----

def load_state():
    try:
        return json.loads(STATE_FILE.read_text())
    except FileNotFoundError:
        return {}


def save_state(state):
    STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = STATE_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, indent=1, sort_keys=True))
    tmp.replace(STATE_FILE)


# ---------------------------------------------------------------- media -----

def probe(path):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", str(path)],
        check=True, capture_output=True, text=True).stdout
    return json.loads(out)


def video_streams(info):
    return [s for s in info["streams"] if s.get("codec_type") == "video"
            and not s.get("disposition", {}).get("attached_pic")]


def build_filter(mode, width):
    """Filter graph that turns the lens images into one equirectangular frame -> [v]."""
    h = width // 2
    if mode == "pair":
        lens0, lens1 = "[0:v:0]", "[1:v:0]"
        pre = ""
    elif mode == "dual-stream":
        lens0, lens1 = "[0:v:0]", "[0:v:1]"
        pre = ""
    else:  # sbs
        pre = "[0:v:0]split[s0][s1];[s0]crop=iw/2:ih:0:0[l0];[s1]crop=iw/2:ih:iw/2:0[l1];"
        lens0, lens1 = "[l0]", "[l1]"

    # Insta360's _10_ lens is the "scene" lens, _00_ the selfie side: put _10_ in front.
    front, back = (lens0, lens1) if SWAP_LENSES else (lens1, lens0)
    fov = f"ih_fov={LENS_FOV}:iv_fov={LENS_FOV}"
    rot = f"yaw={YAW}:pitch={PITCH}:roll={ROLL}"
    needs_rot = any((YAW, PITCH, ROLL))

    if BLEND_DEG <= 0:
        # Plain dual-fisheye: hard seam, fastest.
        g = (f"{pre}{front}{back}hstack[d];"
             f"[d]v360=input=dfisheye:output=equirect:{fov}:w={width}:h={h}"
             + (f":{rot}" if needs_rot else "") + "[v]")
        return g

    # Each lens to its own hemisphere, then feather the overlap band around +-90 deg.
    b = BLEND_DEG
    mask = f"clip((abs(X/W*360-180)-(90-{b}/2))/{b}\\,0\\,1)"
    g = (f"{pre}"
         f"{front}v360=input=fisheye:output=equirect:{fov}:w={width}:h={h}[f];"
         f"{back}v360=input=fisheye:output=equirect:{fov}:yaw=180:w={width}:h={h}[b];"
         f"color=c=black:s={width}x{h}:d=0.01,format=yuv420p,"
         f"geq=lum='255*{mask}':cb='255*{mask}':cr='255*{mask}'[m];"
         f"[f][b][m]maskedmerge" + ("[mm];[mm]v360=input=equirect:output=equirect:" + rot + "[v]" if needs_rot else "[v]"))
    return g


def stitch(mode, inputs, out_path, width):
    cmd = ["ffmpeg", "-hide_banner", "-v", "error", "-stats_period", "30", "-stats", "-y"]
    for p in inputs:
        if PREVIEW_SECONDS > 0:
            cmd += ["-t", str(PREVIEW_SECONDS)]
        cmd += ["-i", str(p)]
    cmd += ["-filter_complex", build_filter(mode, width),
            "-map", "[v]", "-map", "0:a:0?",
            "-map_metadata", "0",
            "-c:v", VIDEO_ENCODER]
    if VIDEO_ENCODER == "libx264":
        cmd += ["-preset", PRESET, "-crf", CRF, "-profile:v", "high"]
    if MAX_BITRATE:
        mbps = float(MAX_BITRATE.rstrip("Mm"))
        cmd += ["-maxrate", f"{mbps:g}M", "-bufsize", f"{2 * mbps:g}M"]
    cmd += ["-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "192k", "-ac", "2",
            "-movflags", "+faststart",
            str(out_path)]
    log.debug("ffmpeg: %s", " ".join(cmd))
    subprocess.run(cmd, check=True)


def tag_360(out_path, src):
    """Write Google spherical XMP (what Immich reads as ProjectionType) + copy dates."""
    subprocess.run(["exiftool", "-q", "-q", "-overwrite_original", "-api", "LargeFileSupport=1",
                    "-tagsFromFile", str(src),
                    "-QuickTime:CreateDate", "-QuickTime:ModifyDate",
                    "-XMP-GSpherical:Spherical=true",
                    "-XMP-GSpherical:Stitched=true",
                    "-XMP-GSpherical:ProjectionType=equirectangular",
                    "-XMP-GSpherical:StitchingSoftware=immich-insv360",
                    str(out_path)], check=True)


def is_appledouble(path):
    try:
        with open(path, "rb") as f:
            return f.read(4) == b"\x00\x05\x16\x07"
    except OSError:
        return None


# ------------------------------------------------------------------ logic ----

def group_insv(assets):
    groups = {}
    for a in assets:
        name = a["originalFileName"]
        if not name.lower().endswith(".insv") or name.startswith("._") or a.get("isTrashed"):
            continue
        m = NAME_RE.match(name)
        if m:
            key = f"{a['ownerId']}:{m['prefix']}_{m['num']}"
            lens = m["lens"]
            out_name = f"{m['prefix']}_{m['num']}{OUT_SUFFIX}"
        else:
            key = f"{a['ownerId']}:{name}"
            lens = "00"
            out_name = Path(name).stem + OUT_SUFFIX
        g = groups.setdefault(key, {"out": out_name, "lenses": {}})
        g["lenses"].setdefault(lens, a)
    return groups


def local_path(api, asset):
    p = Path(asset["originalPath"])
    if p.is_file():
        return p, False
    dest = WORK_DIR / "dl" / f"{asset['id']}.insv"
    dest.parent.mkdir(parents=True, exist_ok=True)
    log.info("  %s not mounted here, downloading from Immich", p)
    api.download(asset["id"], dest)
    return dest, True


def process_group(api, key, g, existing_names):
    out_name = g["out"]
    lenses = g["lenses"]
    primary = lenses.get("00") or lenses.get("10")
    if out_name in existing_names:
        log.info("%s: already in Immich, skipping", out_name)
        return {"status": "exists"}

    temps = []
    try:
        paths = {lens: local_path(api, a) for lens, a in lenses.items()}
        temps = [p for p, tmp in paths.values() if tmp]
        p00 = paths.get("00", (None,))[0]
        p10 = paths.get("10", (None,))[0]

        if p00 and p10:
            mode, inputs = "pair", [p00, p10]
            src_w = video_streams(probe(p00))[0]["width"]
        else:
            only = p00 or p10
            vs = video_streams(probe(only))
            if len(vs) >= 2:
                mode, inputs, src_w = "dual-stream", [only], vs[0]["width"]
            elif vs and vs[0]["width"] == 2 * vs[0]["height"]:
                mode, inputs, src_w = "sbs", [only], vs[0]["width"] // 2
            else:
                log.warning("%s: only one lens recorded (%sx%s) and no partner _00_/_10_ file; skipping",
                            out_name, vs[0]["width"] if vs else "?", vs[0]["height"] if vs else "?")
                return {"status": "skipped-single-lens"}

        width = min(OUTPUT_WIDTH, 2 * src_w) // 16 * 16
        log.info("%s: %s, %d input(s) -> %dx%d%s", out_name, mode, len(inputs), width, width // 2,
                 " (dry run)" if DRY_RUN else "")
        if DRY_RUN:
            return {"status": "dry-run"}

        WORK_DIR.mkdir(parents=True, exist_ok=True)
        out_path = WORK_DIR / out_name
        t0 = time.time()
        stitch(mode, inputs, out_path, width)
        tag_360(out_path, inputs[0])
        log.info("%s: stitched in %.0fs (%.0f MB)", out_name, time.time() - t0, out_path.stat().st_size / 1e6)

        res = api.upload(out_path, primary["fileCreatedAt"], primary["fileModifiedAt"])
        new_id = res["id"]
        log.info("%s: uploaded as %s (%s)", out_name, new_id, res.get("status"))
        orig_ids = [a["id"] for a in lenses.values()]
        if PREVIEW_SECONDS > 0:
            out_path.unlink(missing_ok=True)
            return {"status": "preview", "assetId": new_id}
        if HIDE_ORIGINALS in ("stack", "archive"):
            try:
                api.stack([new_id] + orig_ids)
                log.info("%s: stacked on top of the original .insv", out_name)
            except RuntimeError as e:
                log.warning("%s: could not stack: %s", out_name, e)
        if HIDE_ORIGINALS == "archive":
            api.archive(orig_ids)
        out_path.unlink(missing_ok=True)
        return {"status": "done", "assetId": new_id, "mode": mode, "originals": orig_ids,
                "at": time.strftime("%Y-%m-%dT%H:%M:%S")}
    finally:
        for t in temps:
            t.unlink(missing_ok=True)


def handle_appledouble(api):
    # "_" is a wildcard in Immich's name search, so filter the exact prefix here.
    found = [a for a in api.search("._", withExif=True)
             if a["originalFileName"].startswith("._") and not a.get("isTrashed")]
    if not found:
        return
    confirmed = []
    for a in found:
        ad = is_appledouble(a["originalPath"])
        if ad is None and a.get("exifInfo", {}).get("fileSizeInByte", 0) <= 8192:
            ad = True  # file not mounted here; tiny "._" files are AppleDouble in practice
        if ad:
            confirmed.append(a)
    log.info("Found %d macOS '._' AppleDouble files in Immich (Finder metadata, not photos/videos).",
             len(confirmed))
    if APPLEDOUBLE == "trash" and confirmed and not DRY_RUN:
        ids = [a["id"] for a in confirmed]
        for i in range(0, len(ids), 500):
            api.trash(ids[i:i + 500])
        log.info("Moved %d AppleDouble files to Immich's trash (restorable until trash is emptied).", len(ids))
    elif confirmed:
        log.info("Set APPLEDOUBLE=trash to move them to Immich's trash.")


def run_once(api, only=None, check_appledouble=False):
    state = load_state()
    insv = api.search(".insv")
    groups = group_insv(insv)
    existing = {a["originalFileName"] for a in api.search(OUT_SUFFIX) if not a.get("isTrashed")}
    todo = [(k, g) for k, g in sorted(groups.items())
            if (only is None or only in g["out"] or any(only in a["originalFileName"] for a in g["lenses"].values()))
            and state.get(k, {}).get("status") not in ("done", "exists", "skipped-single-lens")]
    log.info("%d .insv assets, %d recordings, %d to convert", len(insv), len(groups), len(todo))
    if MAX_PER_RUN:
        todo = todo[:MAX_PER_RUN]
    for k, g in todo:
        try:
            result = process_group(api, k, g, existing)
        except Exception as e:  # keep going with the rest
            log.error("%s: failed: %s", g["out"], e)
            result = {"status": "error", "error": str(e)[:500]}
        if result["status"] not in ("dry-run", "preview"):
            state[k] = result
            save_state(state)
    if check_appledouble:
        try:
            handle_appledouble(api)
        except Exception as e:
            log.warning("AppleDouble check failed: %s", e)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--once", action="store_true", help="run one pass and exit")
    ap.add_argument("--only", help="only process recordings whose file name contains this text")
    ap.add_argument("--retry-failed", action="store_true", help="forget earlier errors and try again")
    args = ap.parse_args()

    logging.basicConfig(level=env("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(message)s",
                        stream=sys.stdout)
    if not API_KEY:
        log.error("IMMICH_API_KEY is not set")
        sys.exit(2)
    api = Immich(IMMICH_URL, API_KEY)
    v = api.version()
    log.info("Connected to Immich %s.%s.%s at %s", v.get("major"), v.get("minor"), v.get("patch"), IMMICH_URL)

    if args.retry_failed:
        st = load_state()
        save_state({k: s for k, s in st.items() if s.get("status") != "error"})

    first = True
    while True:
        run_once(api, args.only, check_appledouble=first and not args.only)
        first = False
        if args.once or SCAN_INTERVAL <= 0:
            break
        log.info("Next scan in %ds", SCAN_INTERVAL)
        time.sleep(SCAN_INTERVAL)


if __name__ == "__main__":
    main()
