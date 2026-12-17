# Local Age of Warcraft viewer

Start the viewer in the background:

```bash
./start.sh
```

Stop it again with:

```bash
./stop.sh
```

The detached server is managed as the `aow-model-viewer.service` user service.
Pass a different port as the first argument to `start.sh` if needed. Open
`http://localhost:8765/clients/sanitytest/` after starting with the default
port. The server discovers a single Warcraft III `_retail_` directory below
the current user's home directory; set `WARCRAFT_III_ROOT` or pass
`--wc3-root` directly to `serve-aow.py` when more than one installation exists.

For an interactive launch that opens the browser and stops when its terminal
closes, run:

```bash
./run-aow-viewer.sh
```

Both launch modes start a loopback-only web server and expose the built-in
sanity-test viewer for the installed AoW models.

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
collide. A stale directory embedded in a model can fall back to a filename beside
that model. A missing texture can use a uniquely named prefixed family elsewhere
in the install only when an existing normal/ORM/diffuse companion is byte-identical,
which recovers shared cross-race artwork without guessing. Stock Warcraft
dependencies are resolved through their original paths.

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

- `Original mesh` starts from the authored polygon mesh and skips texture-relief
  reconstruction. The default character smoothing and printer prep still run;
  switch both off when an exact authored-facet export is needed.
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

`Shape smoothing` is separate from texture relief and works with either export
mode. `Light` performs one curved subdivision (4× triangles), `Character smooth`
performs two (16×), and `Resin smooth` performs three (64×). It interpolates new
points from the posed model's authored normals while the subdivision itself
retains every original vertex. Exact-weld copies at compatible UV seams share
their curved edge points, which removes the remaining character seam facets. Open boundaries,
non-manifold edges, divergent authored normals, and extreme geometric creases
of at least 75 degrees remain straight. Every correction is bounded to prevent
normal-data spikes or inverted child faces. `Resin smooth` is the default, so an
ordinary Export click produces the smoother 64× character mesh without
configuration. The selection is retained while you browse models or refresh
the current browser tab. Switch it off for buildings, weapons, and mechanical
assets when exact hard surfaces matter. The selected Quality cap can reduce the
requested number of complete passes. Filenames record the pass actually applied
as `_base_smooth1`, `_base_smooth2`, or `_base_smooth3`.

Before subdivision, zero-area posed source faces are discarded so they cannot
turn into artificial edge fans. After a complete 64× pass, a bounded 0.01 mm
curvature-error polish may selectively split residual smooth facets. It never
uses protected boundaries, seams, non-manifold edges, or hard creases, and a
sparse polish batch is rolled back and retried at a smaller size unless its
fixed pre-refinement neighbourhood lowers total chord error without worsening
the 90th, 99th, or maximum error, the counts above five or ten degrees, or the
local topology.

`Resin smooth` also gives qualifying disconnected character parts one bounded
component-fairness round. Only fully visible, smooth, open edge-manifold parts
without protected internal seams, rigid vertices, alpha cuts, or hard creases
qualify. Candidates are ranked by residual high-tail benefit per added
triangle, with a small-component tier so accessories such as cloth aprons are
not starved by a much larger body mesh. The round is all-or-nothing, limited to
one conforming 4× refinement per part and a 5% global pre-print growth quota.
The refinement itself retains every existing vertex exactly. A following
four-step (two-cycle) normal relaxation may move only safe interior weld groups;
its total movement from the refined surface is capped by the smaller of 0.025
mm and 15% of the local median edge. Boundaries, axis-aligned bounds extrema,
protected/hard/rigid features, alpha transitions, and any weld shared outside
the part remain bit-exact. The whole part is rolled back unless bounds and welded
topology remain exact, all children stay nondegenerate and correctly oriented,
the 90th-percentile dihedral remains below two degrees, the 99th-percentile and
maximum high-angle tails do not worsen, and total squared bending decreases.

Large connected character meshes receive a separate broad-surface fairness
pass before that component round. It splits the mesh into smooth patches at
protected seams, hard creases, visibility boundaries, and non-manifold edges,
then performs a normal-projected Taubin relaxation on existing 64× vertices;
it does not add polygons. Patch boundaries, silhouettes, rigid attachments,
shared external welds, and axis-aligned extrema remain bit-exact. Adaptive
profiles cap movement at the smaller of 0.15 mm and 30% of the local median
subdivided edge, falling back through gentler limits when necessary. A patch is retained only
when bounds and face orientation remain exact, the 90th-, 99th-, and maximum
dihedral tails do not worsen, high-angle counts do not increase, and total
squared bending decreases. This targets the broad polygon bands that can remain
on torsos, limbs, cloth, and other large curved surfaces after subdivision.

`Printer prep` runs after smoothing and defaults to `Standard`. Closed/local
walls and ordinary open sheets use 0.4 mm, while broad cloth uses 0.5 mm. A
orientable open surface is boundary-capped into one filled exterior volume; a
zero-volume sheet is still given paired faces and a stitched rim. A panel receives
that cloth-only margin only when it has both a substantial open boundary and a
large physical span relative to the requested thickness. This was tuned against
the Amani Beastmaster loincloth and leaves smaller hair, shoulder-pad, and weapon
sheets at 0.4 mm; large mostly closed body components are sealed rather than
offset into a hollow membrane. `Fine` uses 0.3 mm features / 0.4 mm broad
cloth, `Durable unsupported detail` uses 0.6 mm throughout, and a custom
0.2–2.0 mm control applies one explicit value throughout. These are miniature feature-thickness
targets, not resin layer heights, FDM defaults, or the 1–1.5 mm outer wall used
when deliberately hollowing a larger resin model. The pass follows the Blender
3D Print Toolbox thickness-check idea: deterministic inward rays sample closed
surfaces and locate an opposing
wall inside the chosen distance. Unlike the Blender check, which only reports
thin faces, this exporter moves both detected sides outward toward the local
wall target. Exact-weld copies move together so UV seams do not split. An
inversion guard can attenuate or retain an unsafe adjustment, and the export
report calls out those cases instead of claiming that every sampled wall reached
the target.

Many Warcraft character details are open, zero-thickness sheets and therefore
cannot be found as two-sided walls. A conflict-free open manifold is classified
using its projected span and open-boundary complexity.
Non-planar volume-like components receive triangulated boundary caps and keep
their original outer surface; they do not receive a second inward surface. A
conflict-free open sheet may first have mixed triangle winding normalized; the export report
records that repair. Safe orientable sheets then receive front and back surfaces
separated by the chosen thickness plus a stitched boundary rim. At folds, the offset is projected
against every incident face so the selected sheet target is measured across
the cloth face, not merely between paired vertices. A crease of
at least 75 degrees becomes a patch boundary only when every resulting patch is
independently safe to shell
and the split strictly reduces unsafe miter welds. Those accepted patches form
overlapping closed prisms at the crease and their generated side faces receive
the same filtered opposing-wall clearance repair as closed geometry. Boundary
rims, shared-weld neighbours, and same-side fold contacts are excluded from that
test. If the conservative split is not safe, the bounded half-target fallback
remains in place and is counted in the export report instead of growing a miter
spike.

Open-sheet shells use a 0.1% numeric safety allowance before Float32 STL
serialization so coordinate rounding does not turn a requested separation into
a value just below its target. This does not change the selected wall target or
the closed-wall repair. Unambiguous branched attachments, such as a banner
sharing several edges with its pole or mount, are partitioned into their
manifold body and open sheet before repair. The operation is atomic per open
component: if a sheet shell cannot fit the complete triangle cap, that component
remains unchanged and the export reports it. If a boundary cannot be repaired,
non-planar, self-intersecting, or nonmanifold, the component is retained and the
export reports that it was not sealed rather than claiming solid output. Any branched fan that
cannot be resolved unambiguously, plus other non-orientable or non-manifold
regions, is retained and reported instead of being guessed.

Binary STL has no unit metadata. `Finished height` therefore defaults to a
75 mm display miniature and normalizes the exported coordinates before the
0.4 mm feature / 0.5 mm broad-cloth targets are serialized. Tabletop 32 mm, display 150 mm,
a custom 10–500 mm target, and unchanged source units remain available. Scaling the STL
again after import also scales the repaired sheet or adjusted wall, so choose
the intended finished height in the exporter when possible. This pass repairs
mesh geometry; it does not choose a layer height, generate supports, or make a
printability guarantee. Default filenames include
`_height75mm_target0p4mm_cloth0p5mm`.
Supports and a base remain slicer operations.

`Relief smoothing` post-processes only the generated signed relief after that
subdivision. `Resin · 2 cycles` is the default; `Light` and `Strong` provide one
and four cycles, while `Off · exact relief` retains the unsmoothed output from
the saved baseline. The edge-aware pass preserves the posed base positions,
source boundaries, hard creases, material/UV seams, alpha-cut transitions, and
normal-confirmed trim. It also caps height changes and preserves the
area-weighted mean relief so smoothing cannot freely shrink or inflate a part.
Detailed filenames include `_relief_smooth1`, `_relief_smooth2`, or
`_relief_smooth4`.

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
the default resin preset normalizes the finished model to 75 mm tall; `Keep
source units` retains one Warcraft unit as one STL unit.

The project is built in the cached rootless Podman Node image because the host
Bazzite installation intentionally has no system Node/npm installation:

```bash
podman run --rm --userns=keep-id \
  --security-opt label=disable -v "$PWD:/workspace" -w /workspace \
  docker.io/library/node:22-bookworm-slim npm run build
```
