# Publish and manage downloads

## Locate the active catalog

Use the origin declared in the desktop and mobile `face-market.mjs` client. The v1 setup uses `https://avatars-staging.botkins.app` and Cloudflare Pages project `botkins-avatars-staging`. In Cloudflare, read the current project settings for production branch, Git repository, root, build command, output and custom domain. Confirm that a local branch carries every currently active collection and every previously shipped release. The branch serving the custom domain may differ from `main`. When the two diverge, base the publishing diff on the current deployment branch and reconcile the scoped source change through the normal repository workflow. Preserve concurrent releases. Never replace the whole catalog from a stale branch.

Set `SKILL_DIR` to the installed skill directory and `BOTKINS_REPO` to the absolute path of that Botkins checkout. Use a fresh working branch for preparation. Use a scratch copy or worktree for rehearsals. Archival ZIP imports, builds and verification need Python 3.9+ and the checkout's `avatars/` directory. Only original art compilation needs the macOS toolchain.

## Stage an approved release

A collection ZIP has a root `collection.json` with its ID, version, ordered head IDs, filenames and digests. For an existing approved collection, substitute its actual path, ID and version. The dry run checks the complete ZIP. Repeat without `--dry-run` to stage it.

```sh
python3 "$SKILL_DIR/scripts/import_release.py" --repo "$BOTKINS_REPO" \
  --collection winter --version 1 --bundle "/path/to/Winter-Bloubs.zip" --dry-run
python3 "$SKILL_DIR/scripts/import_release.py" --repo "$BOTKINS_REPO" \
  --collection winter --version 1 --bundle "/path/to/Winter-Bloubs.zip"
```

For a new version of an existing collection, use `--heads` with the complete ordered list for that version. Supply the exact ZIPs from the previous version for every unchanged head. The first example below starts with an existing one-face woodland collection and adds a second face compiled in a separate working copy.

```sh
python3 "$SKILL_DIR/scripts/import_release.py" --repo "$BOTKINS_REPO" \
  --collection woodland --version 2 --heads \
  "$BOTKINS_REPO/avatars/packs/woodland/1/fern.zip" "/path/to/approved/sprig.zip"
```

The importer validates individual manifests and membership using the repository builder, checks native metadata and digests, and writes `avatars/packs/<collection>/<version>/` with a pinned `release.json`. An identical repeat succeeds. A different release at the same version fails. Inspect the mismatch before choosing a new unused version. Retain source SVGs and their matching `heads.json` when available. If the approved input is a ZIP, copy its original bytes for each head.

## Edit the storefront

Edit `avatars/collections.json` as an ordered array. A listing looks like this.

```json
{"id":"woodland","name":"Woodland Bloubs","description":"Faces from the forest floor.","version":2,"featured":["fern","sprig"]}
```

| Change | Catalog action |
| --- | --- |
| Feature faces, reorder collections or change storefront collection text | Update the listing. Preserve its version when the packaged heads are identical. Pick up to three featured IDs from that active version. |
| Add a head, change its name, artwork or packaged description, or change the head order | Stage a complete new version, switch the listing version and check the featured IDs. Keep the head ID for a revision of the same character. |
| Retire one head | Stage a new full version with the remaining original ZIPs. Remove the retired ID from featured and move the listing to that version. Remove the listing if this was the last head. |
| Retire or restore a collection | Remove its listing, or restore the prior listing and version. Leave all version directories in place. |
| Roll back a release | Restore that collection's last good listing and version while preserving other catalog changes. Keep both the old and the newer package directories. |

Every active face ID must be unique across collections. Apps identify installed content by `face-<full package SHA-256>`. A new digest represents a new download. Delisted or previous packages remain at their immutable URLs, so existing selections and bookmarks continue working. **Purge downloadable content** is a per-device storage action.

## Validate and publish

```sh
cd "$BOTKINS_REPO/avatars"
python3 scripts/build.py
python3 scripts/verify.py
python3 -m unittest discover -s tests
python3 -m http.server 3000 --directory dist
```

Open the local storefront and download a face and its collection. Compare the embedded individual ZIP with the approved file by SHA-256. Verify affected and unaffected listings, counts, feature images and historical download URLs. The paths of the actual downloadable artifacts are supplied by `dist/v1/catalog.json` and its linked manifests. Record the local discovery revision before deployment. Stop the local server when the visual check is complete.

Commit the sources, new version directory and intended listing edits. The `dist/` output is generated. Follow the configured release path and the user's requested target. For the Git-connected Pages setup, integrate the scoped change into the configured publishing branch, check that the Pages deployment for that commit succeeds, then verify the client-facing hostname. The project root is normally `avatars`, the build runs the first three commands above and output is `dist`. A direct upload is appropriate only for a project configured for it. Upload the full built directory, including `_headers` and `404.html`.

```sh
export ORIGIN=https://avatars-staging.botkins.app
python3 scripts/verify.py --origin "$ORIGIN"
python3 - "$ORIGIN" <<'PY'
import json, sys, urllib.request
from pathlib import Path
local = json.loads(Path("dist/v1/catalog.json").read_text())
request = urllib.request.Request(sys.argv[1].rstrip("/") + "/v1/catalog.json", headers={"Cache-Control": "no-cache"})
with urllib.request.urlopen(request, timeout=30) as response:
    live = json.load(response)
if live["revision"] != local["revision"]:
    raise SystemExit(f"Revision mismatch: expected {local['revision']}, live {live['revision']}")
print("Verified live revision", live["revision"])
PY
```

If discovery still points at the previous revision, check the deployment commit and custom domain. Allow for the five-minute discovery cache and retry. The verifier alone can pass against a coherent older release. For a feature-only change, the discovery revision can stay the same. Compare the featured thumbnails and their order on the live storefront against the local build.

Check the newly listed or restored package and a previously issued immutable URL on that same origin. For a retirement, confirm disappearance from discovery and download the historical immutable URL to verify its original digest. For a staging request, return the preview or local artifact and its hash. For a live release, return the verified storefront, affected downloads and revision.
