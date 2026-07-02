---
name: opencode
description: "Use this for local file/code read, write, edit, delete, repository, and technical document-processing tasks only; Hermes keeps web research and product orchestration."
version: 1.3.0-locallm.3
author: Hermes Agent / Locallm
license: MIT
platforms: [linux, macos, windows]
metadata:
  hermes:
    tags: [Coding-Agent, OpenCode, File-Editing, Refactoring, Code-Review, Documents]
    homepage: https://opencode.ai
prerequisites:
  tools: [opencode_run]
---

# Hermes OpenCode Worker

Use the Hermes-managed OpenCode worker for file-system, code, repository, and structured file tasks. Hermes should orchestrate the user-facing conversation, decide what needs to be done, and delegate bounded local implementation or inspection work to the `opencode_run` tool.

`opencode_run` automatically selects the current user's workspace, configuration, provider, and code model. Do not inspect runtime files, set environment variables, choose a model, change directories, call terminal, or spawn a delegate task for file work.

OpenCode is not the external-information worker. Do not ask `opencode_run` to search the web, fetch websites, browse URLs, monitor RSS, query email/calendar, or discover external facts. Delegate only operations over local workspace state and include any non-local context that the task needs directly in the prompt. If a user request contains both local workspace operations and non-local goals, do not pass the whole request to OpenCode; delegate only the local operation that OpenCode can perform. Complete non-local goals with the appropriate Hermes tools instead of omitting them or asking OpenCode to infer them.

OpenCode workspaces include document skill guides under `.hermes-document-skills/`. For structural DOCX/PDF/XLSX/PPTX edits, creation, formatting, translation, rewrite, page/section insertion, workbook logic, or layout-sensitive work, read the matching local guide first:

- DOCX/Word: `.hermes-document-skills/docx/SKILL.md`
- PDF: `.hermes-document-skills/pdf/SKILL.md`
- XLSX/XLSM/spreadsheets: `.hermes-document-skills/xlsx/SKILL.md`
- PPTX/presentations: `.hermes-document-skills/powerpoint/SKILL.md`
- OCR/extraction: `.hermes-document-skills/ocr-documents/SKILL.md`

OpenCode also has the `hermes-office` CLI in PATH. Treat it as a deterministic helper for inspection, validation, conversion, exact cell/table writes, and simple exact replacements. Do not reduce open-ended edits, insertions, formatting/layout changes, rewrites, or translations to a blind `replace-text` command.

```bash
hermes-office inspect document.docx
hermes-office validate workbook.xlsx
hermes-office set-cells workbook.xlsx --sheet "Sheet1" --cells-json '{"B2":"2026-06-09","C2":"120.61"}' --in-place
hermes-office write-table workbook.xlsx --sheet "Sheet1" --start A1 --rows-json '[["Date","Value"],["2026-06-09","120.61"]]' --in-place
hermes-office replace-text workbook.xlsx "Old text" "New text" --in-place
hermes-office pdf-replace-visible-text report.pdf "Old text" "New text" --in-place
hermes-office convert deck.pptx --to pdf --output deck.pdf
```

## When to Use

- The user asks to read, inspect, compare, transform, edit, create, move, or delete local files.
- The task involves code, scripts, configuration files, project structure, tests, logs, generated artifacts, or repository maintenance.
- The task needs precise file modifications instead of a conversational explanation.
- The user provides a document or office file and asks for technical processing, extraction, conversion, validation, or versioned modification.
- The task benefits from a coding worker that can inspect multiple files, apply edits, run checks, and report concrete changes.
- The task is long-running or implementation-heavy and Hermes should remain the orchestrator.

If the task requires creating, reading, editing, deleting, moving, or validating local files, use `opencode_run`. Do not perform the file operation directly with native file tools, ad-hoc terminal commands, or `delegate_task`.

Do not use OpenCode for simple conversational answers, calendar/email operations, web browsing, web research, RSS monitoring, online comparisons, or lightweight summaries that do not require touching files.

## One-Shot Delegation

Use `opencode_run` for bounded work. Always provide `expected_paths` when the user expects a file to exist, be modified, or be read. When the user expects exact or required text in a text-like output, also provide `expected_text` so the runtime can verify it deterministically:

```json
{
  "task": "Inspect the relevant files and summarize what matters for the requested change.",
  "expected_paths": [],
  "expected_text": {}
}
```

For implementation:

```json
{
  "task": "Implement the requested file changes. Keep edits scoped, then report changed files and checks run.",
  "expected_paths": ["relative/path/to/changed-file.ext"],
  "expected_text": {}
}
```

For writing previous conversation context into a file, include the exact text in `task`; do not ask OpenCode to infer hidden chat history:

```json
{
  "task": "Create context-answer.txt containing exactly: <text from the prior assistant response>.",
  "expected_paths": ["context-answer.txt"],
  "expected_text": {"context-answer.txt": "<text from the prior assistant response>"}
}
```

For in-place office document changes, verify both the file mutation and the internal content:

```json
{
  "task": "Modify report.xlsx in place. Replace all BROUILLON occurrences with VALIDE inside workbook XML/text entries. Validate the XLSX archive after writing.",
  "expected_paths": ["report.xlsx"],
  "require_changed_paths": ["report.xlsx"],
  "expected_archive_text": {"report.xlsx": "VALIDE"},
  "absent_archive_text": {"report.xlsx": "BROUILLON"}
}
```

For filling an existing spreadsheet, prefer exact cell writes instead of tab-separated text inside one cell:

```json
{
  "task": "Fill workbook.xlsx in place. Write B2:D4 with the researched values using hermes-office set-cells or write-table, then validate and inspect the workbook.",
  "expected_paths": ["workbook.xlsx"],
  "require_changed_paths": ["workbook.xlsx"],
  "expected_archive_text": {"workbook.xlsx": "2026-06-09"},
  "absent_archive_text": {}
}
```

For text-readable or uncompressed PDFs, use content checks when possible:

```json
{
  "task": "Modify report.pdf in place. Replace visible BROUILLON text with VALIDE and keep the PDF readable.",
  "expected_paths": ["report.pdf"],
  "require_changed_paths": ["report.pdf"],
  "expected_text": {"report.pdf": "VALIDE"},
  "absent_text": {"report.pdf": "BROUILLON"}
}
```

## Delegation Rules

1. Scope every OpenCode task to a single workspace or project directory.
2. State the requested outcome, relevant files, and validation command clearly.
3. For DOCX, XLSX, PDF, archives, or binary office files, read the matching `.hermes-document-skills/` guide when the task is structural or format-sensitive.
4. For simple deterministic office operations, use `hermes-office`; for richer edits, use the appropriate file-format library/workflow from the guide and validate the resulting file.
5. Never ask OpenCode to use `/tmp` or external paths. Temporary files must live in the workspace, preferably `.tmp/` or beside the target file.
6. For several unrelated files, split into focused `opencode_run` calls rather than one broad task.
7. Ask OpenCode to report changed files, tests/checks run, and remaining risks.
8. After OpenCode finishes, Hermes must inspect the `opencode_run` result before answering the user.
9. For in-place edits, always set `require_changed_paths` for the target files.
10. Do not ask OpenCode to manage email, calendar, RSS watchers, OAuth, or user account settings unless the task is explicitly about code/config files for those systems.
11. Never read OpenCode runtime/config files just to learn the workspace, model, or provider. The runtime already enforces those.
12. If OpenCode fails because provider/auth is not configured, report that runtime configuration problem directly.
13. Use `expected_text`, `absent_text`, `expected_archive_text`, and `absent_archive_text` for exact content verification whenever possible.
14. Never report success if `opencode_run` returns `ok=false`, `verified=false`, missing expected paths, unchanged required paths, failed content checks, or output indicating failure.
15. Never delegate external discovery to OpenCode. OpenCode tasks must be bounded to local workspace state plus explicit context supplied by Hermes.
16. Never pass a compound user request wholesale to OpenCode when part of it belongs to another Hermes tool or module. Extract the local workspace operation and delegate only that bounded operation.
17. Do not replace non-local requirements with placeholders. Use the appropriate Hermes capability for each non-local requirement before delegating any resulting local write/update operation.

## Smoke Tests

Provider-backed execution:

```json
{
  "task": "Respond with exactly: OPENCODE_SMOKE_OK.",
  "expected_paths": [],
  "expected_text": {}
}
```

Success criteria:

- Provider-backed execution exits successfully and includes `OPENCODE_SMOKE_OK`.
