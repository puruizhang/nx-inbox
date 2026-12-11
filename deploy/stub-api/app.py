"""Nx Inbox compose stub — health only. Replace image after license/stack decision."""
from __future__ import annotations

import os
from fastapi import FastAPI

app = FastAPI(title="nx-inbox-stub", version="0.0.0")


@app.get("/health")
def health():
    return {
        "ok": True,
        "service": "nx-inbox-stub",
        "role": os.getenv("NX_INBOX_ROLE", "api"),
        "note": "placeholder; swap NX_INBOX_IMAGE after OSS/self-build decision",
    }


@app.get("/mcp")
def mcp_placeholder():
    return {"ok": False, "error": "mcp_not_implemented_in_stub"}
