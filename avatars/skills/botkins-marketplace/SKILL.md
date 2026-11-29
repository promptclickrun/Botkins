---
name: botkins-marketplace
description: Create animation-ready Botkins Bloub avatar artwork, preview expressions and palettes, package downloadable faces for desktop and mobile, and manage the Botkins marketplace on Cloudflare Pages. Use for new face concepts or mocks, approved face or collection ZIP uploads, catalog edits, featuring, updates, delisting, and rollbacks.
---

# Botkins avatar marketplace

Use a full checkout of `promptclickrun/Botkins`. Set `BOTKINS_REPO` to its absolute path and `SKILL_DIR` to the directory containing this file. Read `avatars/README.md` in that checkout. The marketplace lives under `avatars/`. The clients discover downloadable faces through **More faces** and store their downloaded art locally.

| Request | Start here | Deliver |
| --- | --- | --- |
| Design a new Bloub, including a seasonal variant | [Create faces](references/create-faces.md) | Original layered SVG, display metadata and a reviewable motion preview |
| Make approved artwork downloadable | [Create faces](references/create-faces.md), then [Publish and manage](references/publish.md) | Native face ZIPs, full collection ZIP and verified catalog entry |
| Upload approved ZIPs | [Publish and manage](references/publish.md) | Original approved face bytes staged with their SHA-256 values |
| Change, feature, reorder, retire or restore a face | [Publish and manage](references/publish.md) | A scoped catalog or version change that preserves existing installs and downloads |

## Work from the requested stage

1. For design work, look at the nearest shipped collection, sketch distinct silhouettes, and use the starter and real renderer. Return an offline preview for a mock request. Carry existing approvals forward when proceeding to packaging or publication.
2. For an upload, identify the intended origin and its current publishing branch. Compare active collections and immutable release directories against the working tree. Keep other collections and shipped downloads intact.
3. Use the repository packer for original art or the bundled importer for approved ZIPs. Run the local build, verifier and marketplace tests on the complete catalog. Serve the output locally to inspect the storefront and download the result.
4. Apply the requested release action. When publishing, verify the discovery revision on the client-facing origin and the exact hashes of the new downloads. A branch, PR, local build, preview deployment and verified publication are separate outcomes. Report the one that actually happened.

## Included tools

- `scripts/new_face.py` registers a new head in a draft collection and writes an editable copy of `assets/starter.svg`.
- `scripts/preview.cjs` builds a standalone HTML review sheet using the expressions, palettes and motion from the supplied Botkins checkout.
- `scripts/import_release.py` checks an approved collection or ordered face ZIPs, and can stage the original bytes locally. Use `--dry-run` for inspection.

Use the repository's current packer, builder and verifier for the storefront and both app formats. If the checkout has changed its renderer or catalog schema, reconcile these instructions with the current source before publishing.
