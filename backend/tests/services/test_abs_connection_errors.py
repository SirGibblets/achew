"""Tests for telling a broken Audiobookshelf connection apart from an empty library
(ABSConnectionError in app/services/abs_service.py), and for checking the saved connection."""

import pytest
from aiohttp import web
from aiohttp.test_utils import TestServer
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from app.api.routes import audiobookshelf, config
from app.core import config as config_module
from app.core.config import AppConfig
from app.services.abs_service import ABSConnectionError, ABSService

GOOD_KEY = "good-key"
MASK = "•" * 52


@pytest.fixture
def app_config(monkeypatch, tmp_path):
    monkeypatch.setattr(config_module, "get_config_json_path", lambda: tmp_path / "app_config.json")
    app_config = AppConfig()
    app_config.abs.api_key = GOOD_KEY
    monkeypatch.setattr(config_module, "_app_config", app_config)
    return app_config


@pytest.fixture
async def abs_server(app_config):
    """A stub ABS that answers /ping for anyone, like the real one, but wants a valid key elsewhere."""

    def authorized(request: web.Request) -> bool:
        return request.headers.get("Authorization") == f"Bearer {GOOD_KEY}"

    async def ping(request: web.Request) -> web.Response:
        return web.json_response({"success": True})

    async def libraries(request: web.Request) -> web.Response:
        if not authorized(request):
            return web.Response(status=401, text="Unauthorized")
        return web.json_response(
            {
                "libraries": [
                    {"id": "a", "name": "Audiobooks", "mediaType": "book"},
                    {"id": "p", "name": "Podcasts", "mediaType": "podcast"},
                ]
            }
        )

    async def search(request: web.Request) -> web.Response:
        return web.json_response({"book": []}) if authorized(request) else web.Response(status=401)

    async def authorize(request: web.Request) -> web.Response:
        return web.json_response({}) if authorized(request) else web.Response(status=401)

    app = web.Application()
    app.router.add_get("/ping", ping)
    app.router.add_get("/api/libraries", libraries)
    app.router.add_get("/api/libraries/{id}/search", search)
    app.router.add_post("/api/authorize", authorize)
    server = TestServer(app)
    await server.start_server()
    app_config.abs.url = str(server.make_url("")).rstrip("/")
    yield server
    await server.close()


@pytest.fixture
async def client():
    app = FastAPI()
    app.include_router(audiobookshelf.router, prefix="/api/audiobookshelf")
    app.include_router(config.router, prefix="/api")
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://achew.test") as client:
        yield client


async def test_lists_book_libraries(abs_server, client):
    response = await client.get("/api/audiobookshelf/libraries")

    assert response.status_code == 200
    assert [library["id"] for library in response.json()] == ["a"]


async def test_expired_key_is_reported_instead_of_an_empty_list(abs_server, app_config, client):
    app_config.abs.api_key = "expired"

    response = await client.get("/api/audiobookshelf/libraries")

    assert response.status_code == 424
    assert "rejected Achew's API key" in response.json()["detail"]


async def test_unreachable_server_is_reported(abs_server, client):
    await abs_server.close()

    response = await client.get("/api/audiobookshelf/libraries")

    assert response.status_code == 503
    assert "couldn't reach" in response.json()["detail"]


async def test_non_json_answer_is_reported(app_config, client):
    async def page(request: web.Request) -> web.Response:
        return web.Response(text="<html>Some other service</html>", content_type="text/html")

    app = web.Application()
    app.router.add_get("/api/libraries", page)
    server = TestServer(app)
    await server.start_server()
    app_config.abs.url = str(server.make_url("")).rstrip("/")
    try:
        response = await client.get("/api/audiobookshelf/libraries")
    finally:
        await server.close()

    assert response.status_code == 424
    assert "didn't answer like Audiobookshelf" in response.json()["detail"]


async def test_search_with_an_expired_key_does_not_look_like_no_matches(abs_server, app_config):
    async with ABSService() as service:
        assert (await service.search_library("a", "dune")).total == 0

    app_config.abs.api_key = "expired"
    async with ABSService() as service:
        with pytest.raises(ABSConnectionError):
            await service.search_library("a", "dune")


async def test_verify_uses_the_saved_key_while_the_field_is_masked(abs_server, app_config, client):
    body = {"url": app_config.abs.url, "api_key": MASK}
    assert (await client.post("/api/config/abs/validate", json=body)).json()["valid"] is True

    app_config.abs.api_key = "expired"
    result = (await client.post("/api/config/abs/validate", json=body)).json()
    assert result == {"valid": False, "message": "API key is invalid or has expired"}


async def test_verify_checks_what_was_typed_without_saving_it(abs_server, app_config, client):
    app_config.abs.api_key = "expired"

    result = await client.post("/api/config/abs/validate", json={"url": app_config.abs.url, "api_key": GOOD_KEY})

    assert result.json()["valid"] is True
    assert app_config.abs.api_key == "expired"


async def test_verify_needs_a_url_and_a_key(app_config, client):
    app_config.abs.api_key = ""
    result = await client.post("/api/config/abs/validate", json={"url": "http://abs.test", "api_key": ""})
    assert result.json()["valid"] is False
