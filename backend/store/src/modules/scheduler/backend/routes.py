from __future__ import annotations

import asyncio
import json
from typing import AsyncIterator

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import FileResponse, StreamingResponse

from srcs.core.auth import get_user_id
from srcs.core.modules import module_context
from . import service
from .models import TaskRequest, TaskUpdate

router = APIRouter(prefix="/m/scheduler", tags=["scheduler"])


@router.get("/status")
async def status(user_id: str = Depends(get_user_id)) -> dict:
    return await service.status(module_context(user_id, "scheduler"))


@router.get("/tasks")
async def list_tasks(user_id: str = Depends(get_user_id)) -> dict:
    tasks = await service.list_tasks(module_context(user_id, "scheduler"))
    return {"tasks": tasks, "total": len(tasks)}


@router.post("/tasks")
async def create_task(body: TaskRequest, user_id: str = Depends(get_user_id)) -> dict:
    try:
        return await service.create_task(module_context(user_id, "scheduler"), body.model_dump())
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/tasks/{task_id}")
async def get_task(task_id: str, user_id: str = Depends(get_user_id)) -> dict:
    task = await service.get_task(module_context(user_id, "scheduler"), task_id)
    if task is None:
        raise HTTPException(status_code=404, detail="Task not found")
    return task


@router.patch("/tasks/{task_id}")
async def update_task(task_id: str, body: TaskUpdate, user_id: str = Depends(get_user_id)) -> dict:
    try:
        task = await service.update_task(module_context(user_id, "scheduler"), task_id, body.model_dump(exclude_unset=True))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if task is None:
        raise HTTPException(status_code=404, detail="Task not found")
    return task


@router.delete("/tasks/{task_id}")
async def delete_task(task_id: str, user_id: str = Depends(get_user_id)) -> dict:
    if not await service.delete_task(module_context(user_id, "scheduler"), task_id):
        raise HTTPException(status_code=404, detail="Task not found")
    return {"ok": True, "message": "Task deleted"}


@router.post("/tasks/{task_id}/toggle")
async def toggle_task(
    task_id: str,
    enabled: bool = Query(...),
    user_id: str = Depends(get_user_id),
) -> dict:
    task = await service.toggle_task(module_context(user_id, "scheduler"), task_id, enabled)
    if task is None:
        raise HTTPException(status_code=404, detail="Task not found")
    return task


@router.post("/trigger/{task_id}")
async def trigger(task_id: str, user_id: str = Depends(get_user_id)) -> dict:
    try:
        run = await service.trigger_task(module_context(user_id, "scheduler"), task_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return {"success": True, "task_id": task_id, "run": run}


@router.get("/tasks/{task_id}/runs")
async def task_runs(
    task_id: str,
    limit: int = Query(50, ge=1, le=200),
    user_id: str = Depends(get_user_id),
) -> dict:
    context = module_context(user_id, "scheduler")
    if await service.get_task(context, task_id) is None:
        raise HTTPException(status_code=404, detail="Task not found")
    return {"runs": await service.list_runs(context, task_id, limit)}


@router.get("/tasks/{task_id}/runs/{job_id}/files/download")
async def run_file_download(
    task_id: str,
    job_id: str,
    value: str | None = Query(None),
    file: str | None = Query(None),
    user_id: str = Depends(get_user_id),
) -> FileResponse:
    try:
        path = service.resolve_run_file_path(module_context(user_id, "scheduler"), task_id, job_id, value or file)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return FileResponse(path, filename=path.name)


@router.get("/conversations")
async def conversations(user_id: str = Depends(get_user_id)) -> dict:
    return {"conversations": service.list_conversations(module_context(user_id, "scheduler"))}


@router.get("/stream")
async def stream_status(
    session_key: str | None = Query(None),
    task_id: str | None = Query(None),
    user_id: str = Depends(get_user_id),
) -> StreamingResponse:
    context = module_context(user_id, "scheduler")
    _ = session_key

    async def events() -> AsyncIterator[str]:
        previous = ""
        for _ in range(180):
            tasks = await service.list_tasks(context)
            selected_task_ids = [task_id] if task_id else [str(task.get("id") or "") for task in tasks]
            runs = {}
            for current_task_id in selected_task_ids:
                if not current_task_id:
                    continue
                try:
                    runs[current_task_id] = await service.list_runs(context, current_task_id, 5)
                except Exception:
                    runs[current_task_id] = []
            payload = {"tasks": tasks, "runs": runs}
            encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True)
            if encoded != previous:
                yield "event: scheduler\n"
                yield f"data: {encoded}\n\n"
                previous = encoded
            await asyncio.sleep(2)

    return StreamingResponse(events(), media_type="text/event-stream")
