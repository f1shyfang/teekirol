# Dependency licenses and notices (internal preview)

Generated from the metadata of the actual locked wheel artifacts in the reviewed
per-lane inventories (`locks/wheels-<lane>-<closure>.sha256`). This distribution
redistributes none of them: they are installed separately into their own
environments, and each wheel carries its own license files as listed below.

This package declares no license field and no license classifier itself: the
repository is private and no owner-approved SPDX grant exists for the distribution
yet. Public licensing and any registry release are separate owner decisions.

| Distribution | Version | Declared license | License files inside the wheel | Used by |
| --- | --- | --- | --- | --- |
| `annotated-types` | 0.8.0 | MIT | licenses/LICENSE | assistant-fixture |
| `anyio` | 4.16.0 | MIT | licenses/LICENSE | assistant-fixture, dev, runtime |
| `build` | 1.2.2.post1 | MIT License | none bundled | dev |
| `certifi` | 2026.11.20 | MPL-2.0 | licenses/LICENSE | dev, runtime |
| `click` | 8.5.1 | BSD-3-Clause | licenses/LICENSE.txt | assistant-fixture |
| `fastapi` | 0.115.12 | MIT License | licenses/LICENSE | assistant-fixture |
| `h11` | 0.16.0 | MIT | licenses/LICENSE.txt | assistant-fixture, dev, runtime |
| `hatchling` | 1.27.0 | MIT | licenses/LICENSE.txt | dev |
| `httpcore` | 1.0.9 | BSD-3-Clause | licenses/LICENSE.md | dev, runtime |
| `httptools` | 0.9.0 | MIT | licenses/LICENSE, licenses/vendor/http-parser/LICENSE-MIT, licenses/vendor/llhttp/LICENSE | assistant-fixture |
| `httpx` | 0.28.1 | BSD-3-Clause | licenses/LICENSE.md | dev, runtime |
| `idna` | 3.22 | BSD-3-Clause | licenses/LICENSE.md | assistant-fixture, dev, runtime |
| `iniconfig` | 2.3.1 | MIT | licenses/LICENSE | dev |
| `mypy` | 1.18.2 | MIT | licenses/LICENSE | dev |
| `mypy_extensions` | 1.2.0 | MIT | licenses/LICENSE | dev |
| `packaging` | 26.4 | Apache-2.0 OR BSD-2-Clause | licenses/LICENSE, licenses/LICENSE.APACHE, licenses/LICENSE.BSD | dev |
| `pathspec` | 1.1.1 | Mozilla Public License 2.0 (MPL 2.0) | licenses/LICENSE | dev |
| `pluggy` | 1.7.0 | MIT | licenses/LICENSE | dev |
| `pydantic` | 2.14.4 | MIT | licenses/LICENSE | assistant-fixture |
| `pydantic_core` | 2.50.5 | MIT | licenses/LICENSE | assistant-fixture |
| `pyproject_hooks` | 1.3.3 | MIT | licenses/LICENSE | dev |
| `pytest` | 8.3.5 | MIT | none bundled | dev |
| `python-dotenv` | 1.2.4 | BSD-3-Clause | licenses/LICENSE | assistant-fixture |
| `PyYAML` | 6.0.4 | MIT | licenses/LICENSE | assistant-fixture |
| `PyYAML` | 6.0.3 | MIT | licenses/LICENSE | dev |
| `starlette` | 0.46.2 | BSD-3-Clause | licenses/LICENSE.md | assistant-fixture |
| `trove-classifiers` | 2026.9.21.13 | Apache Software License | licenses/LICENSE | dev |
| `typing-inspection` | 0.4.5 | MIT | licenses/LICENSE | assistant-fixture |
| `typing_extensions` | 4.16.0 | PSF-2.0 | licenses/LICENSE | assistant-fixture, dev, runtime |
| `uvicorn` | 0.34.2 | BSD-3-Clause | licenses/LICENSE.md | assistant-fixture |
| `uvloop` | 0.24.0 | MIT License | licenses/LICENSE-APACHE, licenses/LICENSE-MIT | assistant-fixture |
| `watchfiles` | 1.3.0 | MIT | licenses/LICENSE | assistant-fixture |
| `websockets` | 17.4 | BSD-3-Clause | licenses/LICENSE | assistant-fixture |

## Disposition

- Recognised licenses in the exercised closures: MIT, BSD-3-Clause, BSD-2-Clause,
  Apache-2.0, MPL-2.0, PSF-2.0 and the `Apache-2.0 OR BSD-2-Clause` dual grant of
  `packaging`, plus the Apache-2.0/MIT pair of `uvloop`.
- `MPL-2.0` applies to `certifi` and `pathspec`; both are installed as unmodified
  wheels with their own `LICENSE` files, so no notice obligation arises for this
  package beyond recording their presence.
- No wheel in any exercised closure contains a NOTICE file that would require
  redistribution in this preview; `httptools` bundles vendored `http-parser` and
  `llhttp` license texts inside its own wheel and those stay with that wheel.
- The independent reviewer corroborates this inventory from the artifacts before
  approval; the internal preview ships no third-party license text.
