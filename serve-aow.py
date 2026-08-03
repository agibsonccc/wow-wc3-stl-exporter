#!/usr/bin/env python3
"""Serve mdx-m3-viewer plus read-only loose Warcraft III assets on loopback."""

from __future__ import annotations

import argparse
import functools
import hashlib
import json
import mimetypes
import os
import shutil
import threading
import time
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path, PurePosixPath
from urllib.parse import parse_qs, quote, urlsplit


PROJECT_ROOT = Path(__file__).resolve().parent
DEFAULT_WC3_ROOT = Path(
    "/var/home/bazzite/Faugus/default/drive_c/Program Files (x86)/Warcraft III/_retail_"
)
ALLOWED_ASSET_EXTENSIONS = {
    ".blp",
    ".dds",
    ".gif",
    ".jpeg",
    ".jpg",
    ".mdl",
    ".mdx",
    ".png",
    ".tga",
    ".tif",
    ".tiff",
    ".webp",
}
IMAGE_REFERENCE_EXTENSIONS = {
    "",
    ".blp",
    ".dds",
    ".gif",
    ".jpeg",
    ".jpg",
    ".orm",
    ".png",
    ".tga",
    ".tif",
    ".tiff",
    ".webp",
}
IMAGE_ALTERNATIVE_EXTENSIONS = (
    ".dds",
    ".blp",
    ".tga",
    ".tif",
    ".tiff",
    ".png",
    ".jpg",
    ".jpeg",
    ".webp",
    ".gif",
)
HEALTH_PATH = "/.aow-viewer-health"
HEALTH_RESPONSE = b"mdx-m3-viewer-aow-bridge\n"
COMPONENTS_PATH = "/api/components"
CATALOG_CACHE_SECONDS = 5.0
LEGACY_CATALOG_CATEGORIES = (
    ("units", "AoW · Units", ("AoW", "units")),
    ("buildings", "AoW · Buildings", ("AoW", "Buildings")),
)
CATALOG_CONTAINER_DIRECTORIES = {
    "aow",
    "csw",
    "warcraft iii re-reforged assets",
}
ALLOWED_STATIC_PATHS = {
    "/clients/sanitytest",
    "/clients/sanitytest/",
    "/clients/sanitytest/index.css",
    "/clients/sanitytest/index.html",
    "/dist/clients/sanitytest.min.js",
    "/local-aow-assets/amani-ballista/amani_ballista.mdx",
    "/local-aow-assets/amani-ballista/amani_ballista_diffuse.dds",
    "/local-aow-assets/amani-ballista/amani_ballista_normal.dds",
    "/local-aow-assets/amani-ballista/amani_ballista_orm.dds",
}


class AoWRequestHandler(SimpleHTTPRequestHandler):
    wc3_root: Path
    _catalog_cache: tuple[Path, float, bytes, str] | None = None
    _catalog_lock = threading.Lock()

    def end_headers(self) -> None:
        # This is a local development viewer. Never let a browser keep an old
        # shader bundle after it has been rebuilt during troubleshooting.
        request_path = urlsplit(self.path).path

        if request_path in ALLOWED_STATIC_PATHS:
            self.send_header("Cache-Control", "no-store")

        super().end_headers()

    def do_GET(self) -> None:
        if not self._host_is_allowed():
            self.send_error(HTTPStatus.MISDIRECTED_REQUEST, "Loopback Host required")
            return

        request_path = urlsplit(self.path).path

        if request_path == HEALTH_PATH:
            self._serve_health(head_only=False)
        elif request_path == COMPONENTS_PATH:
            self._serve_component_catalog(head_only=False)
        elif request_path == "/assets":
            self._serve_asset(head_only=False)
        elif request_path in ALLOWED_STATIC_PATHS:
            super().do_GET()
        else:
            self.send_error(HTTPStatus.NOT_FOUND, "Viewer file not found")

    def do_HEAD(self) -> None:
        if not self._host_is_allowed():
            self.send_error(HTTPStatus.MISDIRECTED_REQUEST, "Loopback Host required")
            return

        request_path = urlsplit(self.path).path

        if request_path == HEALTH_PATH:
            self._serve_health(head_only=True)
        elif request_path == COMPONENTS_PATH:
            self._serve_component_catalog(head_only=True)
        elif request_path == "/assets":
            self._serve_asset(head_only=True)
        elif request_path in ALLOWED_STATIC_PATHS:
            super().do_HEAD()
        else:
            self.send_error(HTTPStatus.NOT_FOUND, "Viewer file not found")

    def _serve_health(self, head_only: bool) -> None:
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(HEALTH_RESPONSE)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

        if not head_only:
            self.wfile.write(HEALTH_RESPONSE)

    def _host_is_allowed(self) -> bool:
        host = self.headers.get("Host", "").casefold()
        port = self.server.server_port

        return host in {f"127.0.0.1:{port}", f"localhost:{port}"}

    @staticmethod
    def _display_name(name: str) -> str:
        return " ".join(name.replace("_", " ").split())

    def _asset_record(self, path: Path) -> dict[str, object] | None:
        # Catalog entries are deliberately limited to the same file types that
        # the read-only /assets bridge is willing to serve. Symlinks are not
        # catalogued, even when their current target happens to be safe.
        extension = path.suffix.casefold()
        is_model = extension in {".mdx", ".mdl"}

        if path.is_symlink() or not path.is_file() or extension not in ALLOWED_ASSET_EXTENSIONS:
            return None

        try:
            relative_path = path.relative_to(self.wc3_root).as_posix()
            stat = path.stat()
        except (OSError, ValueError):
            if is_model:
                self._catalog_skipped_models += 1
            return None

        model_format = self._model_format(path, stat.st_size) if is_model else None

        if is_model:
            if model_format is None:
                self._catalog_skipped_models += 1
                return None

            asset_format = model_format
        else:
            asset_format = extension.removeprefix(".")

        is_portrait = is_model and "portrait" in path.stem.casefold()

        return {
            "name": path.name,
            "path": relative_path,
            "url": f"/assets?path={quote(relative_path, safe='/')}",
            "type": "model" if is_model else "texture",
            "format": asset_format,
            "portrait": is_portrait,
            "size": stat.st_size,
            "mtimeMs": stat.st_mtime_ns // 1_000_000,
        }

    @staticmethod
    def _model_format(path: Path, size: int) -> str | None:
        try:
            with path.open("rb") as source:
                sample = source.read(4096)
        except OSError:
            return None

        # Some loose Warcraft assets contain binary MDX data despite having an
        # .mdl suffix. Detect the payload rather than trusting the filename so
        # the browser fetches those files as ArrayBuffers.
        if size >= 12 and sample[:4] == b"MDLX":
            return "mdx"

        # FormatVersion is the same bounded text signature used by the viewer's
        # MDL parser. Non-ASCII UTF-8 is valid elsewhere in an MDL, so do not
        # reject a model merely because its first block is not pure ASCII.
        if sample and b"\0" not in sample and b"FormatVersion" in sample:
            return "mdl"

        return None

    @staticmethod
    def _directory_string(directory: tuple[str, ...]) -> str:
        return "/".join(directory)

    @staticmethod
    def _directory_key_sort(directory: tuple[str, ...]) -> tuple[tuple[str, str], ...]:
        return tuple((part.casefold(), part) for part in directory)

    @staticmethod
    def _record_sort_key(record: dict[str, object]) -> tuple[str, str]:
        path = str(record["path"])
        return path.casefold(), path

    def _scan_catalog_tree(self) -> dict[str, object]:
        files_by_directory: dict[tuple[str, ...], list[dict[str, object]]] = {}
        children_by_directory: dict[tuple[str, ...], list[tuple[str, ...]]] = {}
        directories: set[tuple[str, ...]] = set()
        seen_directories = {self.wc3_root.resolve()}
        self._catalog_skipped_symlink_models = 0
        self._catalog_skipped_symlink_directories = 0

        for current_root, directory_names, file_names in os.walk(self.wc3_root, followlinks=False):
            current_path = Path(current_root)

            try:
                current_key = current_path.relative_to(self.wc3_root).parts
            except ValueError:
                directory_names[:] = []
                continue

            directories.add(current_key)
            safe_directory_names: list[str] = []
            child_keys: list[tuple[str, ...]] = []

            for directory_name in sorted(directory_names, key=lambda name: (name.casefold(), name)):
                child_path = current_path / directory_name

                if child_path.is_symlink():
                    self._catalog_skipped_symlink_directories += 1
                    continue

                try:
                    resolved_child = child_path.resolve(strict=True)
                    resolved_child.relative_to(self.wc3_root)
                except (FileNotFoundError, OSError, ValueError):
                    continue

                if not resolved_child.is_dir() or resolved_child in seen_directories:
                    continue

                seen_directories.add(resolved_child)
                safe_directory_names.append(directory_name)
                child_keys.append((*current_key, directory_name))

            directory_names[:] = safe_directory_names
            children_by_directory[current_key] = child_keys
            records: list[dict[str, object]] = []

            for file_name in sorted(file_names, key=lambda name: (name.casefold(), name)):
                file_path = current_path / file_name
                extension = file_path.suffix.casefold()

                if extension not in ALLOWED_ASSET_EXTENSIONS:
                    continue

                if file_path.is_symlink():
                    if extension in {".mdx", ".mdl"}:
                        self._catalog_skipped_symlink_models += 1
                    continue

                record = self._asset_record(file_path)

                if record is not None:
                    records.append(record)

            records.sort(key=self._record_sort_key)
            files_by_directory[current_key] = records

        return {
            "directories": directories,
            "files": files_by_directory,
            "children": children_by_directory,
        }

    def _records_under(
        self,
        directory: tuple[str, ...],
        index: dict[str, object],
    ) -> list[dict[str, object]]:
        files_by_directory = index["files"]
        children_by_directory = index["children"]
        records: list[dict[str, object]] = []
        pending = [directory]

        while pending:
            current = pending.pop()
            records.extend(files_by_directory.get(current, []))
            pending.extend(reversed(children_by_directory.get(current, [])))

        records.sort(key=self._record_sort_key)
        return records

    @staticmethod
    def _subtree_model_counts(index: dict[str, object]) -> dict[tuple[str, ...], int]:
        directories = index["directories"]
        files_by_directory = index["files"]
        counts = {
            directory: sum(record["type"] == "model" for record in files_by_directory.get(directory, []))
            for directory in directories
        }

        for directory in sorted(directories, key=len, reverse=True):
            if directory:
                counts[directory[:-1]] = counts.get(directory[:-1], 0) + counts[directory]

        return counts

    def _dependency_records(
        self,
        directory: tuple[str, ...],
        index: dict[str, object],
        subtree_model_counts: dict[tuple[str, ...], int],
    ) -> list[dict[str, object]]:
        files_by_directory = index["files"]
        children_by_directory = index["children"]
        records = list(files_by_directory.get(directory, []))

        # A generic model-folder component owns direct siblings and descendants
        # that contain textures but no models. A descendant model subtree gets
        # its own component, preventing a high-level folder from pulling an
        # entire collection into every load.
        for child in children_by_directory.get(directory, []):
            if subtree_model_counts.get(child, 0) == 0:
                records.extend(self._records_under(child, index))

        records.sort(key=self._record_sort_key)
        return records

    @staticmethod
    def _primary_model_path(models: list[dict[str, object]], folder_name: str) -> str | None:
        normalized_folder = "".join(character for character in folder_name.casefold() if character.isalnum())

        def model_key(model: dict[str, object]) -> tuple[object, ...]:
            model_path = PurePosixPath(str(model["path"]))
            normalized_stem = "".join(
                character for character in model_path.stem.casefold() if character.isalnum()
            )

            return (
                bool(model["portrait"]),
                normalized_stem != normalized_folder,
                len(model_path.parts),
                model["format"] != "mdx",
                str(model["path"]).casefold(),
                str(model["path"]),
            )

        if not models:
            return None

        return str(min(models, key=model_key)["path"])

    def _component_record(
        self,
        component_directory: tuple[str, ...],
        files: list[dict[str, object]],
        *,
        component_id: str,
        label: str,
        scope: str,
    ) -> dict[str, object] | None:
        models = [record for record in files if record["type"] == "model"]

        if not models:
            return None

        textures = [record for record in files if record["type"] == "texture"]
        relative_path = self._directory_string(component_directory)
        folder_name = component_directory[-1] if component_directory else "Root"

        return {
            "id": component_id,
            "label": label,
            "path": relative_path,
            "scope": scope,
            "primaryModel": self._primary_model_path(models, folder_name),
            "models": models,
            "assets": files,
            "modelCount": len(models),
            "textureCount": len(textures),
        }

    def _legacy_category(
        self,
        category_id: str,
        category_label: str,
        category_directory: tuple[str, ...],
        index: dict[str, object],
        subtree_model_counts: dict[tuple[str, ...], int],
        consumed_models: set[str],
    ) -> dict[str, object]:
        files_by_directory = index["files"]
        children_by_directory = index["children"]
        directories = index["directories"]
        races: list[dict[str, object]] = []

        if category_directory not in directories:
            return {
                "id": category_id,
                "label": category_label,
                "path": self._directory_string(category_directory),
                "races": races,
            }

        category_root = self._component_record(
            category_directory,
            list(files_by_directory.get(category_directory, [])),
            component_id="__root__",
            label="Models",
            scope="category-root",
        )

        if category_root is not None:
            races.append(
                {
                    "id": "__root__",
                    "label": f"{category_label} root",
                    "path": self._directory_string(category_directory),
                    "components": [category_root],
                }
            )
            consumed_models.update(str(model["path"]) for model in category_root["models"])

        for race_directory in children_by_directory.get(category_directory, []):
            if subtree_model_counts.get(race_directory, 0) == 0:
                continue

            components: list[dict[str, object]] = []
            root_component = self._component_record(
                race_directory,
                list(files_by_directory.get(race_directory, [])),
                component_id="__root__",
                label=f"{self._display_name(race_directory[-1])} (race root)",
                scope="race-root",
            )

            if root_component is not None:
                components.append(root_component)

            for component_directory in children_by_directory.get(race_directory, []):
                if subtree_model_counts.get(component_directory, 0) == 0:
                    continue

                component = self._component_record(
                    component_directory,
                    self._records_under(component_directory, index),
                    component_id=component_directory[-1],
                    label=self._display_name(component_directory[-1]),
                    scope="component-folder",
                )

                if component is not None:
                    components.append(component)

            if not components:
                continue

            for component in components:
                consumed_models.update(str(model["path"]) for model in component["models"])

            races.append(
                {
                    "id": race_directory[-1],
                    "label": self._display_name(race_directory[-1]),
                    "path": self._directory_string(race_directory),
                    "components": components,
                }
            )

        return {
            "id": category_id,
            "label": category_label,
            "path": self._directory_string(category_directory),
            "races": races,
        }

    @staticmethod
    def _general_category_directory(model_path: str) -> tuple[str, ...]:
        parts = PurePosixPath(model_path).parts

        if len(parts) == 1:
            return ()

        if parts[0].casefold() in CATALOG_CONTAINER_DIRECTORIES and len(parts) >= 3:
            return parts[:2]

        return parts[:1]

    def _general_category_metadata(self, directory: tuple[str, ...]) -> tuple[str, str, str]:
        path = self._directory_string(directory)

        if not directory:
            return "catalog:root", "Warcraft III root", path

        if len(directory) >= 2 and directory[0].casefold() in CATALOG_CONTAINER_DIRECTORIES:
            label = f"{self._display_name(directory[0])} · {self._display_name(directory[1])}"
        elif directory[0].casefold() in {"units", "buildings"}:
            label = f"Warcraft · {self._display_name(directory[0])}"
        else:
            label = self._display_name(directory[0])

        return f"catalog:{path}", label, path

    def _general_categories(
        self,
        index: dict[str, object],
        subtree_model_counts: dict[tuple[str, ...], int],
        consumed_models: set[str],
    ) -> list[dict[str, object]]:
        files_by_directory = index["files"]
        grouped: dict[
            tuple[str, ...],
            dict[tuple[str, ...], dict[tuple[str, ...], list[dict[str, object]]]],
        ] = {}

        for model_directory, records in files_by_directory.items():
            for model in records:
                if model["type"] != "model" or str(model["path"]) in consumed_models:
                    continue

                category_directory = self._general_category_directory(str(model["path"]))
                relative_directory = model_directory[len(category_directory):]
                group_directory = (
                    (*category_directory, relative_directory[0])
                    if relative_directory
                    else category_directory
                )
                grouped.setdefault(category_directory, {}).setdefault(group_directory, {}).setdefault(
                    model_directory,
                    [],
                ).append(model)

        categories: list[dict[str, object]] = []

        for category_directory in sorted(grouped, key=self._directory_key_sort):
            category_id, category_label, category_path = self._general_category_metadata(category_directory)
            races: list[dict[str, object]] = []

            for group_directory in sorted(grouped[category_directory], key=self._directory_key_sort):
                components: list[dict[str, object]] = []

                for model_directory in sorted(
                    grouped[category_directory][group_directory],
                    key=self._directory_key_sort,
                ):
                    relative_component = model_directory[len(group_directory):]
                    component_id = "/".join(relative_component) if relative_component else "__root__"
                    component_label = (
                        " › ".join(self._display_name(part) for part in relative_component)
                        if relative_component
                        else "Models"
                    )
                    component = self._component_record(
                        model_directory,
                        self._dependency_records(model_directory, index, subtree_model_counts),
                        component_id=component_id,
                        label=component_label,
                        scope="model-folder",
                    )

                    if component is not None:
                        components.append(component)

                if not components:
                    continue

                is_category_root = group_directory == category_directory
                group_id = "__root__" if is_category_root else group_directory[-1]
                group_label = (
                    f"{category_label} root"
                    if is_category_root
                    else self._display_name(group_directory[-1])
                )
                races.append(
                    {
                        "id": group_id,
                        "label": group_label,
                        "path": self._directory_string(group_directory),
                        "components": components,
                    }
                )

            categories.append(
                {
                    "id": category_id,
                    "label": category_label,
                    "path": category_path,
                    "races": races,
                }
            )

        return categories

    def _build_component_catalog(self) -> dict[str, object]:
        self._catalog_skipped_models = 0
        index = self._scan_catalog_tree()
        subtree_model_counts = self._subtree_model_counts(index)
        consumed_models: set[str] = set()
        categories = [
            self._legacy_category(
                category_id,
                category_label,
                category_parts,
                index,
                subtree_model_counts,
                consumed_models,
            )
            for category_id, category_label, category_parts in LEGACY_CATALOG_CATEGORIES
        ]
        categories.extend(self._general_categories(index, subtree_model_counts, consumed_models))

        all_models = [
            str(record["path"])
            for records in index["files"].values()
            for record in records
            if record["type"] == "model"
        ]
        catalogued_models = [
            str(model["path"])
            for category in categories
            for race in category["races"]
            for component in race["components"]
            for model in component["models"]
        ]
        total_races = sum(len(category["races"]) for category in categories)
        total_components = sum(
            len(race["components"])
            for category in categories
            for race in category["races"]
        )
        total_assets = sum(
            len(component["assets"])
            for category in categories
            for race in category["races"]
            for component in race["components"]
        )
        unique_catalogued_models = set(catalogued_models)

        return {
            "version": 2,
            "categories": categories,
            "totals": {
                "categories": len(categories),
                "races": total_races,
                "components": total_components,
                "models": len(catalogued_models),
                "assets": total_assets,
                "skippedModels": self._catalog_skipped_models,
                "skippedSymlinkModels": self._catalog_skipped_symlink_models,
                "skippedSymlinkDirectories": self._catalog_skipped_symlink_directories,
                "uncataloguedModels": len(set(all_models) - unique_catalogued_models),
                "duplicateModels": len(catalogued_models) - len(unique_catalogued_models),
            },
        }

    def _component_catalog_response(self) -> tuple[bytes, str]:
        now = time.monotonic()

        with self._catalog_lock:
            cached = self._catalog_cache

            if cached is not None:
                cached_root, expires_at, payload, etag = cached

                if cached_root == self.wc3_root and now < expires_at:
                    return payload, etag

            payload = json.dumps(
                self._build_component_catalog(),
                ensure_ascii=False,
                separators=(",", ":"),
            ).encode("utf-8")
            etag = f'"{hashlib.sha256(payload).hexdigest()}"'
            self.__class__._catalog_cache = (
                self.wc3_root,
                now + CATALOG_CACHE_SECONDS,
                payload,
                etag,
            )

        return payload, etag

    def _serve_component_catalog(self, head_only: bool) -> None:
        payload, etag = self._component_catalog_response()

        if self.headers.get("If-None-Match") == etag:
            self.send_response(HTTPStatus.NOT_MODIFIED)
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            return

        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("ETag", etag)
        self.end_headers()

        if not head_only:
            try:
                self.wfile.write(payload)
            except (BrokenPipeError, ConnectionResetError):
                # A refresh or closed browser tab can cancel this relatively
                # large local response while the catalog itself remains valid.
                pass

    def _resolve_image_alternative(
        self,
        directory: Path,
        requested_name: str,
        excluded_extensions: set[str] | None = None,
    ) -> Path | None:
        requested = Path(requested_name)
        requested_extension = requested.suffix.casefold()

        if requested_extension not in IMAGE_REFERENCE_EXTENSIONS:
            return None

        requested_stems = (requested.stem.casefold(), requested.name.casefold())
        extension_rank = {
            extension: rank
            for rank, extension in enumerate(IMAGE_ALTERNATIVE_EXTENSIONS)
        }
        candidates: dict[tuple[int, int], set[Path]] = {}

        try:
            entries = list(os.scandir(directory))
        except (FileNotFoundError, NotADirectoryError, PermissionError):
            return None

        for entry in entries:
            candidate = Path(entry.path)
            candidate_extension = candidate.suffix.casefold()

            if (
                not entry.is_file(follow_symlinks=True)
                or candidate_extension not in extension_rank
                or excluded_extensions is not None
                and candidate_extension in excluded_extensions
            ):
                continue

            candidate_stem = candidate.stem.casefold()

            if candidate_stem not in requested_stems:
                continue

            stem_rank = requested_stems.index(candidate_stem)

            try:
                resolved = candidate.resolve(strict=True)
                resolved.relative_to(self.wc3_root)
            except (FileNotFoundError, OSError, ValueError):
                continue

            candidates.setdefault(
                (stem_rank, extension_rank[candidate_extension]),
                set(),
            ).add(resolved)

        for rank in sorted(candidates):
            resolved_matches = candidates[rank]

            if len(resolved_matches) == 1:
                return resolved_matches.pop()

            # Same-stem, same-format files with different targets are
            # ambiguous. Do not guess based on directory enumeration order.
            return None

        return None

    def _resolve_asset(self, requested_path: str) -> Path | None:
        normalized = requested_path.replace("\\", "/").strip("/")
        parts = PurePosixPath(normalized).parts

        if not parts or any(part in {"", ".", ".."} or ":" in part for part in parts):
            return None

        current = self.wc3_root

        for index, part in enumerate(parts):
            if index == len(parts) - 1 and Path(part).suffix.casefold() in {"", ".orm", ".tif", ".tiff"}:
                alternative = self._resolve_image_alternative(
                    current,
                    part,
                    excluded_extensions={".tif", ".tiff"},
                )

                if alternative is not None:
                    current = alternative
                    continue

            direct = current / part

            if direct.exists():
                current = direct
                continue

            try:
                matches = [entry for entry in os.scandir(current) if entry.name.casefold() == part.casefold()]
            except (FileNotFoundError, NotADirectoryError, PermissionError):
                return None

            if not matches:
                if index == len(parts) - 1:
                    alternative = self._resolve_image_alternative(current, part)

                    if alternative is not None:
                        current = alternative
                        continue

                return None

            resolved_matches = {Path(entry.path).resolve() for entry in matches}

            if len(resolved_matches) != 1:
                return None

            current = resolved_matches.pop()

        try:
            resolved = current.resolve(strict=True)
            resolved.relative_to(self.wc3_root)
        except (FileNotFoundError, OSError, ValueError):
            return None

        if not resolved.is_file() or resolved.suffix.casefold() not in ALLOWED_ASSET_EXTENSIONS:
            return None

        return resolved

    def _serve_asset(self, head_only: bool) -> None:
        query = parse_qs(urlsplit(self.path).query)
        requested_values = query.get("path", [])

        if len(requested_values) != 1:
            self.send_error(HTTPStatus.BAD_REQUEST, "Exactly one asset path is required")
            return

        asset_path = self._resolve_asset(requested_values[0])

        if asset_path is None:
            self.send_error(HTTPStatus.NOT_FOUND, "Loose Warcraft asset not found")
            return

        stat = asset_path.stat()
        content_type = mimetypes.guess_type(asset_path.name)[0] or "application/octet-stream"

        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(stat.st_size))
        self.send_header("X-Warcraft-Asset-Format", asset_path.suffix.casefold().removeprefix("."))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()

        if not head_only:
            with asset_path.open("rb") as source:
                shutil.copyfileobj(source, self.wfile)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--wc3-root", type=Path, default=DEFAULT_WC3_ROOT)
    args = parser.parse_args()

    wc3_root = args.wc3_root.resolve(strict=True)

    if not wc3_root.is_dir():
        parser.error(f"Warcraft root is not a directory: {wc3_root}")

    AoWRequestHandler.wc3_root = wc3_root
    handler = functools.partial(AoWRequestHandler, directory=str(PROJECT_ROOT))

    with ThreadingHTTPServer(("127.0.0.1", args.port), handler) as server:
        print(f"Warcraft III model server: http://127.0.0.1:{args.port}", flush=True)

        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
