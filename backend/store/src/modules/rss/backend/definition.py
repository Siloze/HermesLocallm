from srcs.core.modules.models import (
    ModuleCleanupSpec,
    ModuleConfigSpec,
    ModuleDefinition,
    ModuleFrontendSpec,
    ModuleQuickActionSpec,
    ModuleSidebarSpec,
    ModuleStorageSpec,
)

MODULE_DEFINITION = ModuleDefinition(
    module_id="rss",
    title="RSS",
    instructions="Monitor RSS and feed-like sources through Hermes watchers. Keep feed checks deterministic and avoid inventing unseen headlines.",
    storage=ModuleStorageSpec(namespace="rss"),
    config=ModuleConfigSpec(namespace="rss"),
    cleanup=ModuleCleanupSpec(
        policy_key="rss",
        handler="modules.rss.backend.service:run_retention_cleanup",
        default_policy={
            "articles_retention_days": 90,
            "archive_opened_alerts_after_days": 14,
            "run_retention_days": 30,
        },
    ),
    frontend=ModuleFrontendSpec(
        entry_id="rss",
        path="rss",
        sidebar=ModuleSidebarSpec(label="RSS", icon="rss", order=44),
        accent="#2563eb",
        category="Automation",
        summary="Bibliothèque de veille RSS avec watchers Hermes, passages planifiés et journal des publications repérées.",
        package_id="platform_automation",
        package_label="Automation & Integrations",
        package_path="automation-integrations",
        package_summary="Outils transverses pour communications, routines planifiées et intégrations.",
        package_accent="#0f766e",
        quick_actions=(
            ModuleQuickActionSpec(
                id="open-rss",
                label="RSS",
                icon="rss",
                route="/rss",
                color="#2563eb",
                order=44,
            ),
        ),
    ),
)
