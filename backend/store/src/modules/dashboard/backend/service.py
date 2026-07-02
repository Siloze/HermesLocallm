from __future__ import annotations

from fastapi import APIRouter, Depends

from srcs.core.auth import get_user_id
from srcs.core.modules import module_context
from srcs.core.modules.shared.storage import read_json
from modules.calendar.backend.service import get_status_for_context as get_calendar_status_for_context
from modules.email.backend.service import get_status_for_context as get_email_status_for_context
from modules.rss.backend import service as rss_service
from modules.scheduler.backend import service as scheduler_service
from srcs.runtime.process.manager import get_process_manager

router = APIRouter(prefix="/m/dashboard", tags=["dashboard"])


@router.get("/overview")
async def overview(user_id: str = Depends(get_user_id)) -> dict:
    email_context = module_context(user_id, "email")
    calendar_context = module_context(user_id, "calendar")
    email_status = await get_email_status_for_context(email_context)
    calendar_status = await get_calendar_status_for_context(calendar_context)
    rss_context = module_context(user_id, "rss")
    scheduler_context = module_context(user_id, "scheduler")
    rss_status = await rss_service.status(rss_context)
    rss_alerts = [
        alert for alert in await rss_service.list_alerts(rss_context)
        if str(alert.get("state") or "") in {"new", "seen"}
    ]
    tasks = await scheduler_service.list_tasks(scheduler_context)
    research_sessions = read_json(module_context(user_id, "research").path("sessions.json"), {})
    return {
        "runtime": get_process_manager().status(user_id),
        "modules": {
            "email": email_status,
            "calendar": calendar_status,
            "rss": {
                "feeds": rss_status.get("feed_count", 0),
                "articles": rss_status.get("article_count", 0),
                "active_alert_count": rss_status.get("active_alert_count", 0),
            },
            "scheduler": {"tasks": len(tasks)},
            "research": {"sessions": len(research_sessions) if isinstance(research_sessions, dict) else 0},
        },
        "priorities": [
            item
            for item in [
                {"module": "email", "level": "setup", "message": email_status.get("setup_reason")} if email_status.get("needs_setup") else None,
                {"module": "calendar", "level": "setup", "message": calendar_status.get("setup_reason")} if calendar_status.get("needs_setup") else None,
                *[
                    {
                        "module": "rss",
                        "level": "attention",
                        "title": str(alert.get("article_title") or "Alerte RSS"),
                        "message": str(alert.get("reason") or "Nouvel article à lire."),
                        "count": 1,
                        "route": "/rss",
                        "query_params": {
                            "feedId": str(alert.get("feed_id") or ""),
                            "articleId": str(alert.get("article_id") or ""),
                            "alertId": str(alert.get("id") or ""),
                        },
                    }
                    for alert in rss_alerts[:3]
                ],
            ]
            if item
        ],
    }


@router.get("/launchpad")
async def launchpad(user_id: str = Depends(get_user_id)) -> dict:
    del user_id
    return {
        "launchpad": [],
        "briefs": [],
        "runs": [],
    }
