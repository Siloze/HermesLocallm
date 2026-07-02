from srcs.core.modules.models import ModuleDefinition, ModuleFrontendSpec, ModuleQuickActionSpec, ModuleSidebarSpec, ModuleStorageSpec

MODULE_DEFINITION = ModuleDefinition(
    module_id="meetings",
    title="Meetings",
    instructions='Transcribe meeting audio through the configured WhisperX service, then produce useful meeting notes and actions.',
    storage=ModuleStorageSpec(namespace="meetings"),
    frontend=ModuleFrontendSpec(
        entry_id="meetings",
        path="meetings",
        sidebar=ModuleSidebarSpec(label="Meetings", icon="clipboard-list", order=45),
        accent="#7c3aed",
        category="Coordination",
        summary="Preparation, capture et restitution des reunions avec decisions, risques et suivis.",
        package_id="platform_workspace",
        package_label="Workspace & Collaboration",
        package_path="workspace-collaboration",
        package_summary="Surfaces coeur pour piloter le travail quotidien, les artefacts et les espaces projet.",
        package_accent="#1f6feb",
        quick_actions=(
            ModuleQuickActionSpec(
                id="meeting-studio",
                label="Meeting Studio",
                icon="clipboard-list",
                route="/meetings",
                color="#0f766e",
                order=45,
            ),
        ),
    ),
)
