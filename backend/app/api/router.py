from __future__ import annotations

from fastapi import APIRouter

from app.api.routes import (
    auth,
    conversations,
    curriculum_audit,
    demo,
    health,
    questions,
    sources,
    workspaces,
)

api_router = APIRouter(prefix="/api")
api_router.include_router(health.router)
api_router.include_router(demo.router)
api_router.include_router(auth.router)
api_router.include_router(workspaces.router)
api_router.include_router(sources.router)
api_router.include_router(conversations.router)
api_router.include_router(questions.router)
api_router.include_router(curriculum_audit.router)
