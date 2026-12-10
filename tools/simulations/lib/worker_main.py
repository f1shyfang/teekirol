"""Entry point inside the sandbox for one worker.

The container mounts the approved harness at `/share/lib`, the pinned environment at
`/venv` and the staged candidate at `/candidate`. Nothing else is on the import path, so a
module that is not part of the approved release or the staged commit cannot be loaded.
"""

import sys

sys.path.insert(0, "/share/lib")
sys.path.insert(0, "/venv/lib/python3.12/site-packages")

from simlib import worker  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(worker.main(sys.argv[1:]))
