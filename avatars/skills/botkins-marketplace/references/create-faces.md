# Create a Bloub from a brief

## Draw a new face

1. Read `avatars/sources/<collection>/heads.json` and two or three neighboring SVGs. Use the existing faceplate, eye proportions and shell shading as a reference. Pick a distinct silhouette, a short name and one motif that remains legible at 32 px. For a winter deer, for example, let the antlers identify it and leave the faceplate clear.
2. Choose a stable collection ID and a face name whose lowercase form is a unique head ID across active collections. Both IDs must match `[a-z][a-z0-9-]{0,39}` in full. The display name, SVG title, lowercase filename and lowercase ID must agree. Each row in `heads.json` has a `name` and a short `description`.
3. Scaffold the new head. The example uses a new collection called `woodland`. Set the two path variables described in SKILL.md first.

```sh
export COLLECTION=woodland
export SOURCE="$BOTKINS_REPO/avatars/sources/$COLLECTION"
python3 "$SKILL_DIR/scripts/new_face.py" "$SOURCE" Fern "A curled fern tip peeks above a moss-green shell."
```

4. Edit `fern.svg`. Replace the starter silhouette, shading and accent paths with original artwork for the brief. A renamed starter is still a draft. Draw the shell first, position side details or a small accessory, draw the faceplate, then draw the eyes on top. Keep the background transparent. Check that the silhouette, accessory, faceplate and eye groups fit the viewBox with enough margin for motion. Keep badges and mouths supplied by the renderer clear of drawn ornament.
5. Keep these literal structures. The native generator reads the SVG as text and depends on attribute order, quoting and transform spelling. Keep paths in the shared local coordinate system. Avoid optimizer passes that flatten these groups or delete the data attributes.

| Element | Format or purpose |
| --- | --- |
| Root | `viewBox="0 0 256 256"` with the SVG namespace and `<title>Fern</title>` |
| Placement | `<g transform="translate(0 0) scale(1)">` containing the artwork. When needed, change the numbers with a positive uniform scale. |
| Color roles | `<path data-role="shell" fill="#70988b" d="…"/>` for shell and its shadows. Use `accent` for tintable details and `paper` for the faceplate. Use six-digit hex fills. Reserve fixed colors for details that should retain their color under recoloring. |
| Eye group | `<g data-layer="eyes" data-anchors="104,149,148" fill="#593515">` holding exactly the two open eyes. These numbers are left-eye x, right-eye x and shared y before the outer transform. Match the ellipses to their anchors. |
| Allowed artwork | Use paths and simple SVG geometry accepted by `avatars/scripts/build.py::check_svg`. Supply static source. The client controls gaze, blink, mouth, badges and motion. |

## Preview and review

```sh
node "$SKILL_DIR/scripts/preview.cjs" "$BOTKINS_REPO" "$SOURCE" "$PWD/woodland-review.html"
```

Open the HTML directly. It includes the source artwork and the checkout's renderer and works offline. Select expressions and palettes, then toggle **Animate** to compare motion and still frames. Inspect the small sample and the large one. Check eye clearance at blink and extremes of gaze, mouth and badge placement, accessory clipping, and contrast in the lightest and darkest palettes. A script passing cannot confirm those visual details. Adjust the SVG and regenerate the review sheet as needed. Send the HTML or contact sheet with each name, then use the approved art for packaging.

## Generate desktop and mobile downloads

Use a full Botkins checkout on macOS for original art. The packer invokes Node, Swift/AppKit and Python with Pillow and NumPy. The native generator runs Python in isolated mode. A virtual environment with these packages works when its `python3` is first on PATH. Run from the checkout's `avatars` directory. Choose a previously unused positive release version.

```sh
cd "$BOTKINS_REPO/avatars"
python3 -I -c 'import PIL, numpy'
python3 scripts/pack.py "$COLLECTION" 1
```

For a new collection, this generates `packs/woodland/1/release.json` and one ZIP per approved head, and compares the generated mobile layers. Inspect an individual ZIP. It contains a manifest, the desktop vector, the open-eyed thumbnail, the eyeless mobile original and the applicable tint/shading layers. Keep the editable source alongside the release. A portable HTML preview, a design sheet or a ZIP of raw SVGs can start art review. A marketplace-ready ZIP contains the native assets and manifest.

For a mixed update, generate only changed or new faces in an isolated checkout. Assemble a complete next collection version from those ZIPs and the unchanged original ZIPs using the importer in [Publish and manage](publish.md). The full build produces the final storefront collection ZIP.
