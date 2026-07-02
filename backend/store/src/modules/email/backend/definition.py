from srcs.core.modules.models import ModuleDefinition, ModuleFrontendSpec, ModuleQuickActionSpec, ModuleSidebarSpec, ModuleStorageSpec

MODULE_DEFINITION = ModuleDefinition(
    module_id="email",
    title="Email",
    instructions=(
        "Use configured Hermes email integrations for mailbox questions. "
        "For mailbox requests, discover the relevant runtime capability with Hermes-native skill tools when needed: "
        "call skills_list() without a category filter, then load the relevant skill with skill_view before running terminal commands. "
        "Prefer account/workspace integrations over guessed local mail CLI commands when both are available. "
        "Read/search the mailbox before answering. Do not answer mailbox questions with generic advice unless mailbox access is unavailable, "
        "and do not invent account data."
    ),
    storage=ModuleStorageSpec(namespace="email"),
    frontend=ModuleFrontendSpec(
        entry_id="email",
        path="email",
        sidebar=ModuleSidebarSpec(label="Email", icon="envelope", order=30),
        accent="#d97706",
        category="Communications",
        summary="Triage, synthese et redaction assistee depuis la boite mail.",
        package_id="platform_automation",
        package_label="Automation & Integrations",
        package_path="automation-integrations",
        package_summary="Outils transverses pour communications, routines planifiées et intégrations.",
        package_accent="#0f766e",
        quick_actions=(
            ModuleQuickActionSpec(
                id="check-email",
                label="Check Email",
                icon="envelope",
                route="/email",
                color="#10b981",
                order=20,
            ),
        ),
    ),
)
