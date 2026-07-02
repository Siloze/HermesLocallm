# Gateway Python Vendor Patches

This directory contains Locallm patches for the vendored Hermes gateway Python
runtime:

```text
deps/vendor/gateway-python/site-packages/
```

Use this after replacing or hydrating the Hermes gateway runtime from a fresh
Hermes release:

```bash
python gateway-manager/deps/apply-gateway-python-patches.py
```

The Docker build also runs the patcher against `/usr/local/lib/python3.11/site-packages`
so rebuilt images keep the same Locallm behavior even after a vendor refresh.

## Layout

- `patches/*.patch`: unified diffs for files that already exist upstream.
- `overlay/site-packages/**`: new files copied over the vendored tree.

## Current Patch Set

- `0001-web-tools-searxng-local-backend.patch`
  - teaches Hermes' web tools that `searxng-local` is a valid backend.
  - keeps upstream `searxng` as the search-only provider.
- `0004-api-server-sse-toolsets-override.patch`
  - keeps streaming Responses API calls compatible with per-request toolset
    overrides used by module attachments.
- `0006-invalid-skill-tool-recovery.patch`
  - detects when a model calls an installed skill name as if it were a direct
    tool.
  - returns Hermes-native recovery guidance (`skill_view`, then the appropriate
    runtime tool such as terminal) instead of a misleading generic missing-tool
    error.
- `0007-skills-list-friendly-category.patch`
  - treats `category="all"`, `any`, and `*` as an unfiltered skills list.
  - lets a category filter matching a skill name return that skill, which makes
    model-generated searches such as `skills_list(category="google-workspace")`
    useful instead of empty.
- `0008-skill-view-frontmatter-aliases.patch`
  - lets `skill_view` resolve aliases declared in a skill frontmatter without
    listing those aliases as separate skills.
  - keeps renamed skills usable from old conversation context.
- `overlay/site-packages/plugins/web/zz_searxng_local/`
  - adds a bundled `searxng-local` provider.
  - keeps `web_search` search-only and fast.
  - implements explicit `web_extract` with local HTTP fetch and text extraction.
- `overlay/site-packages/plugins/browser/sidecar_screenshots/`
  - adds a Hermes `post_tool_call` observer for browser actions.
  - captures screenshots inside the same gateway process as the active browser session.
  - writes JSONL observability records for the backend/UI without exposing another tool to the model.
  - enriches browser tool results with `document.body.innerText` so visible page text missing from accessibility snapshots remains available to the agent.
