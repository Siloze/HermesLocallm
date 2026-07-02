from srcs.core.modules.models import (
    ModuleCleanupSpec,
    ModuleDefinition,
    ModuleFrontendSpec,
    ModuleQuickActionSpec,
    ModuleSidebarSpec,
    ModuleStorageSpec,
)

MODULE_DEFINITION = ModuleDefinition(
    module_id="documents",
    title="Documents",
    instructions=(
        "Use OpenCode for document file inspection, extraction, conversion, validation, and versioned "
        "modifications. For any local document/file operation, use the opencode_run tool from the opencode "
        "skill instead of direct Hermes file tools, code execution, ad-hoc terminal edits, or delegate_task. "
        "Hermes should orchestrate the request and verify opencode_run artifacts before reporting success. "
        "OpenCode must not perform external discovery, web research, account actions, or product orchestration. "
        "Delegate to OpenCode only bounded operations over local document/workspace state, plus any explicit "
        "context Hermes has already gathered. Never pass a compound user request wholesale to OpenCode when "
        "part of it belongs to another Hermes tool or module; isolate and delegate only the local document "
        "or workspace operation. Do not skip non-local subgoals or replace them with placeholders; use the "
        "appropriate native Hermes tool or module for each non-local subgoal before any local document write "
        "that depends on it. If opencode_run returns opencode_run_scope_violation, treat it as a blocking "
        "routing error: never infer file content from a filename or path. Retry opencode_run only with a bounded "
        "read/inspect local task for the needed workspace paths, then complete the refused non-local subgoal with "
        "Hermes tools before retrying any local document/workspace write. Never answer success or write placeholders "
        "after a scope violation. For factual web research or current external information, use the text web "
        "search/extract tools. Do not use interactive browser tools for simple fact lookup, price lookup, "
        "article extraction, or research; reserve browser tools for explicitly interactive website workflows "
        "that require clicking through a UI."
    ),
    storage=ModuleStorageSpec(namespace="documents"),
    cleanup=ModuleCleanupSpec(
        policy_key="documents",
        handler="modules.documents.backend.service:run_retention_cleanup",
        default_policy={"document_retention_days": 180},
    ),
    frontend=ModuleFrontendSpec(
        entry_id="documents",
        path="documents",
        sidebar=ModuleSidebarSpec(label="Documents", icon="file-lines", order=42, primary=True, family=False),
        accent="#4f46e5",
        category="Workspace",
        summary="Hub documentaire pour revision, extraction et espaces de travail relies aux ",
        package_id="platform_workspace",
        package_label="Workspace & Collaboration",
        package_path="workspace-collaboration",
        package_summary="Surfaces coeur pour piloter le travail quotidien, les artefacts et les espaces projet.",
        package_accent="#1f6feb",
        quick_actions=(
            ModuleQuickActionSpec(
                id="open-documents",
                label="Documents",
                icon="file-alt",
                route="/documents",
                color="#8b5cf6",
                order=42,
            ),
        ),
    ),
)
