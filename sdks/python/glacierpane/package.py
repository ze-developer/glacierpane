"""Bundle command of the Python SDK (D-018, D-036, D-040)::

    python -m glacierpane bundle                  shows which packages work for the app
    python -m glacierpane bundle --format rpm     builds the package into dist/

Called in the app's folder. Here is only what Python needs: reading the details, collecting the modules in use,
adding a standalone Python interpreter.
The shared packager (``packager/``) does the checking and packing.

The host and the programs of the libraries are in the folder $GLACIERPANE_PARTS, the packager at
$GLACIERPANE_PACKAGER. The packager sets both when it is started in the repository (``just package``); later they
come with the SDK (D-018).
"""

from __future__ import annotations

import argparse
import ast
import hashlib
import importlib.metadata
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
from pathlib import Path, PurePosixPath
from typing import Any, Iterator, Optional

# Standalone Python to pack along (github.com/astral-sh/python-build-standalone).
# When updating, change version, release and both checksums together, and fetch the licenses of the libraries in it
# again (packager/licenses/python/).
PYTHON = "3.15.3"
RELEASE = "20261211"
CHECKSUMS = {
    "x86_64-pc-windows-msvc": "d6205403f8dff62c5351d99dc6dbd799e5a12032d8e7c93ab25f9e1b267f93c4",
    "x86_64-unknown-linux-gnu": "9df18f1211e53504f276e17c4f5a4d833ab1a7d18dc33ca61d26cdfeb8d1ded1",
}
SHORT = ".".join(PYTHON.split(".")[:2])

# Parts of the standard library that a shipped app does not need.
WITHOUT = {"test", "idlelib", "tkinter", "turtledemo", "turtle.py", "ensurepip", "site-packages", "__pycache__", "pydoc_data"}


class Abort(Exception):
    """Error with a message for the developer."""


def main(argv: Optional[list[str]] = None) -> int:
    # Messages right away and in the right order with those of the packager.
    sys.stdout.reconfigure(line_buffering=True)  # type: ignore[union-attr]
    p = argparse.ArgumentParser(prog="python -m glacierpane", description="Build packages for a Glacierpane app")
    under = p.add_subparsers(dest="command", required=True)
    b = under.add_parser("bundle", help="build a package; without --format: show what works")
    b.add_argument("--format", help="e.g. rpm, msi, msi-mingw; several separated by commas")
    b.add_argument("--output", default="dist", help="folder for the packages (default: dist)")
    a = p.parse_args(argv)
    try:
        _bundle(Path.cwd(), a.format, a.output)
    except Abort as e:
        if str(e):
            print(f"Error: {e}", file=sys.stderr)
        return 1
    return 0


def _bundle(project: Path, format_: Optional[str], output: str) -> None:
    details = _read_project(project)
    packager = os.environ.get("GLACIERPANE_PACKAGER")
    parts = os.environ.get("GLACIERPANE_PARTS")
    if not packager or (format_ and not parts):
        raise Abort("The packager is not set up. In the Glacierpane repository: just package <project> [format]")
    if not format_:
        print(f"Packages for {details['start']} (Python):")
        _start([packager, "check", "--language", "python"])
        return
    formats = list(dict.fromkeys(f.strip() for f in format_.split(",") if f.strip()))
    if not formats:
        raise Abort("--format is empty (example: --format rpm)")
    _start([packager, "check", "--language", "python", "--format", ",".join(formats)])

    with tempfile.TemporaryDirectory(prefix="glacierpane-bundle-") as tmp_:
        tmp = Path(tmp_)
        app = _describe(project, details["start"], tmp)
        module = Module(project / details["start"])
        for f in formats:
            print(f"· {app['name']} {details['version']} ({app['id']}): building {f}")
            bundle = tmp / f
            windows = f.startswith("msi")
            module.copy(bundle / "app")
            (bundle / "app" / "start.py").write_text(_start_script(details["start"]), encoding="utf-8")
            python = _pack_python(bundle / "app" / "python", windows)
            _compile(bundle / "app", tmp)
            job = {
                "language": "python",
                "format": f,
                "details": {"id": app["id"], "name": app["name"], "icon": app["icon"], "version": details["version"],
                            "description": details["description"], "license": details["license"],
                            "filetypes": app.get("fileTypes", [])},
                "bundle": str(bundle),
                # -I: nothing from the user's computer (PYTHONPATH, own packages); -B: write no files into the program
                # folder; utf8: the same everywhere, also on Windows.
                "start": [f"app/python/{python}", "-I", "-B", "-Xutf8", "app/start.py"],
                "programs": sorted(module.programs),
                "components": [{"name": "Python", "version": PYTHON, "license": "PSF-2.0", "source": "https://www.python.org",
                                "folder": str(bundle / "app" / "python")}, *module.components()],
                "project": str(project),
                "require_licenses": details["require_licenses"],
                "parts": parts,
                "output": str((project / output).resolve()),
            }
            _start([packager, "build"], json.dumps(job))


def _read_project(project: Path) -> dict[str, Any]:
    """The app's pyproject.toml: version, description and ``[tool.glacierpane] start``."""
    try:
        import tomllib
    except ImportError:
        raise Abort("Packaging needs Python 3.11 or newer.") from None
    file = project / "pyproject.toml"
    if not file.is_file():
        raise Abort(f"There is no pyproject.toml here ({project}). Run the command in the app's folder.")
    p = tomllib.loads(file.read_text(encoding="utf-8"))
    general = p.get("project", {})
    own = p.get("tool", {}).get("glacierpane", {})
    start = own.get("start")
    if not start:
        raise Abort(f'The start file is missing in {file}, e.g.:\n  [tool.glacierpane]\n  start = "app.py"')
    if not (project / start).is_file():
        raise Abort(f"The start file {start} does not exist (it is named in {file}).")
    if not general.get("version"):
        raise Abort(f'The version is missing under [project] in {file}, e.g. version = "1.0.0".')
    require = own.get("require-licenses", False)
    if not isinstance(require, bool):
        raise Abort(f"require-licenses in {file} must be true or false.")
    license = general.get("license")
    return {"start": start, "version": general["version"], "description": general.get("description"),
            "license": license if isinstance(license, str) else None, "require_licenses": require}


def _describe(project: Path, start: str, tmp: Path) -> dict[str, Any]:
    """Describe mode: ``App(…)`` writes its details into the file and ends the program before a host starts."""
    target = tmp / "details.json"
    r = subprocess.run([sys.executable, "-B", start], cwd=project, env={**os.environ, "GLACIERPANE_DESCRIBE": str(target)},
                       capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
    if not target.is_file():
        raise Abort(f"{start} did not describe an app: it must call App(id=…, name=…) when it starts.\n{r.stderr}".strip())
    app: dict[str, Any] = json.loads(target.read_text(encoding="utf-8"))
    if app["icon"] and not Path(app["icon"]).is_file():
        raise Abort(f"Icon not found: {app['icon']}")
    return app


class Module:
    """What the app imports, without the standard library: own modules next to the start file, the SDK, libraries.
    Read from the source code, nothing is executed."""

    def __init__(self, start: Path) -> None:
        self.folder = start.parent
        self.start = start.name
        self.own: dict[str, Path] = {}
        self.packages: dict[str, Path] = {}
        # : Programs that Glacierpane libraries need (``__glacierpane_programs__``).
        self.programs: set[str] = set()
        opened = [start]
        while opened:
            file = opened.pop()
            tree = ast.parse(file.read_bytes(), str(file))
            self._read_programs(tree)
            for name, needed in _imports(tree):
                if name in self.own or name in self.packages:
                    continue
                place = self._find(name)
                if place is None:
                    if needed and name not in sys.stdlib_module_names:
                        raise Abort(f"{file.name} imports “{name}”, which is not installed here.")
                    if name in sys.stdlib_module_names and (name in WITHOUT or f"{name}.py" in WITHOUT) and needed:
                        raise Abort(f"{file.name} imports “{name}”; the packager does not pack that.")
                    continue
                files = [p for p in place.rglob("*") if "__pycache__" not in p.parts] if place.is_dir() else [place]
                if any(p.suffix in (".so", ".pyd") for p in files):
                    raise Abort(f"“{name}” contains compiled code; the packager cannot pack such packages yet.")
                (self.own if place.parent == self.folder else self.packages)[name] = place
                opened.extend(p for p in files if p.suffix == ".py")

    def _find(self, name: str) -> Optional[Path]:
        """Like Python: first next to the start file, then the standard library, then installed packages."""
        def in_folder(o: Path) -> Optional[Path]:
            if (o / name / "__init__.py").is_file():
                return o / name
            return next((p for p in (o / f"{name}.py", *sorted(o.glob(f"{name}.*.so")), *sorted(o.glob(f"{name}.*pyd"))) if p.is_file()), None)

        own = in_folder(self.folder)
        if own or name in sys.stdlib_module_names:
            return own
        return next((f for s in sys.path if s and (f := in_folder(Path(s).resolve()))), None)

    def _read_programs(self, tree: ast.Module) -> None:
        for k in tree.body:
            if isinstance(k, ast.Assign) and any(isinstance(z, ast.Name) and z.id == "__glacierpane_programs__" for z in k.targets):
                self.programs.update(ast.literal_eval(k.value))

    def components(self) -> list[dict[str, Any]]:
        """The packages in use, for licenses.txt (D-081)."""
        dists = importlib.metadata.packages_distributions()
        out: dict[str, dict[str, Any]] = {}
        for name, place in self.packages.items():
            for d in dists.get(name, []):
                dist = importlib.metadata.distribution(d)
                info = next((Path(str(dist.locate_file(f))).parent for f in dist.files or [] if f.name == "METADATA"), None)
                if info is None:
                    continue
                license = dist.metadata.get("License-Expression") or dist.metadata.get("License")
                author = dist.metadata.get("Author") or dist.metadata.get("Author-email")
                out[d] = {"name": d, "version": dist.version, "license": license.splitlines()[0] if license else None,
                          "source": f"https://pypi.org/project/{d}/", "authors": [author] if author else [], "folder": str(info)}
                break
            else:  # not installed by a package tool, e.g. in the repository
                out[name] = {"name": name, "folder": str(place if place.is_dir() else place.parent)}
        return list(out.values())

    def copy(self, app: Path) -> None:
        for target, sources in ((app / "code", [self.folder / self.start, *self.own.values()]), (app / "packages", self.packages.values())):
            target.mkdir(parents=True)
            for q in sources:
                if q.is_dir():
                    shutil.copytree(q, target / q.name, ignore=shutil.ignore_patterns("__pycache__"))
                else:
                    shutil.copyfile(q, target / q.name)


def _imports(tree: ast.AST, needed: bool = True) -> Iterator[tuple[str, bool]]:
    """(topmost module name, required?) per import. Not required: in ``try … except ImportError`` or ``if
    TYPE_CHECKING``."""
    for k in ast.iter_child_nodes(tree):
        if isinstance(k, ast.Import):
            for a in k.names:
                yield a.name.split(".")[0], needed
        elif isinstance(k, ast.ImportFrom):
            if k.level == 0 and k.module:
                yield k.module.split(".")[0], needed
        elif isinstance(k, ast.Try):
            starts = any("ImportError" in (t := ast.dump(h.type) if h.type else "ImportError") or "ModuleNotFoundError" in t
                         or "'Exception'" in t for h in k.handlers)
            for s in k.body:
                yield from _imports(ast.Module([s], []), needed and not starts)
            for s in (*k.handlers, *k.orelse, *k.finalbody):
                yield from _imports(ast.Module([s], []) if isinstance(s, ast.stmt) else s, needed)
        elif isinstance(k, ast.If) and "TYPE_CHECKING" in ast.dump(k.test):
            yield from _imports(k, False)
        else:
            yield from _imports(k, needed)


def _start_script(start: str) -> str:
    return f'''# Created by the packager: starts the app from the bundle.
import os
import runpy
import sys

here = os.path.dirname(os.path.abspath(__file__))
os.environ["GLACIERPANE_BUNDLE"] = os.path.dirname(here)
start = os.path.join(here, "code", {Path(start).name!r})
sys.path[:0] = [os.path.join(here, "code"), os.path.join(here, "packages")]
sys.argv[0] = start
runpy.run_path(start, run_name="__main__")
'''


def _pack_python(target: Path, windows: bool) -> str:
    """Interpreter and standard library to ``target``; result: program relative to it."""
    archive = _load_python("x86_64-pc-windows-msvc" if windows else "x86_64-unknown-linux-gnu")
    with tarfile.open(archive) as tar:
        for m in tar:
            rel = PurePosixPath(m.name).relative_to("python")
            # The bundle does not need links (bin/python3 → python3.15).
            if not m.isfile() or ".." in rel.parts or not (_windows_part(rel) if windows else _linux_part(rel)):
                continue
            file = target.joinpath(*rel.parts)
            file.parent.mkdir(parents=True, exist_ok=True)
            source = tar.extractfile(m)
            assert source is not None
            with source, open(file, "wb") as f:
                shutil.copyfileobj(source, f)
            file.chmod(0o755 if m.mode & 0o100 else 0o644)
    program = "python.exe" if windows else f"bin/python{SHORT}"
    if not (target / program).is_file():
        raise Abort(f"{program} is missing in {archive}")
    return program


def _windows_part(p: PurePosixPath) -> bool:
    if len(p.parts) == 1:
        return p.name == "python.exe" or (p.suffix == ".dll" and not p.name.startswith(("tcl", "tk"))) or p.name.startswith("LICENSE")
    if p.parts[0] == "DLLs":
        return not p.name.startswith(("tcl", "tk", "_tkinter", "_test", "_ctypes_test"))
    return p.parts[0] == "Lib" and p.parts[1] not in WITHOUT and "__pycache__" not in p.parts


def _linux_part(p: PurePosixPath) -> bool:
    if p.parts[0] == "bin":
        return p.name == f"python{SHORT}"
    if p.parts[:2] != ("lib", f"python{SHORT}") or len(p.parts) < 3:
        return False
    return (p.parts[2] not in WITHOUT and not p.parts[2].startswith("config-") and "__pycache__" not in p.parts
            and not p.name.startswith(("_tkinter", "_test", "_ctypes_test")))


def _load_python(triple: str) -> Path:
    """Download the archive (once), check the checksum."""
    name = f"cpython-{PYTHON}+{RELEASE}-{triple}-install_only_stripped.tar.gz"
    folder = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache") / "glacierpane"
    file = folder / name
    if not file.is_file() or _sum(file) != CHECKSUMS[triple]:
        url = f"https://github.com/astral-sh/python-build-standalone/releases/download/{RELEASE}/{name.replace('+', '%2B')}"
        print(f"· downloading Python {PYTHON} for {'Windows' if 'windows' in triple else 'Linux'} (once)")
        folder.mkdir(parents=True, exist_ok=True)
        part = file.with_name(f"{name}.{os.getpid()}.part")
        try:
            with urllib.request.urlopen(url, timeout=60) as r, open(part, "wb") as f:
                shutil.copyfileobj(r, f)
            if _sum(part) != CHECKSUMS[triple]:
                raise Abort(f"The checksum of {name} is wrong. Please try again.")
            part.replace(file)
        except OSError as e:
            raise Abort(f"{url}: {e}") from e
        finally:
            part.unlink(missing_ok=True)
    return file


def _sum(file: Path) -> str:
    with open(file, "rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def _compile(app: Path, tmp: Path) -> None:
    """Ship bytecode: the app may not write into its folder and would otherwise have to compile everything again at
    every start. Bytecode depends only on the Python version, not on the system; if our own does not match, the
    Python for this computer does it."""
    if f"{sys.version_info.major}.{sys.version_info.minor}" == SHORT and sys.version_info.releaselevel == "final":
        python = sys.executable
    else:
        folder = tmp / "python-here"
        python = str(folder / (_pack_python(folder, os.name == "nt") if not folder.exists()
                               else ("python.exe" if os.name == "nt" else f"bin/python{SHORT}")))
    # unchecked-hash: valid regardless of file times, which change during installation.
    r = subprocess.run([python, "-I", "-m", "compileall", "-q", "-j", "0", "--invalidation-mode", "unchecked-hash",
                        "-s", str(app), str(app)], capture_output=True, text=True)
    if r.returncode != 0:
        raise Abort(f"Compiling the Python code failed:\n{r.stdout}{r.stderr}")


def _start(command: list[str], entry: str = "") -> None:
    """Call the packager; its messages go directly to the developer."""
    try:
        r = subprocess.run(command, input=entry.encode())
    except OSError as e:
        raise Abort(f"{command[0]}: {e}") from e
    if r.returncode != 0:
        raise Abort("")
