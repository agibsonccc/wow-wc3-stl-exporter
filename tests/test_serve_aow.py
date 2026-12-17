import importlib.util
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


PROJECT_ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("serve_aow", PROJECT_ROOT / "serve-aow.py")
SERVE_AOW = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SERVE_AOW)


class BaseUnitCatalogTests(unittest.TestCase):
    def setUp(self):
        self.handler = object.__new__(SERVE_AOW.AoWRequestHandler)

    def test_base_units_are_a_distinct_casc_category(self):
        category = self.handler._base_unit_category()
        models = [
            model
            for race in category["races"]
            for component in race["components"]
            for model in component["models"]
        ]

        self.assertEqual(category["id"], "base-units")
        self.assertEqual(category["label"], "Base Warcraft III · Units")
        self.assertEqual(category["source"], "Warcraft III CASC")
        self.assertEqual(len(category["races"]), 9)
        self.assertEqual(len(models), 1349)
        self.assertEqual(len({model["path"].casefold() for model in models}), len(models))
        self.assertTrue(all(model["path"].startswith("units/") for model in models))
        self.assertTrue(all("casc-contents?path=units/" in model["url"] for model in models))

    def test_loose_units_are_explicitly_labelled_mixed(self):
        _, label, _ = self.handler._general_category_metadata(("Units",))

        self.assertEqual(label, "Installed loose · Units (mixed)")


class RelativeAssetResolutionTests(unittest.TestCase):
    def setUp(self):
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary_directory.name)
        self.handler = object.__new__(SERVE_AOW.AoWRequestHandler)
        self.handler.wc3_root = self.root
        self.handler.__class__._asset_name_index = None

    def tearDown(self):
        self.handler.__class__._asset_name_index = None
        self.temporary_directory.cleanup()

    def write_asset(self, relative_path, content=b"asset"):
        path = self.root / relative_path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        return path.resolve()

    def test_hardcoded_model_directory_falls_back_to_model_relative_filename(self):
        expected = self.write_asset("Collection/Model/body_diffuse.dds")

        resolved = self.handler._resolve_asset(
            "Old/Absolute/Model/body_diffuse.dds",
            "Collection/Model/example.mdx",
        )

        self.assertEqual(resolved, expected)

    def test_missing_texture_uses_proven_matching_prefixed_family(self):
        self.write_asset("Collection/Model/statue_normal.dds", b"same-normal-map")
        self.write_asset("Shared/zandalari_statue_normal.dds", b"same-normal-map")
        expected = self.write_asset("Shared/zandalari_statue_diffuse.dds", b"diffuse-map")

        resolved = self.handler._resolve_asset(
            "Collection/Model/statue_diffuse.dds",
            "Collection/Model/example.mdx",
        )

        self.assertEqual(resolved, expected)

    def test_prefixed_family_is_rejected_when_companion_maps_differ(self):
        self.write_asset("Collection/Model/statue_normal.dds", b"model-normal-map")
        self.write_asset("Shared/zandalari_statue_normal.dds", b"different-normal")
        self.write_asset("Shared/zandalari_statue_diffuse.dds", b"diffuse-map")

        resolved = self.handler._resolve_asset(
            "Collection/Model/statue_diffuse.dds",
            "Collection/Model/example.mdx",
        )

        self.assertIsNone(resolved)

    def test_relative_fallback_is_not_used_without_model_context(self):
        self.write_asset("Collection/Model/body_diffuse.dds")

        self.assertIsNone(self.handler._resolve_asset("Old/Absolute/Model/body_diffuse.dds"))


class WarcraftRootDiscoveryTests(unittest.TestCase):
    def test_discovers_single_install_without_machine_specific_source_path(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            search_root = Path(temporary_directory)
            expected = search_root / "prefix" / "Warcraft III" / "_retail_"
            expected.mkdir(parents=True)

            with patch.dict(os.environ, {}, clear=True):
                self.assertEqual(SERVE_AOW.discover_wc3_root(search_root), expected.resolve())

    def test_environment_override_takes_priority(self):
        configured = "/configured/warcraft/root"

        with patch.dict(
            os.environ,
            {SERVE_AOW.WARCRAFT_ROOT_ENVIRONMENT_VARIABLE: configured},
            clear=True,
        ):
            self.assertEqual(SERVE_AOW.discover_wc3_root(Path("/unused")), Path(configured))


if __name__ == "__main__":
    unittest.main()
