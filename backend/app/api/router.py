from __future__ import annotations

from fastapi import APIRouter

from app.api.routes import auth, demo, health

api_router = APIRouter(prefix="/api")
api_router.include_router(health.router)
api_router.include_router(demo.router)
api_router.include_router(auth.router)
