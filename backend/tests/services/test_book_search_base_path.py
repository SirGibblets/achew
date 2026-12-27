"""Tests that book search works whatever base path Audiobookshelf uses (app/services/abs_service.py).

The stub server treats paths the way Audiobookshelf does: a request that lacks the
configured ROUTER_BASE_PATH is served as if it had it, and a different prefix is a 404.
"""

from types import SimpleNamespace

import pytest
from aiohttp import web
from aiohttp.test_utils import TestServer

from app.services import abs_service as abs_module
from app.services.abs_service import ABSService


@pytest.mark.parametrize("base_path", ["", "/audiobookshelf", "/foobar"])
@pytest.mark.parametrize("base_path_in_url", [False, True])
async def test_book_search_finds_the_endpoint(monkeypatch, base_path, base_path_in_url):
    async def handle(request: web.Request) -> web.Response:
        if request.path.removeprefix(base_path) != "/api/search/books":
            return web.Response(status=404)
        return web.json_response([{"title": request.query["title"]}])

    app = web.Application()
    app.router.add_get("/{path:.*}", handle)
    async with TestServer(app) as server:
        url = str(server.make_url("")).rstrip("/") + (base_path if base_path_in_url else "")
        monkeypatch.setattr(
            abs_module, "get_app_config", lambda: SimpleNamespace(abs=SimpleNamespace(url=url, api_key="k"))
        )
        async with ABSService() as service:
            results = await service.search_books("audible", title="Dune")

    assert [r.title for r in results] == ["Dune"]
