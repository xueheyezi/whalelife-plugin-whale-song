# Copyright (c) 2026 Whale Song contributors.
# SPDX-License-Identifier: AGPL-3.0-only
#
# Run an existing RVC CLI with Unicode-safe FAISS index loading. The regular
# faiss.read_index(const char*) entry point uses the host ANSI code page on
# Windows and can fail for paths containing non-ASCII characters.

from __future__ import annotations

import os
import runpy
import sys
from pathlib import Path


def install_unicode_index_reader() -> None:
    try:
        import faiss
        import numpy as np
    except Exception:
        return

    original = faiss.read_index

    def read_index(path, *args, **kwargs):
        if not isinstance(path, (str, bytes, os.PathLike)):
            return original(path, *args, **kwargs)
        value = os.fspath(path)
        if isinstance(value, str):
            try:
                value.encode("ascii")
            except UnicodeEncodeError:
                if hasattr(faiss, "deserialize_index"):
                    payload = np.frombuffer(Path(value).read_bytes(), dtype=np.uint8)
                    return faiss.deserialize_index(payload)
        return original(path, *args, **kwargs)

    faiss.read_index = read_index


def main() -> None:
    if len(sys.argv) < 2:
        raise SystemExit("rvc inference shim requires the RVC CLI path")
    cli_path = Path(sys.argv[1]).expanduser().resolve()
    if not cli_path.is_file():
        raise SystemExit(f"RVC CLI not found: {cli_path}")

    project_root = cli_path.parent.parent
    sys.path.insert(0, str(project_root))
    install_unicode_index_reader()
    sys.argv = [str(cli_path), *sys.argv[2:]]
    runpy.run_path(str(cli_path), run_name="__main__")


if __name__ == "__main__":
    main()
