from srcs.core.modules.models import ModuleDefinition, ModuleFrontendSpec, ModuleQuickActionSpec, ModuleSidebarSpec, ModuleStorageSpec

MODULE_DEFINITION = ModuleDefinition(
    module_id="research",
    title="Research",
    instructions='Perform sourced web research, cross-check important claims, and cite source URLs.',
    storage=ModuleStorageSpec(namespace="research"),
    frontend=ModuleFrontendSpec(
        entry_id="research",
        path="research",
        sidebar=ModuleSidebarSpec(label="Recherche", icon="magnifying-glass", order=43),
        accent="#7c3aed",
        category="Research",
        summary="Recherche web approfondie multi-sources avec synthèse sourcée, citations et recoupement automatique.",
        package_id="platform_automation",
        package_label="Automation & Integrations",
        package_path="automation-integrations",
        package_summary="Outils transverses pour communications, routines planifiées et intégrations.",
        package_accent="#0f766e",
        quick_actions=(
            ModuleQuickActionSpec(
                id="open-research",
                label="Recherche",
                icon="magnifying-glass",
                route="/research",
                color="#7c3aed",
                order=43,
            ),
        ),
    ),
)
