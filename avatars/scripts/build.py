"""Build the static storefront, discovery documents, and immutable download objects."""
from html import escape
from io import BytesIO
import json
from pathlib import Path
import re
import shutil
import tempfile
from zipfile import ZipFile
from xml.etree import ElementTree as ET

from pack import ROOT, SLUG, archive, digest, json_bytes

CONTENT_TYPES = {"zip": "application/zip", "json": "application/json", "webp": "image/webp",
                 "css": "text/css", "svg": "image/svg+xml"}
LAYERS = {"shell", "accent", "paper", "shade", "rest"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def write_asset(root, name, data):
    suffix = name.rsplit(".", 1)[1]
    sha = digest(data)
    folder = "downloads" if suffix == "zip" else "assets"
    url = f"/{folder}/{sha}/{name}"
    target = root / url[1:]
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data)
    return {"url": url, "sha256": sha, "bytes": len(data), "contentType": CONTENT_TYPES[suffix]}


def check_svg(data):
    svg = ET.fromstring(data)
    namespace = "{http://www.w3.org/2000/svg}"
    for el in svg.iter():
        require(el.tag in {namespace + s for s in ("svg", "title", "desc", "g", "path", "rect",
                "ellipse", "circle", "line", "polygon", "polyline")}, "Unsupported SVG element")
        for name, value in el.attrib.items():
            require(name in {"viewBox", "width", "height", "fill", "fill-rule", "clip-rule", "d",
                    "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "opacity",
                    "fill-opacity", "stroke-opacity", "transform", "cx", "cy", "rx", "ry", "r",
                    "x", "y", "x1", "x2", "y1", "y2", "points", "role", "aria-label", "id"}
                    or name in {"data-role", "data-layer", "data-name", "data-anchors"}, "Unsupported SVG attribute: " + name)
            require(not re.search(r"url\s*\(|javascript:|https?:|data:", value, re.I), "External SVG data")


def open_head(bundle, slug, expected):
    require(digest(bundle) == expected, "Digest mismatch: " + slug)
    with ZipFile(BytesIO(bundle)) as z:
        head = json.loads(z.read("manifest.json"))
        require((head["schemaVersion"], head["renderer"], head["id"]) ==
                (1, "botkins-head-v1", slug), "Invalid head manifest: " + slug)
        layers = head["layers"]
        require(set(layers) <= LAYERS and "shell" in layers and
                all(p == f"layers/{k}.webp" for k, p in layers.items()), "Invalid layers")
        require([head[k] for k in ("vector", "original", "preview")] ==
                ["head.svg", "original.webp", "preview.webp"], "Invalid art references")
        files = {"head.svg", "original.webp", "preview.webp", *layers.values()}
        require(set(head["files"]) == files and sorted(z.namelist()) == sorted(files | {"manifest.json"}),
                "Unexpected or missing package member")
        for name, info in head["files"].items():
            data = z.read(name)
            require(info == {"bytes": len(data), "sha256": digest(data)}, "Invalid member: " + name)
            if name.endswith(".webp"):
                require(data[:4] == b"RIFF" and data[8:12] == b"WEBP", "Invalid WebP")
        check_svg(z.read("head.svg"))
        return head, z.read("preview.webp")


def build_release(out, directory):
    collection, version = directory.parent.name, int(directory.name)
    require(SLUG.fullmatch(collection) and str(version) == directory.name and version > 0, "Invalid release path")
    release = json.loads((directory / "release.json").read_bytes())
    require(release["schemaVersion"] == 1 and release["heads"], "Invalid release")
    heads, bundles = [], {}
    for item in release["heads"]:
        slug = item["id"]
        require(SLUG.fullmatch(slug) and slug not in bundles, "Invalid or duplicate id")
        data = (directory / (slug + ".zip")).read_bytes()
        head, preview = open_head(data, slug, item["sha256"])
        # The apps fetch only the representation their renderer uses. Each member is
        # already pinned in the head manifest; keep the v1 ZIP and manifest byte-identical.
        with ZipFile(BytesIO(data)) as package:
            for name in (head["vector"], head["original"], *head["layers"].values()):
                write_asset(out, name.split("/")[-1], package.read(name))
        bundles[slug] = data
        summary = {key: head[key] for key in ("id", "name", "description", "renderer")}
        summary["preview"] = write_asset(out, slug + ".webp", preview)
        summary["download"] = write_asset(out, slug + ".zip", data)
        manifest = {**head, "package": summary["download"], "thumbnail": summary["preview"]}
        summary["manifest"] = write_asset(out, slug + ".json", json_bytes(manifest))
        heads.append(summary)
    require({p.stem for p in directory.glob("*.zip")} == set(bundles), "Unlisted ZIP")
    metadata = {"schemaVersion": 1, "id": collection, "version": version, "heads": heads}
    manifest = write_asset(out, collection + ".json", json_bytes(metadata))
    files = {slug + ".zip": data for slug, data in bundles.items()}
    files["collection.json"] = json_bytes({"schemaVersion": 1, "id": collection, "version": version,
        "heads": [{"id": h["id"], "file": h["id"] + ".zip", "sha256": h["download"]["sha256"]} for h in heads]})
    bundle = write_asset(out, collection + ".zip", archive(files))
    return manifest, bundle, heads


def section(info, heads, download):
    by_id = {h["id"]: h for h in heads}
    featured = "".join(f'<img src="{by_id[slug]["preview"]["url"]}" alt="" width="192" height="192">'
                       for slug in info["featured"][:3])
    cards = []
    for h in heads:
        name = escape(h["name"])
        cards.append(f'''<li><article><div class="portrait"><img loading="lazy" src="{h["preview"]["url"]}" width="192" height="192" alt=""></div>
<div class="details"><h3>{name}</h3><p>{escape(h["description"])}</p>
<a class="get" href="{h["download"]["url"]}" download aria-label="Download {name}">Download <span>{h["download"]["bytes"]/1024:.0f} KiB ↓</span></a></div></article></li>''')
    return f'''<section><div class="hero"><div class="pitch"><p class="eyebrow">Avatar collection</p>
<h2>{escape(info["name"])}</h2><p>{escape(info["description"])}</p>
<a class="bundle" href="{download["url"]}" download>Download collection ↓</a>
<small>{len(heads)} faces · ZIP · {download["bytes"]/1024:.0f} KiB</small></div>
<div class="cast" aria-hidden="true">{featured}</div></div>
<h2 class="grid-title">Individual faces <span>({len(heads)})</span></h2><ul>{''.join(cards)}</ul></section>'''


def build(root, out):
    out.mkdir(parents=True, exist_ok=True)
    releases = {}
    for index in sorted((root / "packs").glob("*/*/release.json")):
        d = index.parent
        releases[d.parent.name, int(d.name)] = build_release(out, d)
    collections, sections, active_heads, active_sets = [], [], set(), set()
    for info in json.loads((root / "collections.json").read_bytes()):
        cid = info["id"]
        require(cid not in active_sets, "Duplicate collection: " + cid)
        active_sets.add(cid)
        manifest, bundle, heads = releases[cid, info["version"]]
        ids = {h["id"] for h in heads}
        require(ids.isdisjoint(active_heads), "Head id is active in multiple collections")
        active_heads.update(ids)
        collections.append({k: info[k] for k in ("id", "version", "name", "description")} |
                           {"count": len(heads), "manifest": manifest, "download": bundle})
        sections.append(section(info, heads, bundle))
    catalog = {"schemaVersion": 1, "revision": digest(json_bytes(collections)), "collections": collections}
    (out / "v1").mkdir()
    (out / "v1/catalog.json").write_bytes(json_bytes(catalog))
    css = write_asset(out, "market.css", (root / "web/market.css").read_bytes())
    html = (root / "web/index.html").read_text().replace("{{css}}", css["url"]).replace("{{collections}}",
            "".join(sections) or "<p>No collections are currently listed.</p>")
    (out / "index.html").write_text(html, encoding="utf-8")
    for name in ("_headers", "404.html"):
        shutil.copyfile(root / "web" / name, out / name)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
        result = Path(tmp) / "dist"
        build(ROOT, result)
        dest = ROOT / "dist"
        if dest.exists():
            shutil.rmtree(dest)
        result.rename(dest)
