from srcs.core.modules.models import ModuleDefinition, ModuleFrontendSpec, ModuleQuickActionSpec, ModuleSidebarSpec, ModuleStorageSpec

MODULE_DEFINITION = ModuleDefinition(
    module_id="scheduler",
    title="Scheduler",
    instructions='Use Hermes jobs/cron semantics for scheduled work when available.',
    storage=ModuleStorageSpec(namespace="scheduler"),
    frontend=ModuleFrontendSpec(
        entry_id="scheduler",
        path="scheduler",
        sidebar=ModuleSidebarSpec(label="Tâches", icon="list-check", order=41, primary=True, family=False),
        accent="#0f766e",
        category="Automation",
        summary="Routines utilisateur et taches planifiees a l echelle du runtime Hermes.",
        package_id="platform_automation",
        package_label="Automation & Integrations",
        package_path="automation-integrations",
        package_summary="Outils transverses pour communications, routines planifiées et intégrations.",
        package_accent="#0f766e",
        quick_actions=(
            ModuleQuickActionSpec(
                id="scheduler-open",
                label="Tâches",
                icon="list-check",
                route="/scheduler",
                color="#0369a1",
                order=41,
            ),
        ),
    ),
)
