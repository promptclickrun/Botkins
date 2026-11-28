# Botkins face marketplace

The storefront and version 1 catalog are a standalone static deployment. The first collection contains the 15 approved Bloubs. Each head is a complete, individually downloadable package. Staging is served at https://avatars-staging.botkins.app/.

## Build and check

Run these commands from `avatars/` with Python 3.9 or newer. An ordinary deploy uses the checked-in release packages. Building the marketplace requires no image tools or app build.

```sh
python3 scripts/build.py
python3 scripts/verify.py
python3 -m unittest discover -s tests
python3 -m http.server 3000 --directory dist
```

Publish the output directory `dist/` as static assets, including `_headers` and `404.html`. On Cloudflare Pages use project root `avatars`, build command `python3 scripts/build.py && python3 scripts/verify.py && python3 -m unittest discover -s tests`, and output directory `dist`. The staging hostname belongs to a dedicated project. Verify a deployed release with `python3 scripts/verify.py --origin https://avatars-staging.botkins.app`.

## Download contract

| Resource | Contents |
| --- | --- |
| `/v1/catalog.json` | Discovery schema version, catalog revision, active collections, face counts, links to immutable collection manifests and complete collection ZIPs |
| Collection manifest | Stable collection ID and version plus one entry per head with display name, description, renderer, thumbnail, immutable head manifest and individual download |
| Head manifest | Eye anchors and transform in Botkins coordinates, original palette, exact list of local files with length and SHA-256, and package/thumbnail descriptors |
| Head ZIP | `manifest.json`, static `head.svg`, open-eyed preview WebP, eyeless original WebP, role masks and shading for custom tints |
| Collection ZIP | The individual ZIPs byte-for-byte and a `collection.json` mapping IDs to filenames and hashes |

Resolve root-relative URLs against the catalog origin. Every downloadable descriptor carries its URL, byte length, MIME type and SHA-256. Clients can cache discovery for five minutes and revalidate using ETag. Assets and packages have immutable, hash-qualified URLs. A saved look can retain the stable head ID plus its package digest. The installed renderer supplies expressions, motion and blinking. Everything needed to render a downloaded head is inside its ZIP.

Desktop and mobile fetch the catalog when **More faces** opens. Clients fetch a file listed in the head manifest at `/assets/{file.sha256}/{basename}`. Its bytes match the corresponding ZIP member. Desktop installs the vector, while mobile installs the original WebP and color layers. A saved head ID is `face-` followed by the complete package SHA-256. All its assets can be removed locally without losing the saved selection. The link advertises `downloadable-faces-v1` when its host can persist these IDs.

## Publish or retire artwork

1. Keep authoring SVGs and `heads.json` under `sources/<collection>/`. Preserve Botkins role tags, transforms and eye anchors. Use a unique head ID across active collections.
2. From a full Botkins checkout on macOS, run `python3 scripts/pack.py COLLECTION VERSION`. This uses the mobile project's generator, its layer-comparison check, Node, Swift/AppKit and the generator's Python imaging dependencies including Pillow. Pack production runs in a temporary folder. Review the original artwork, rendered thumbnails and motion before publishing.
3. Commit the new `packs/<collection>/<version>/` directory. Released directories are append-only. The release index pins every ZIP by SHA-256. Point `collections.json` at the new version and choose up to three featured head IDs.
4. Build, verify, and deploy the complete directory together. To retire a collection, remove only its listing. To roll back discovery, restore the previous listing and rebuild while keeping every published release directory. Previously installed faces and bookmarked immutable downloads keep their original bytes.
