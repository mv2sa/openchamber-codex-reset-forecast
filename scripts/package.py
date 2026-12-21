#!/usr/bin/env python3
import hashlib
import json
import shutil
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
INSTALL = DIST / "install"
manifest = json.loads((ROOT / "package.json").read_text())
files = ["package.json", "icon.svg", "service/main.js", "page/index.html", "page/main.js", "LICENSE", "THIRD_PARTY_NOTICES.md"]
payload = {name: (ROOT / name).read_bytes() for name in files}

if INSTALL.exists():
    shutil.rmtree(INSTALL)
INSTALL.mkdir(parents=True)
for name, content in payload.items():
    destination = INSTALL / name
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_bytes(content)

archive = DIST / f"openchamber-codex-reset-forecast-{manifest['version']}.zip"
with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as output:
    for name, content in payload.items():
        info = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
        info.create_system = 3
        info.external_attr = 0o100644 << 16
        info.compress_type = zipfile.ZIP_DEFLATED
        output.writestr(info, content, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)

with zipfile.ZipFile(archive) as output:
    if output.namelist() != files or any(output.read(name) != content for name, content in payload.items()):
        raise RuntimeError("Archive contents do not match the install payload")
if sorted(path.relative_to(INSTALL).as_posix() for path in INSTALL.rglob("*") if path.is_file()) != sorted(files):
    raise RuntimeError("Install payload has unexpected files")
if any((INSTALL / name).read_bytes() != content for name, content in payload.items()):
    raise RuntimeError("Install payload contents do not match the source")
print(f"Packaged {archive.relative_to(ROOT)}")
print(f"sha256 {hashlib.sha256(archive.read_bytes()).hexdigest()}")
