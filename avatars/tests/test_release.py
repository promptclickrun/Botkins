import json
from pathlib import Path
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from build import ROOT, build, check_svg, digest
from verify import verify


class ReleaseTests(unittest.TestCase):
    def test_deterministic_and_retains_delisted_downloads(self):
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            src = tmp / "source"
            src.mkdir()
            for directory in ("web", "packs"):
                (src / directory).symlink_to(ROOT / directory, target_is_directory=True)
            shutil.copy(ROOT / "collections.json", src)
            def snapshot(name):
                dest = tmp / name
                build(src, dest)
                verify(lambda path, mime: (dest / (path.strip("/") or "index.html")).read_bytes())
                return {p.relative_to(dest): digest(p.read_bytes()) for p in dest.rglob("*") if p.is_file()}
            before = snapshot("before")
            self.assertEqual(before, snapshot("repeat"))
            (src / "collections.json").write_text("[]")
            after = snapshot("retired")
            for p, sha in before.items():
                if p.parts[0] in ("assets", "downloads"):
                    self.assertEqual(after[p], sha)

    def test_rejects_active_svg(self):
        for child in ('<script/>', '<path onload="x"/>', '<path fill="url(https://example.org)"/>'):
            with self.assertRaises(ValueError):
                check_svg(f'<svg xmlns="http://www.w3.org/2000/svg">{child}</svg>'.encode())


if __name__ == "__main__":
    unittest.main()
