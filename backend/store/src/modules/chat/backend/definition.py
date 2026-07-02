from srcs.core.modules.models import (
    ModuleCleanupSpec,
    ModuleDefinition,
    ModuleFrontendSpec,
    ModuleQuickActionSpec,
    ModuleSidebarSpec,
    ModuleStorageSpec,
)

MODULE_DEFINITION = ModuleDefinition(
    module_id="chat",
    title="Chat",
    instructions=(
        "Use native Hermes behavior for conversation. For factual web research or current external information, use the text web "
        "search/extract tools. Do not use the interactive browser tools for simple fact lookup, price lookup, "
        "article extraction, or research; reserve browser tools for explicitly interactive website workflows "
        "that require clicking through a UI. When the user asks about their mailbox, Gmail, email messages, "
        "calendar, agenda, meetings, Drive, Docs, or Sheets, use the configured account integrations instead "
        "of giving generic instructions. Discover the relevant runtime capability with Hermes-native skill "
        "tools when needed: call skills_list() without a category filter, then load the relevant skill with "
        "skill_view before running terminal commands. Prefer Google Workspace when available for Gmail and "
        "Calendar. Read/search the connected account before answering; do not claim you cannot access it "
        "unless the integration is unavailable or returns an authentication error."
    ),
    storage=ModuleStorageSpec(namespace="chat"),
    cleanup=ModuleCleanupSpec(
        policy_key="chat",
        handler="modules.chat.backend.service:run_retention_cleanup",
        default_policy={"conversation_retention_days": 90},
    ),
    frontend=ModuleFrontendSpec(
        entry_id="chat",
        path="chat",
        sidebar=ModuleSidebarSpec(label="Chat", icon="comments", order=20, primary=True, family=False),
        accent="#2563eb",
        category="Workspace",
        summary="Surface conversationnelle principale reliée aux sessions locales, au streaming SSE et aux délégations Hermes.",
        package_id="platform_workspace",
        package_label="Workspace & Collaboration",
        package_path="workspace-collaboration",
        package_summary="Surfaces coeur pour piloter le travail quotidien, les artefacts et les espaces projet.",
        package_accent="#1f6feb",
        quick_actions=(
            ModuleQuickActionSpec(
                id="new-chat",
                label="New Chat",
                icon="plus",
                route="/chat",
                color="#3b82f6",
                order=10,
            ),
        ),
    ),
)
