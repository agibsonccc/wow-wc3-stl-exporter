# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Context

A fork of `mdx-m3-viewer` (WebGL viewer and file parsers for Warcraft III MDX/MDL and StarCraft II M3; upstream is no longer maintained). The `aow-local` branch adds a local **Age of Warcraft (AoW) model browser** built on the `clients/sanitytest` client, along with HD rendering fixes and a posed-model **STL export** pipeline for 3D printing. `LOCAL_AOW_SETUP.md` is the user-facing spec for that work: it describes export options, smoothing and relief behavior, and asset resolution in detail. Read it before changing STL or asset-resolution behavior, and keep it in sync with any change.

## Toolchain

The host (Bazzite) intentionally has **no system Node/npm**. Run Node commands inside the rootless Podman Node image:

```bash
podman run --rm --userns=keep-id --security-opt label=disable \
  -v "$PWD:/workspace" -w /workspace \
  docker.io/library/node:22-bookworm-slim <command>
```

Python 3 is available on the host for `serve-aow.py` and its tests.

## Commands

(Run the Node commands inside the container described above.)

- `npm run build`: webpack production build of every client into `dist/clients/*.min.js`. The AoW viewer needs `dist/clients/sanitytest.min.js` and `sanitytest-stl-worker.min.js`.
- `npm run dev`: webpack in watch mode.
- `npx tsc`: compiles `src/` to `dist/cjs` (CommonJS and typings). **Most tests import from `dist/cjs`, so run `tsc` before running them.**
- `npm run test:stl`: runs `tsc`, then the STL/HD-skin subset of tests.
- To run a single test: `npx tsc && node --test tests/<name>.test.cjs`. The `.mjs` tests import `.ts` sources directly and need `node --experimental-strip-types --test tests/stlsmoothing.test.mjs`.
- To run every Node test: `npx tsc && node --experimental-strip-types --test tests/*.test.cjs tests/*.test.mjs`
- Server tests: `python3 -m unittest tests/test_serve_aow.py`
- Lint: `npx eslint src --ext .ts` (`.eslintrc.json`: 2-space indent, semicolons, explicit function return types; `clients/` and `dist/` are ignored).

Running the AoW viewer (needs a built bundle):
- `./start.sh [port]` starts `serve-aow.py` as the `aow-model-viewer.service` systemd user unit (default port 8765). `./stop.sh` stops it. View logs with `journalctl --user --unit aow-model-viewer.service`.
- `./run-aow-viewer.sh [port]` is the foreground variant: it opens the browser and logs to `viewer-server.log`.
- Open `http://localhost:8765/clients/sanitytest/`.

## Architecture

**Library layers (`src/`)**
- `src/parsers/`: standalone format readers and writers (mdlx, m3, blp, dds, tga, mpq, w3x, ini, slk). They have no viewer or DOM dependency, so they can be tested in Node.
- `src/viewer/`: the WebGL engine. `ModelViewer` (`viewer.ts`) owns resources and scenes. Format support is plugged in through handlers (`src/viewer/handlers/{mdx,m3,blp,dds,tga,w3x}`) registered with `viewer.addHandler(handler, pathSolver)`. A path solver maps a model's internal texture/model paths to fetchable URLs, and it may be async. Each `Model` is a shared resource, and each `ModelInstance` holds per-instance animation and pose state. MDX HD (Reforged) materials have a separate render path (`setupgeosets.ts`, `geoset.ts`, `handlers/mdx/shaders`).
- `src/utils/`: tools built on the parsers and viewer: the MDX sanity test (`utils/mdlx/sanitytest`), the Jass/Lua context, map utilities, and the STL export modules.
- Per `CONTRIBUTING.md`, real-time (per-frame) viewer code must avoid heap allocations and prefer typed arrays.

**STL export pipeline (`src/utils/mdlx/stl*.ts`, `posedstl.ts`)**
1. `stlexportpayload.ts` snapshots the frozen pose (world matrices, visible LOD 0 geosets, and layer alphas/colors) from an `MdxModelInstance` into a plain, transferable payload.
2. `stlexportqueue.ts` is a deliberately sequential job queue. It frees each payload once its job finishes, which bounds memory use.
3. `clients/sanitytest/workers/stlexportworker.js` (its own webpack entry) runs `stlexportexecute.ts` off the main thread. That covers decoding DDS normal and coverage maps (`stldetail.ts`), fusing surface guides, and building the mesh (`posedstl.ts`). It also runs `stlsolidify.ts` (manifold-3d WASM) when printer-thickness options are set.
4. Supporting stages: `stlsmoothing.ts` handles curved subdivision and fairness passes, `stllocalthickness.ts` handles thin-feature analysis, `stlattachments.ts` handles attachment models, and `hdskin.ts` handles HD skin weights.

**AoW browser client and server**
- `serve-aow.py` is a loopback-only `SimpleHTTPRequestHandler`. It serves only an allowlist of static paths (`ALLOWED_STATIC_PATHS` plus the hashed manifold WASM). Its other endpoints are a health check (`/.aow-viewer-health`), the model catalog (`/api/components`, a scan of the discovered WC3 `_retail_` dir; override with `WARCRAFT_III_ROOT` or `--wc3-root`), and a read-only `/assets` endpoint. `/assets` does case-insensitive path resolution and texture-family fallback, and it blocks path traversal. **When a new built file must be served, add it to the allowlist.**
- `clients/shared/localorhive.js` is the path solver. It tries the local `/assets` bridge first (on localhost only) and otherwise falls back to HiveWorkshop's public CASC endpoint for stock Warcraft assets.
- `clients/sanitytest/components/`: `aowbrowser.js` is the catalog side panel, `viewer.js` handles rendering and the STL export UI (it starts the worker), and `viewercontrols.js` handles the frame scrubber and export options.
- `catalogs/` holds static catalog data that the server uses for base-game unit grouping.
