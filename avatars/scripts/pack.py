"""Author one immutable release using the existing mobile generator in an isolated folder."""
import argparse
import hashlib
import io
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
MOBILE = ROOT.parent / "mobile"
SLUG = re.compile(r"[a-z][a-z0-9-]{0,39}\Z")


def json_bytes(value):
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def archive(files):
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        for name, value in sorted(files.items()):
            entry = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
            entry.compress_type = zipfile.ZIP_STORED if name.endswith((".webp", ".zip")) else zipfile.ZIP_DEFLATED
            entry.external_attr = 0o100644 << 16
            z.writestr(entry, value)
    return out.getvalue()


def compile_mobile(source, folder):
    kit = folder / "design/botkins-kit"
    (kit / "avatars").mkdir(parents=True)
    (folder / "src/data").mkdir(parents=True)
    (folder / "scripts").mkdir()
    for script in ("build-botkins.mjs", "render-svg.swift", "botkins-layers.py",
                   "check-botkins-layers.mjs", "check-botkins-layers.py"):
        shutil.copy(MOBILE / "scripts" / script, folder / "scripts" / script)
    shutil.copy(MOBILE / "design/botkins-kit/customize.js", kit)
    for svg in source.glob("*.svg"):
        shutil.copy(svg, kit / "avatars")
    for command in ("build-botkins", "check-botkins-layers"):
        subprocess.run(["node", "scripts/" + command + ".mjs"], cwd=folder, check=True)


def publish_release(source, built, preview_dir, dest):
    from PIL import Image
    rows = json.loads((source / "heads.json").read_text())
    generated = (built / "src/data/botkins.generated.ts").read_text()
    metadata = json.loads(re.search(r"export const HEAD_LIST: BotkinHead\[\] = (\[.*?\n\]);", generated, re.S)[1])
    heads = {h["id"]: h for h in metadata}
    records = []
    for row in rows:
        name = row["name"]
        slug = name.lower()
        if not SLUG.fullmatch(slug) or slug in [record["id"] for record in records]:
            raise ValueError("Invalid or repeated head id: " + slug)
        head = heads[slug]
        svg = (source / (slug + ".svg")).read_text()
        # The installed renderer owns blinking. Keep the authored vector paths and anchors.
        svg = re.sub(r'<style data-layer="blink">.*?</style>', "", svg, flags=re.S)
        svg = re.sub(r' class="bk-blink-\d+"', "", svg)
        with Image.open(preview_dir / (slug + ".png")) as img:
            img = img.convert("RGBA")
            img.thumbnail((192, 192), Image.Resampling.LANCZOS)
            png = io.BytesIO()
            img.save(png, "WEBP", lossless=True, method=4)
        art = built / "assets/botkins"
        files = {"head.svg": svg.encode(), "preview.webp": png.getvalue(),
                 "original.webp": (art / (slug + "-original.webp")).read_bytes()}
        layers = {}
        for role in ("shell", "accent", "paper", "shade", "rest"):
            layer = art / "layers" / (slug + "-" + role + ".webp")
            if layer.is_file():
                layers[role] = "layers/" + role + ".webp"
                files[layers[role]] = layer.read_bytes()
        manifest = {"schemaVersion": 1, "renderer": "botkins-head-v1", "id": slug, "name": name,
                    "description": row["description"], "viewBox": [0, 0, 256, 256],
                    "geometry": {key: head[key] for key in ("tx", "ty", "scale", "left", "right", "y")},
                    "colors": {"shell": head["shell"], "ink": head["ink"], "own": head["own"]},
                    "vector": "head.svg", "preview": "preview.webp", "original": "original.webp", "layers": layers,
                    "files": {n: {"bytes": len(b), "sha256": digest(b)} for n, b in sorted(files.items())}}
        files["manifest.json"] = json_bytes(manifest)
        bundle = archive(files)
        (dest / (slug + ".zip")).write_bytes(bundle)
        records.append({"id": slug, "sha256": digest(bundle)})
    (dest / "release.json").write_bytes(json_bytes({"schemaVersion": 1, "heads": records}))


def main():
    p = argparse.ArgumentParser()
    p.add_argument("collection")
    p.add_argument("version", type=int)
    args = p.parse_args()
    if not SLUG.fullmatch(args.collection) or args.version < 1:
        p.error("Use a collection slug and a positive version")
    source = ROOT / "sources" / args.collection
    dest = ROOT / "packs" / args.collection / str(args.version)
    if dest.exists():
        p.error("Release directory already exists. Create a new version.")
    with tempfile.TemporaryDirectory(dir=ROOT) as scratch:
        tmp = Path(scratch)
        compile_mobile(source, tmp)
        render = tmp / "render-svg"
        subprocess.run(["swiftc", "-O", str(MOBILE / "scripts/render-svg.swift"), "-o", str(render)], check=True)
        previews = tmp / "preview"
        previews.mkdir()
        for svg in source.glob("*.svg"):
            subprocess.run([str(render), str(svg), str(previews / (svg.stem + ".png")), "320"], check=True)
        release = tmp / "release"
        release.mkdir()
        publish_release(source, tmp, previews, release)
        dest.parent.mkdir(parents=True, exist_ok=True)
        release.rename(dest)


if __name__ == "__main__":
    main()
