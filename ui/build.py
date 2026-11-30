"""Build a self-contained sandboxed Orca panel and its direct browser preview."""
import json
from pathlib import Path
from textwrap import indent

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "ui"


def contents():
    policy = json.loads((ROOT / "delivery_control/default-policy.json").read_text())
    fixture = json.loads((ROOT / "fixtures/overview.json").read_text())
    version = json.loads((ROOT / "orca-plugin.json").read_text())["version"]
    data = json.dumps(dict(policy=policy, fixture=fixture, version=version), ensure_ascii=False).replace("<", "\\u003c")
    return """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Delivery Control</title>
<style>
""" + (SOURCE / "style.css").read_text() + (SOURCE / "sessions.css").read_text() + """
</style>
</head>
<body>
<div id="app"></div>
<div id="feedback" role="status" aria-live="polite"></div>
<script id="defaults" type="application/json">""" + data + """</script>
<script>
function createTaskViews(root, feedback, rehearsal) {
""" + indent((SOURCE / "panel.js").read_text(), "  ") + """}
</script>
<script>
function initializePanel(app, feedback) {
""" + indent((SOURCE / "sessions.js").read_text(), "  ") + """}
</script>
<script>
const app = document.getElementById("app");
const feedback = document.getElementById("feedback");
const rehearsal = location.protocol === "file:" &&
  new URLSearchParams(location.search).has("controller") && !window.orca?.plugin?.request;
if (rehearsal) createTaskViews(app, feedback, true).show();
else initializePanel(app, feedback);
</script>
</body>
</html>
"""


def build():
    panel = ROOT / "panel/index.html"
    panel.parent.mkdir(parents=True, exist_ok=True)
    panel.write_text(contents(), encoding="utf-8")


if __name__ == "__main__":
    build()
