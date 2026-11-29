#!/usr/bin/env python3
"""Stage the original bytes of an approved Botkins collection or individual face ZIPs."""
import argparse
import io
import json
import math
from pathlib import Path
import re
import sys
import tempfile
from zipfile import BadZipFile, ZipFile

# The shared v1 client limits individual descriptors to 4 MiB.
MAX_FACE = 4 * 1024 * 1024
INDEX = "collection.json"


def member(z, name, limit):
    info = z.getinfo(name)
    if info.file_size > limit:
        raise ValueError(f"{name} exceeds {limit} bytes")
    return z.read(info)


def checked_face(raw, slug_pattern, digest, open_head, expected=None):
    if len(raw) > MAX_FACE:
        raise ValueError("Individual face ZIP exceeds the v1 client limit")
    with ZipFile(io.BytesIO(raw)) as z:
        if len(z.infolist()) > 9 or any(i.file_size > MAX_FACE for i in z.infolist()):
            raise ValueError("Invalid face ZIP size or member count")
        head = json.loads(member(z, "manifest.json", MAX_FACE))
    slug = head["id"]
    if not isinstance(slug, str) or not slug_pattern.fullmatch(slug):
        raise ValueError("Invalid face id")
    sha = digest(raw)
    if expected is not None and expected != {"id": slug, "file": slug + ".zip", "sha256": sha}:
        raise ValueError(f"Index does not match {slug}")
    head, _ = open_head(raw, slug, sha)
    if not isinstance(head["name"], str) or not 1 <= len(head["name"].encode("utf-16-le")) // 2 <= 100 or not isinstance(head["description"], str):
        raise ValueError(f"Invalid display metadata for {slug}")
    geometry = head["geometry"]
    for key in ("tx", "ty", "scale", "left", "right", "y"):
        value = geometry[key]
        if type(value) not in (int, float) or not math.isfinite(value) or (key == "scale" and value <= 0):
            raise ValueError(f"Invalid {key} for {slug}")
    colors = head["colors"]
    own = colors["own"]
    if not isinstance(own, list) or len(own) != 4 or not all(
        isinstance(value, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", value)
        for value in [colors["shell"], colors["ink"], *own]
    ):
        raise ValueError(f"Invalid native palette for {slug}")
    return slug, sha


def run(args):
    avatar_dir = args.repo.resolve() / "avatars"
    scripts = avatar_dir / "scripts"
    if not all((scripts / name).is_file() for name in ("build.py", "pack.py")):
        raise ValueError("--repo must identify a Botkins checkout with the avatar packer")
    sys.path.insert(0, str(scripts))
    from build import open_head
    from pack import SLUG, digest, json_bytes

    if not SLUG.fullmatch(args.collection) or args.version < 1:
        raise ValueError("Use a collection slug and a positive version")
    packs = avatar_dir / "packs"
    target = packs / args.collection / str(args.version)
    # Keep dry-run read-only and stage on the same filesystem as the final release.
    if not packs.is_dir():
        raise ValueError("Missing avatars/packs")
    with tempfile.TemporaryDirectory(dir=None if args.dry_run else packs) as tmp:
        pending = Path(tmp) / "release"
        pending.mkdir()
        rows = []
        ids = set()

        def add(raw, expected=None):
            slug, sha = checked_face(raw, SLUG, digest, open_head, expected)
            if slug in ids:
                raise ValueError(f"Repeated face id: {slug}")
            ids.add(slug)
            rows.append({"id": slug, "sha256": sha})
            (pending / (slug + ".zip")).write_bytes(raw)

        if args.bundle:
            with ZipFile(args.bundle) as z:
                index = json.loads(member(z, INDEX, MAX_FACE))
                if (index["schemaVersion"], index["id"], index["version"]) != (1, args.collection, args.version):
                    raise ValueError("Collection ID or version does not match its index")
                expected_files = [INDEX]
                for entry in index["heads"]:
                    slug = entry["id"]
                    if not isinstance(slug, str) or not SLUG.fullmatch(slug) or entry["file"] != slug + ".zip":
                        raise ValueError("Unexpected filename in collection index")
                    expected_files.append(entry["file"])
                    add(member(z, entry["file"], MAX_FACE), entry)
                if sorted(z.namelist()) != sorted(expected_files):
                    raise ValueError("Collection ZIP members differ from its index")
        else:
            for path in args.heads:
                if path.stat().st_size > MAX_FACE:
                    raise ValueError(f"Oversized face ZIP: {path}")
                add(path.read_bytes())

        if not rows:
            raise ValueError("Empty collection")
        (pending / "release.json").write_bytes(json_bytes({"schemaVersion": 1, "heads": rows}))
        if target.exists():
            old = sorted(p.name for p in target.iterdir())
            if old != sorted(p.name for p in pending.iterdir()) or any(
                not (target / name).is_file() or (target / name).read_bytes() != (pending / name).read_bytes() for name in old
            ):
                raise ValueError(f"Revision already exists with different contents: {target}")
            status = "Already staged"
        elif args.dry_run:
            status = "Validated"
        else:
            target.parent.mkdir(exist_ok=True)
            pending.rename(target)
            status = "Staged"
        print(f"{status} {args.collection} v{args.version} ({len(rows)} faces)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, required=True)
    parser.add_argument("--collection", required=True)
    parser.add_argument("--version", required=True, type=int)
    parser.add_argument("--dry-run", action="store_true", help="Validate without modifying the checkout")
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--bundle", type=Path, help="A marketplace collection ZIP containing collection.json")
    source.add_argument("--heads", type=Path, nargs="+", help="Complete ordered set of individual face ZIPs for this version")
    try:
        run(parser.parse_args())
    except (BadZipFile, KeyError, OSError, RuntimeError, TypeError, ValueError) as error:
        parser.exit(1, f"Import failed: {error}\n")
