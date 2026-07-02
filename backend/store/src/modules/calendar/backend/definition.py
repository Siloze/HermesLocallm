from srcs.core.modules.models import ModuleDefinition, ModuleFrontendSpec, ModuleQuickActionSpec, ModuleSidebarSpec, ModuleStorageSpec

MODULE_DEFINITION = ModuleDefinition(
    module_id="calendar",
    title="Calendar",
    instructions=(
        "Use configured Hermes calendar integrations for agenda questions. Normalize dates and timezones. "
        "For calendar requests, discover the relevant runtime capability with Hermes-native skill tools when needed: "
        "call skills_list() without a category filter, then load the relevant skill with skill_view before running terminal commands. "
        "Prefer account/workspace integrations over guessed local calendar CLI commands when both are available. "
        "Read/search calendar events before answering. Do not answer calendar questions with generic advice unless calendar access is unavailable, "
        "and do not invent event data."
    ),
    storage=ModuleStorageSpec(namespace="calendar"),
    frontend=ModuleFrontendSpec(
        entry_id="calendar",
        path="calendar",
        sidebar=ModuleSidebarSpec(label="Calendar", icon="calendar-days", order=35),
        accent="#f59e0b",
        category="Communications",
        summary="Agenda, coordination et preparation des rendez-vous et reunions.",
        package_id="platform_automation",
        package_label="Automation & Integrations",
        package_path="automation-integrations",
        package_summary="Outils transverses pour communications, routines planifiées et intégrations.",
        package_accent="#0f766e",
        quick_actions=(
            ModuleQuickActionSpec(
                id="view-calendar",
                label="Mon Calendrier",
                icon="calendar-days",
                route="/calendar",
                color="#3b82f6",
                order=25,
            ),
        ),
    ),
)
