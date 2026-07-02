"""Depth configuration presets for the research workflow."""

from __future__ import annotations

from .models import DepthConfig

# All available query angles
ALL_ANGLES = [
    "factual",          # core facts and definitions
    "historical",       # context and background
    "data_statistics",  # numbers, studies, data
    "critical",         # critique, counter-arguments, limitations
    "recent",           # recent developments (< 6 months)
    "official",         # government, institutional, primary sources
    "alternative",      # minority views, alternative perspectives
]

DEPTH_CONFIGS: dict[str, DepthConfig] = {
    "quick": DepthConfig(
        name="quick",
        query_count=3,
        max_urls=10,
        query_angles=["factual", "recent", "critical"],
        extract_count=6,
        max_per_domain=2,
        batch_size=3,
        do_rolling_synthesis=False,
        synthesis_every_n_batches=99,
        do_saturation_check=False,
        saturation_threshold=0.0,
        saturation_min_batches=99,
        do_primary_verification=False,
        do_contradiction_resolution=False,
        discovery_timeout_s=60.0,
        extraction_timeout_s=45.0,
        synthesis_timeout_s=60.0,
        final_timeout_s=90.0,
    ),
    "standard": DepthConfig(
        name="standard",
        query_count=6,
        max_urls=28,
        query_angles=["factual", "historical", "data_statistics", "critical", "recent", "official"],
        extract_count=16,
        max_per_domain=3,
        batch_size=4,
        do_rolling_synthesis=True,
        synthesis_every_n_batches=2,
        do_saturation_check=True,
        saturation_threshold=0.15,
        saturation_min_batches=2,
        do_primary_verification=False,
        do_contradiction_resolution=False,
        discovery_timeout_s=90.0,
        extraction_timeout_s=60.0,
        synthesis_timeout_s=60.0,
        final_timeout_s=120.0,
    ),
    "thorough": DepthConfig(
        name="thorough",
        query_count=12,
        max_urls=65,
        query_angles=ALL_ANGLES,
        extract_count=32,
        max_per_domain=4,
        batch_size=4,
        do_rolling_synthesis=True,
        synthesis_every_n_batches=2,
        do_saturation_check=True,
        saturation_threshold=0.12,
        saturation_min_batches=3,
        do_primary_verification=True,
        do_contradiction_resolution=False,
        discovery_timeout_s=120.0,
        extraction_timeout_s=75.0,
        synthesis_timeout_s=75.0,
        final_timeout_s=180.0,
    ),
    "expert": DepthConfig(
        name="expert",
        query_count=18,
        max_urls=90,
        query_angles=ALL_ANGLES,
        extract_count=48,
        max_per_domain=5,
        batch_size=4,
        do_rolling_synthesis=True,
        synthesis_every_n_batches=2,
        do_saturation_check=True,
        saturation_threshold=0.1,
        saturation_min_batches=3,
        do_primary_verification=True,
        do_contradiction_resolution=True,
        discovery_timeout_s=150.0,
        extraction_timeout_s=90.0,
        synthesis_timeout_s=90.0,
        final_timeout_s=210.0,
    ),
}

# Frontend sends 'quick' | 'standard' | 'thorough' | 'expert'
def get_depth_config(search_depth: str) -> DepthConfig:
    return DEPTH_CONFIGS.get(search_depth, DEPTH_CONFIGS["standard"])
