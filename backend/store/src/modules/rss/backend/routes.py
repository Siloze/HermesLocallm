from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import Response

from srcs.core.auth import get_user_id
from srcs.core.modules import module_context
from . import service
from .models import (
    AlertStateRequest,
    ArticleActionRequest,
    ArticleChatRequest,
    BriefingRequest,
    FeedRequest,
    FeedUpdate,
)

router = APIRouter(prefix="/m/rss", tags=["rss"])


@router.get("/status")
async def status(user_id: str = Depends(get_user_id)) -> dict:
    return await service.status(module_context(user_id, "rss"))


@router.get("/feeds")
async def list_feeds(user_id: str = Depends(get_user_id)) -> dict:
    feeds = await service.list_feeds(module_context(user_id, "rss"))
    return {"feeds": feeds, "total": len(feeds)}


@router.post("/feeds")
async def create_feed(body: FeedRequest, user_id: str = Depends(get_user_id)) -> dict:
    try:
        return await service.create_feed(module_context(user_id, "rss"), body.model_dump())
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/feeds/{feed_id}")
async def get_feed(feed_id: str, user_id: str = Depends(get_user_id)) -> dict:
    feed = await service.get_feed(module_context(user_id, "rss"), feed_id)
    if feed is None:
        raise HTTPException(status_code=404, detail="Feed not found")
    return feed


@router.patch("/feeds/{feed_id}")
async def update_feed(feed_id: str, body: FeedUpdate, user_id: str = Depends(get_user_id)) -> dict:
    try:
        feed = await service.update_feed(module_context(user_id, "rss"), feed_id, body.model_dump(exclude_unset=True))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if feed is None:
        raise HTTPException(status_code=404, detail="Feed not found")
    return feed


@router.delete("/feeds/{feed_id}")
async def delete_feed(feed_id: str, user_id: str = Depends(get_user_id)) -> dict:
    if not await service.delete_feed(module_context(user_id, "rss"), feed_id):
        raise HTTPException(status_code=404, detail="Feed not found")
    return {"ok": True}


@router.post("/feeds/{feed_id}/refresh")
async def refresh_feed(feed_id: str, user_id: str = Depends(get_user_id)) -> dict:
    try:
        return await service.trigger_feed(module_context(user_id, "rss"), feed_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.get("/feeds/{feed_id}/runs")
async def feed_runs(
    feed_id: str,
    limit: int = Query(40, ge=1, le=200),
    user_id: str = Depends(get_user_id),
) -> dict:
    context = module_context(user_id, "rss")
    if await service.get_feed(context, feed_id) is None:
        raise HTTPException(status_code=404, detail="Feed not found")
    return {"runs": await service.list_runs(context, feed_id, limit)}


@router.get("/feeds/{feed_id}/articles")
async def feed_articles(
    feed_id: str,
    limit: int = Query(60, ge=1, le=300),
    user_id: str = Depends(get_user_id),
) -> dict:
    context = module_context(user_id, "rss")
    if await service.get_feed(context, feed_id) is None:
        raise HTTPException(status_code=404, detail="Feed not found")
    return {"articles": await service.list_articles(context, feed_id, limit)}


@router.get("/articles")
async def articles(
    feed_id: str | None = Query(None),
    limit: int = Query(120, ge=1, le=500),
    user_id: str = Depends(get_user_id),
) -> dict:
    articles = await service.list_articles(module_context(user_id, "rss"), feed_id, limit)
    return {"articles": articles, "total": len(articles)}


@router.get("/alerts")
async def alerts(
    feed_id: str | None = Query(None),
    state: str | None = Query(None),
    user_id: str = Depends(get_user_id),
) -> dict:
    alerts = await service.list_alerts(module_context(user_id, "rss"), feed_id=feed_id, state=state)
    return {
        "alerts": alerts,
        "total": len(alerts),
        "active_total": len([alert for alert in alerts if str(alert.get("state") or "") in {"new", "seen"}]),
    }


@router.patch("/alerts/{alert_id}")
async def update_alert(alert_id: str, body: AlertStateRequest, user_id: str = Depends(get_user_id)) -> dict:
    try:
        alert = await service.update_alert_state(module_context(user_id, "rss"), alert_id, body.state)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if alert is None:
        raise HTTPException(status_code=404, detail="Alert not found")
    return alert


@router.post("/briefing")
async def briefing(body: BriefingRequest, user_id: str = Depends(get_user_id)) -> dict:
    return await service.generate_briefing(module_context(user_id, "rss"), body.model_dump())


@router.get("/articles/{article_id}")
async def article_detail(
    article_id: str,
    mark_opened: bool = Query(True),
    user_id: str = Depends(get_user_id),
) -> dict:
    context = module_context(user_id, "rss")
    article = await service.get_article(context, article_id)
    if article is None:
        raise HTTPException(status_code=404, detail="Article not found")
    if mark_opened:
        await service.mark_alerts_opened_for_article(context, article_id)
    return article


@router.get("/articles/{article_id}/source")
async def article_source(article_id: str, user_id: str = Depends(get_user_id)) -> Response:
    asset = await service.get_article_source(module_context(user_id, "rss"), article_id)
    if asset is None:
        raise HTTPException(status_code=404, detail="Article source not found")
    payload, content_type, filename = asset
    media_type = content_type or "application/octet-stream"
    headers = {"Cache-Control": "private, max-age=300"}
    if filename:
        headers["Content-Disposition"] = f'inline; filename="{filename}"'
    return Response(content=payload, media_type=media_type, headers=headers)


@router.post("/articles/{article_id}/action")
async def article_action(article_id: str, body: ArticleActionRequest, user_id: str = Depends(get_user_id)) -> dict:
    try:
        article = await service.article_action(module_context(user_id, "rss"), article_id, body.action)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if article is None:
        raise HTTPException(status_code=404, detail="Article not found")
    return article


@router.post("/articles/{article_id}/chat")
async def article_chat(article_id: str, body: ArticleChatRequest, user_id: str = Depends(get_user_id)) -> dict:
    try:
        article = await service.article_chat(module_context(user_id, "rss"), article_id, body.prompt)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if article is None:
        raise HTTPException(status_code=404, detail="Article not found")
    return article
