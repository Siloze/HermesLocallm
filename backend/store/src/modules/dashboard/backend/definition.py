from srcs.core.modules.models import ModuleDefinition, ModuleFrontendSpec, ModuleSidebarSpec, ModuleStorageSpec

MODULE_DEFINITION = ModuleDefinition(
    module_id="dashboard",
    title="Dashboard",
    instructions="Summarize the user's module status and prioritize actionable setup or runtime issues.",
    storage=ModuleStorageSpec(namespace="dashboard", include_in_storage_report=False),
    frontend=ModuleFrontendSpec(
        entry_id="dashboard",
        path="dashboard",
        sidebar=ModuleSidebarSpec(label="Dashboard", icon="chart-line", order=10, primary=True, family=False),
        accent="#1f6feb",
        category="Operations",
        summary="Cockpit global pour lancer les modules, suivre les briefs et voir la sante d execution.",
        package_id="platform_workspace",
        package_label="Workspace & Collaboration",
        package_path="workspace-collaboration",
        package_summary="Surfaces coeur pour piloter le travail quotidien, les artefacts et les espaces projet.",
        package_accent="#1f6feb",
    ),
)
