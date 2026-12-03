"""Issue #8: documented install paths, manifest, build and test gate agree."""

import importlib.util
import json
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[1]


def gate_list(script, name):
    return set(re.search(name + r'="([^"]*)"', script).group(1).split())


class ReleaseDocsTests(unittest.TestCase):
    def setUp(self):
        self.manifest = json.loads((ROOT / "orca-plugin.json").read_text())
        self.readme = (ROOT / "README.md").read_text()
        self.version = self.manifest["version"]

    def test_every_install_command_pins_the_manifest_release_tag(self):
        installs = re.findall(r"orca plugin install new4761/orca-delivery-control@(\S+)", self.readme)
        self.assertTrue(installs, "README must document a GitHub install command")
        self.assertEqual(set(installs), {"v" + self.version})
        self.assertNotRegex(self.readme, r"orca-delivery-control@(master|main)\b")

    def test_readme_describes_this_release_entry_point_and_grants(self):
        self.assertIn("## Release " + self.version, self.readme)
        self.assertIn("`" + self.manifest["main"] + "`", self.readme)
        self.assertIn(self.manifest["execution"], self.readme)
        for capability in self.manifest["capabilities"]:
            self.assertIn("`" + capability["kind"] + "`", self.readme)
        for hook in self.manifest["contributes"].get("hooks", []):
            self.assertIn("`" + hook["event"] + "`", self.readme)

    def test_manifest_entry_points_exist(self):
        self.assertTrue((ROOT / self.manifest["main"]).is_file())
        for panel in self.manifest["contributes"]["panels"]:
            self.assertTrue((ROOT / panel["entry"]).is_file())

    def test_committed_panel_matches_a_fresh_build(self):
        spec = importlib.util.spec_from_file_location("panel_build", ROOT / "ui" / "build.py")
        build = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(build)
        self.assertEqual(build.contents(), (ROOT / "panel" / "index.html").read_text(),
                         "Run python3 -B ui/build.py and commit panel/index.html")

    def test_gate_runs_every_node_suite_and_excludes_only_named_browser_and_harness_files(self):
        script = (ROOT / "scripts" / "verify.sh").read_text()
        browser, harness = gate_list(script, "BROWSER"), gate_list(script, "HARNESS")
        suites = {path.name for path in (ROOT / "tests").glob("*.mjs")}
        self.assertTrue(browser | harness <= suites, "every excluded suite must exist")
        self.assertIn("unittest discover -s tests", script)
        for name in harness:
            self.assertIn("process.argv", (ROOT / "tests" / name).read_text(), name + " is a live harness")
        self.assertIn("scripts/verify.sh", self.readme)

    def test_historical_pilot_builder_is_labelled(self):
        self.assertIn("build_supervised_plugin.py", self.readme)
        section = self.readme[self.readme.index("build_supervised_plugin.py") - 600:][:1200]
        self.assertRegex(section, r"[Hh]istorical")


if __name__ == "__main__":
    unittest.main()
