"""The runtime image must carry every production module: one left out only fails in production."""
import ast
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
# Test oracles that run from the mounted source and never enter the runtime image.
DEVELOPMENT_ONLY = {"differential_cases.py", "property_cases.py"}


def runtime_files():
    """Sources of the context COPY instructions in the runtime stage of the Dockerfile."""
    text = (HERE / "Dockerfile").read_text(encoding="utf-8").replace("\\\n", " ")
    stage = text.split(" AS runtime\n", 1)[1].split("\nFROM ", 1)[0]
    files = []
    for line in stage.splitlines():
        words = line.split()
        if words[:1] == ["COPY"] and not any(word.startswith("--from=") for word in words):
            files += [word for word in words[1:-1] if not word.startswith("--")]
    return files


def local_imports(path):
    """Sibling modules a source imports anywhere, including inside functions."""
    names = set()
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
        if isinstance(node, ast.Import):
            names |= {alias.name for alias in node.names}
        elif isinstance(node, ast.ImportFrom) and node.level == 0:
            names.add(node.module)
    return {name + ".py" for name in names if (HERE / (name + ".py")).is_file()}


class ImageContentsTests(unittest.TestCase):
    def test_every_production_module_is_copied(self):
        production = {path.name for path in HERE.glob("*.py")
                      if not path.name.startswith("test_")} - DEVELOPMENT_ONLY
        self.assertEqual(sorted(production - set(runtime_files())), [])

    def test_copied_files_import_without_the_rest_of_the_source_tree(self):
        files = runtime_files()
        modules = [name.removesuffix(".py") for name in files if name.endswith(".py")]
        self.assertIn("solver", modules)
        for name in files:
            if name.endswith(".py"):
                self.assertEqual(sorted(local_imports(HERE / name) - set(files)), [], name)
        with tempfile.TemporaryDirectory() as image:
            for name in files:
                shutil.copyfile(HERE / name, Path(image) / name)
            code = ("import importlib, sys\n"
                    "sys.path.insert(0, sys.argv[1])\n"
                    "for name in sys.argv[2:]:\n"
                    "    module = importlib.import_module(name)\n"
                    "    assert module.__file__.startswith(sys.argv[1]), name\n")
            # -I keeps the source directory and PYTHONPATH out of the import path.
            outcome = subprocess.run([sys.executable, "-B", "-I", "-c", code, image, *modules],
                                     cwd=image, capture_output=True, text=True, timeout=120)
        self.assertEqual(outcome.returncode, 0, outcome.stderr)


if __name__ == "__main__":
    unittest.main()
