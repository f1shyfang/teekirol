"""Phase-1 distribution checks: import, metadata and packaged resource identity.

These tests run against an *installed* build in a fresh virtual environment, never
against the checkout: ``import teekirol_conversations`` must resolve inside
``sys.prefix`` and the packaged artifact must match the pinned contract bytes. The
literal contract digest below is the reviewed authoritative SHA-256 of the Git blob
``43c5aa1c45f108a6864777f9358818098933b15c`` at
``packages/conversations/openapi/v1.yaml``; the contract batch replaces it with a byte
comparison against that frozen input.
"""

from __future__ import annotations

import hashlib
import importlib.metadata as metadata
import pathlib
import sys
from importlib import resources

import pytest
import yaml
from packaging.requirements import Requirement

import teekirol_conversations
from teekirol_conversations import _contract

DISTRIBUTION = "teekirol-conversations"
EXPECTED_VERSION = "0.1.0"
EXPECTED_REQUIRES_PYTHON = ">=3.12"
EXPECTED_CONSOLE_SCRIPT = "teekirol-conversations-quickstart"
EXPECTED_ENTRY = "teekirol_conversations.cli:main"
EXPECTED_CONTRACT_SHA256 = "cb62e77d0b74fc9b9684b59386ef633bc9ba2e03308d537e002376ae9703040b"

TOOLING_ONLY_NAMES = ("pytest", "mypy", "hatchling", "build", "pyyaml")


@pytest.fixture(scope="module")
def dist() -> metadata.Distribution:
    return metadata.distribution(DISTRIBUTION)


def test_version_matches_installed_metadata(dist: metadata.Distribution) -> None:
    assert teekirol_conversations.__version__ == EXPECTED_VERSION
    assert dist.version == EXPECTED_VERSION
    assert dist.metadata["Name"] == DISTRIBUTION


def test_import_resolves_inside_the_environment() -> None:
    installed = pathlib.Path(teekirol_conversations.__file__).resolve()
    assert installed.is_relative_to(pathlib.Path(sys.prefix).resolve()), installed
    assert "site-packages" in installed.parts


def test_requires_python_floor(dist: metadata.Distribution) -> None:
    assert dist.metadata["Requires-Python"] == EXPECTED_REQUIRES_PYTHON


def test_exactly_one_direct_runtime_requirement(dist: metadata.Distribution) -> None:
    requirements = dist.requires or []
    assert len(requirements) == 1
    parsed = Requirement(requirements[0])
    assert parsed.name == "httpx"
    assert parsed.extras == set()
    assert parsed.marker is None
    assert parsed.url is None
    assert {str(specifier) for specifier in parsed.specifier} == {">=0.28.1", "<0.29"}
    lowered = requirements[0].lower()
    assert not [name for name in TOOLING_ONLY_NAMES if name in lowered]


def test_console_script_declared(dist: metadata.Distribution) -> None:
    scripts = {
        entry.name: entry.value
        for entry in dist.entry_points
        if entry.group == "console_scripts"
    }
    assert scripts == {EXPECTED_CONSOLE_SCRIPT: EXPECTED_ENTRY}


def test_no_unsupported_license_grant(dist: metadata.Distribution) -> None:
    fields = {"License", "License-Expression", "License-File"}
    assert not fields & set(dist.metadata.keys())
    assert not [c for c in dist.metadata.get_all("Classifier") or [] if c.startswith("License")]


def test_marker_readme_and_example_ship_as_package_data() -> None:
    package = resources.files("teekirol_conversations")
    for name in ("py.typed", "README.md", "examples/support_conversation.py"):
        assert package.joinpath(name).is_file(), name


def test_packaged_contract_resource_identity() -> None:
    raw = _contract.contract_bytes()
    assert hashlib.sha256(raw).hexdigest() == EXPECTED_CONTRACT_SHA256
    assert _contract.contract_sha256() == EXPECTED_CONTRACT_SHA256
    assert b"\r" not in raw
    document = yaml.safe_load(raw.decode("utf-8"))
    assert document["openapi"] == "3.1.0"
    assert document["info"]["version"] == "0.1.0"


def test_example_is_syntactically_valid_and_async() -> None:
    source = (
        resources.files("teekirol_conversations")
        .joinpath("examples/support_conversation.py")
        .read_text(encoding="utf-8")
    )
    assert compile(source, "support_conversation.py", "exec") is not None
    assert "async def main(" in source
