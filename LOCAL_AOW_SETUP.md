# Local Age of Warcraft viewer

Run:

```bash
./run-aow-viewer.sh
```

This starts a loopback-only web server on port 8765 and opens the built-in
sanity-test viewer with a browser for the installed AoW models.
Pass a different port as the first argument if needed.

The left panel scans the entire active Warcraft III `_retail_` directory for
renderable MDX and MDL models. It groups them by collection, folder/race, and
component directory, including AoW, base-game loose assets, CSW, Doodads,
Abilities, VFX, mirrors, and backup folders. Search or choose a collection and
group, then click a model to open it. Portrait models are hidden by default and
can be included with the checkbox. `Refresh` rescans the root after files change.

The local server exposes a restricted, read-only `/assets` endpoint. It accepts
only model and image extensions, rejects path traversal, resolves path casing
inside the active Warcraft III `_retail_` directory, and listens only on
`127.0.0.1`. It does not write to Warcraft III.

The sanity-test client can also accept model files by drag and drop. For an AoW
model, select the MDX and its referenced DDS/BLP/TGA textures together. Dropped
dependencies are matched case-insensitively by filename.

Models and their loose dependencies are read from the active install through the
restricted, read-only endpoint. Component-local matching is case-insensitive and
full paths take priority, so similarly named textures in different races do not
collide. Explicit cross-race AoW references and stock Warcraft dependencies are
resolved through their original paths.

AoW's custom files stay local. Stock Warcraft dependencies that only exist in
CASC are fetched anonymously from HiveWorkshop's public CASC endpoint, so the
initial textured view needs an internet connection but no GitHub login or token.

The local build also fixes the HD color path used by AoW models: ATI2/BC5 normal
maps decode into both channels correctly, missing optional `TANG` data is
generated from the mesh, lighting uses a half-Lambert preview in linear color
space, and the material's team-color mask and layer alpha are honored. The
upstream viewer does not implement Warcraft III's complete retail PBR/environment
shader, so this is a faithful, readable model preview rather than a pixel-exact
game render. Use `Debug Mode: Diffuse` to inspect the unlit base color texture.

## Freeze and export a pose

The frame row includes a scrubber. Moving it freezes the animation at that exact
frame; use `Resume` to continue playback. `Export STL` also freezes the current
frame automatically, applies the displayed bone pose to every visible LOD 0
mesh, and downloads a binary STL in Warcraft's native Z-up coordinates.

Open `Options` beside the export button to choose one of two geometry paths:

- `Original mesh` preserves the authored polygon mesh exactly. It is the fast,
  lossless choice when the Warcraft model already contains the detail as actual
  vertices and faces.
- `Detailed relief (experimental)` reconstructs an approximate signed height
  field at up to 1024-pixel normal-map resolution. Matching diffuse edges can
  locate and locally reinforce that relief only when the normal map
  independently confirms the same boundary; they are not substituted with
  always-positive ridges. The exporter conformingly subdivides the posed
  surface, displaces the new vertices, and applies alpha-tested diffuse
  coverage before writing the STL. Use this for grooves, carvings, panels, and
  raised ornament that are visible in the viewer but absent from the original
  STL.

Detailed mode has `Fine`, `High`, and `Ultra` triangle caps. `Ultra` is the
4.5-million-triangle default used for small trim; `High` is the faster
1.2-million-triangle alternative. Confirmed edge centerlines are refined first
to at most 1.5 decoded height-map texels per edge, then their printable support
to at most 2.5 texels. Remaining capacity goes to ordinary normal relief. The
importance lookup tests the actual UV triangle rather than its bounding box,
and shared mesh edges use the same split schedule, so feature sampling stays
local without creating cracks. If a selected cap cannot finish the
confirmed-edge targets, the saved status explicitly says `detail target
limited`; it does not silently claim full fidelity. `Relief depth` is the
requested peak-to-trough size as a percentage of the model's largest
dimension. A normal map stores surface slopes rather than an authored absolute
height, so depth and groove direction are necessarily reconstructed estimates.
`Invert grooves` flips that direction when an asset's normal convention calls
for it.

The expandable `Assets` overview shows what contributes to the result for the
currently selected model:

- the LOD 0 base geosets and their animated skeleton pose;
- every normal map that can be converted to relief, with the affected geosets;
- diffuse surface guides and how many normal-confirmed edges they contribute;
- alpha-tested diffuse maps whose coverage removes surface triangles;
- separate attachment-model paths that may contain additional solid geometry;
- particles, ribbons, and collision shapes that are intentionally not treated
  as visible solid art; and
- ORM, emissive, team color, and reflection inputs that affect appearance but
  do not define a printable surface.

This is a general material-to-geometry inventory, not an Amani-specific list.
The analyzer was corpus-checked against all 777 installed non-portrait AoW MDX
models, spanning the legacy and Reforged material versions used by the mod.
For the Amani ballista fixture it finds normal-relief coverage for all 9 LOD 0
parts. The exporter now always reads normal X from DDS R and selects +G or −G
per material from agreement with its own diffuse guide, with a curl/integrability
fallback for ambiguous guides. This is important because the installed AoW
asset corpus contains both green-channel conventions. It does not hard-code an
Amani palette, race, model, atlas region, or normal-map sign.

The default `Ultra · signed trim detail` configuration uses up to 4.5 million
triangles and 0.60% peak-to-trough relief. On the validated Amani Stand 1 frame,
G6 and G7 receive 1,268,812 geometry triangles. Exact matched, geometry-only
grazing-light crops preserve the alternating bevel/groove structure of the
repeated triangular trim on both outer slanted rails and the lower return. The
cyan fill remains diffuse color and is not present in STL. No diffuse, normal,
ORM, team-color, or lighting texture is displayed in the geometry proof. `High`
and a lower relief depth remain available for a smaller and subtler result, but
its 1.2-million-triangle budget can remain target-limited.

Use `Options` → `Detail evidence` to compare the rendered model, diffuse
artwork, and `Normal-authored detail · no color` on the posed model. If a mark
survives the no-color view, the source normal map contains defensible surface
slope evidence for it. A mark visible only in the diffuse view is color artwork
with no authored depth. Normal maps still do not define absolute height or say
whether the region inside a border is globally raised or recessed.

STL stores geometry only. Textures, team colors, particles, ribbons, attachment
models, and collision/debug overlays are not embedded. Detailed mode converts
applicable normal relief, normal-confirmed diffuse edges, and coverage into
geometry before export, but it does not yet recursively merge the separately
listed attachment models. Alpha-cut surfaces can have open edges, and Warcraft
meshes are not guaranteed to be closed or manifold for 3D printing. The
exported scale is unchanged (one Warcraft unit becomes one STL unit).

The project is built in the cached rootless Podman Node image because the host
Bazzite installation intentionally has no system Node/npm installation:

```bash
podman run --rm --userns=keep-id \
  -v "$PWD:/workspace:Z" -w /workspace \
  docker.io/library/node:22-bookworm-slim npm run build
```
