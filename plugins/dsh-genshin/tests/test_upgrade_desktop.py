"""Offline installer must not replace files while the desktop still runs."""
import importlib.util
from pathlib import Path

import pytest


path = Path(__file__).resolve().parents[1] / "scripts" / "upgrade-desktop.py"
spec = importlib.util.spec_from_file_location("upgrade_desktop", path)
upgrade = importlib.util.module_from_spec(spec)
spec.loader.exec_module(upgrade)


def test_background_desktop_blocks_install_even_without_a_visible_window():
    with pytest.raises(RuntimeError, match="136"):
        upgrade.check_stopped([["deepseek HARNESS.exe", "136"]], "DeepSeek Harness.exe")


def test_an_unusable_process_listing_cannot_authorize_an_install():
    with pytest.raises(RuntimeError, match="无法核实"):
        upgrade.check_stopped([["unexpected output"]], "DeepSeek Harness.exe")


def test_unrelated_process_does_not_block_install():
    upgrade.check_stopped([["Example.exe", "136"]], "DeepSeek Harness.exe")
