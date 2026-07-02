from srcs.core.modules.models import (
    ModuleDefinition,
    ModuleFrontendSpec,
    ModuleQuickActionSpec,
    ModuleSidebarSpec,
    ModuleStorageSpec,
)

MODULE_DEFINITION = ModuleDefinition(
    module_id="browser",
    title="Browser",
    instructions='Use native Hermes browser automation for interactive navigation. Prefer browser_navigate, browser_snapshot, browser_click, browser_type, browser_scroll, browser_console, and browser_vision when a real page interaction is required. Prefer web_search/web_extract for simple non-interactive retrieval.',
    storage=ModuleStorageSpec(namespace="browser"),
    frontend=ModuleFrontendSpec(
        entry_id="browser",
        path="browser",
        sidebar=ModuleSidebarSpec(label="Browser", icon="globe", order=45),
        accent="#0f766e",
        category="Automation",
        summary="Studio browser natif dédié aux navigations Hermes et aux captures de navigation.",
        package_id="platform_automation",
        package_label="Automation & Integrations",
        package_path="automation-integrations",
        package_summary="Outils transverses pour communications, routines planifiées et intégrations.",
        package_accent="#0f766e",
        quick_actions=(
            ModuleQuickActionSpec(
                id="open-browser",
                label="Browser",
                icon="globe",
                route="/browser",
                color="#0f766e",
                order=45,
            ),
        ),
    ),
)
