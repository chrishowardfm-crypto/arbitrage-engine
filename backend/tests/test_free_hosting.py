from pathlib import Path
from unittest.mock import AsyncMock

from app.config import Settings
from app.workers import run_bounded_market_data

ROOT = Path(__file__).resolve().parents[2]


async def test_bounded_demo_market_batch_is_finite(monkeypatch):
    store = AsyncMock()
    store.settings = Settings(_env_file=None, data_mode="demo")
    rematch = AsyncMock()
    monkeypatch.setattr("app.workers.rematch_all", rematch)

    await run_bounded_market_data(store, store.settings, batch_size=2)

    assert store.save_market.await_count == 2
    assert store.save_books.await_count == 1
    rematch.assert_awaited_once_with(store)


def test_free_hosting_workflow_is_non_overlapping_and_batched():
    workflow_path = ROOT / ".github/workflows/free-hosting-scan.yml"
    text = workflow_path.read_text()

    assert 'cron: "*/5 * * * *"' in text
    assert "workflow_dispatch:" in text
    assert "group: arbitrage-free-hosting-scan" in text
    assert "cancel-in-progress: false" in text
    assert all(name in text for name in ("migrate:", "market-data:", "analysis:", "maintenance:"))
    assert "alembic upgrade head" in text
    assert "--once" in text and "--batch-size" in text
    assert "SUPABASE_DATABASE_URL" in text


def test_frontend_uses_configurable_api_and_no_sse():
    api = (ROOT / "frontend/src/api.ts").read_text()
    app = (ROOT / "frontend/src/App.tsx").read_text()

    assert "VITE_API_BASE_URL" in api
    assert 'credentials: "include"' in api
    assert "new EventSource" not in app
    assert "window.setInterval" in app


def test_edge_api_preserves_auth_csrf_paper_and_health():
    edge = (ROOT / "supabase/functions/api/index.ts").read_text()

    assert "x-csrf-token" in edge
    assert "LIVE_EXECUTION_NOT_IMPLEMENTED" in edge
    assert 'tradingMode !== "paper"' in edge
    assert 'path === "/health/ready"' in edge
    assert "ADMIN_PASSWORD_SHA256" in edge
    assert "arb_session" in edge


def test_cloudflare_pages_and_free_hosting_docs_exist():
    pages = ROOT / "frontend/wrangler.toml"
    docs = ROOT / "docs/deployment-free-hosting.md"
    assert pages.exists()
    assert 'pages_build_output_dir = "dist"' in pages.read_text()
    assert "Cloudflare Pages" in docs.read_text()
    assert "Supabase" in docs.read_text()
