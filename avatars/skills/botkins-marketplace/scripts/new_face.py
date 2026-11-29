#!/usr/bin/env python3
"""Add a Botkins starter SVG and its display metadata to a draft collection."""
import argparse
import json
import os
from pathlib import Path
import re
import tempfile


def create(folder, name, description):
    slug = name.lower()
    if not re.fullmatch(r"[A-Za-z][A-Za-z0-9-]{0,39}", name) or not description.strip():
        raise ValueError("Use a 1–40 character ASCII name (letters, digits, hyphens) starting with a letter and a nonempty description")
    template = Path(__file__).resolve().parents[1] / "assets" / "starter.svg"
    art = template.read_text(encoding="utf-8").replace("<title>Starter</title>", f"<title>{name}</title>")
    folder.mkdir(parents=True, exist_ok=True)
    lock = folder / ".new-face.lock"
    try:
        lock.mkdir()
    except FileExistsError:
        raise ValueError(f"Another draft edit is in progress. Check {lock} before retrying.") from None
    try:
        manifest = folder / "heads.json"
        rows = json.loads(manifest.read_text(encoding="utf-8")) if manifest.exists() else []
        if not isinstance(rows, list) or any(row["name"].lower() == slug for row in rows):
            raise ValueError("Invalid heads.json or face already registered: " + slug)
        rows.append({"name": name, "description": description.strip()})
        svg = folder / (slug + ".svg")
        with tempfile.NamedTemporaryFile(dir=folder, delete=False) as tmp:
            tmp_path = Path(tmp.name)
        try:
            tmp_path.write_text(json.dumps(rows, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            with svg.open("x", encoding="utf-8") as out:
                try:
                    out.write(art)
                    out.flush()
                    os.replace(tmp_path, manifest)
                except BaseException:
                    svg.unlink()
                    raise
        finally:
            tmp_path.unlink(missing_ok=True)
        print(f"Created {svg} and registered {name} in heads.json")
    finally:
        lock.rmdir()


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("folder", type=Path, help="Path to sources/<collection> or a draft directory")
    p.add_argument("name", help="Display name, also used for the lowercase file stem")
    p.add_argument("description", help="Short storefront description")
    args = p.parse_args()
    try:
        create(args.folder, args.name, args.description)
    except (OSError, TypeError, KeyError, ValueError) as error:
        p.exit(1, f"Could not create draft: {error}\n")
