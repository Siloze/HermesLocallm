from srcs.core.modules.models import ModuleDefinition, ModuleFrontendSpec, ModuleSidebarSpec, ModuleStorageSpec

MODULE_DEFINITION = ModuleDefinition(
    module_id="knowledge",
    title="Knowledge",
    instructions='Use uploaded files and configured knowledge connections as grounded context. Do not claim unavailable connector data.',
    storage=ModuleStorageSpec(namespace="knowledge"),
    frontend=ModuleFrontendSpec(
        entry_id="knowledge",
        path="knowledge",
        sidebar=ModuleSidebarSpec(label="Knowledge", icon="folder-open", order=30, family=False),
        accent="#9333ea",
        category="Knowledge",
        summary="Surface unifiee pour les uploads, les sources connectees, le browsing et les actions RAG.",
        package_id="platform_workspace",
        package_label="Workspace & Collaboration",
        package_path="workspace-collaboration",
        package_summary="Surfaces coeur pour piloter le travail quotidien, les artefacts et les espaces projet.",
        package_accent="#1f6feb",
        aliases=("files", "workspace", "connectors"),
    ),
)
