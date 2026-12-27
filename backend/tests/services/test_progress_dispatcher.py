"""Ordering of step changes sent through the progress dispatcher and directly by the app."""

import asyncio
import json

import pytest

from app.app import get_app_state
from app.models.enums import Step


class FakeWebSocket:
    """Records the step changes and progress updates a client would receive."""

    def __init__(self):
        self.messages = []

    async def send_text(self, text):
        self.messages.append(json.loads(text))

    @property
    def steps(self):
        return [m["data"]["new_step"] for m in self.messages if m["type"] == "step_change"]


@pytest.fixture
async def app_state(monkeypatch):
    state = get_app_state()
    monkeypatch.setattr(state, "pipeline", None)
    monkeypatch.setattr(state, "websocket_connections", [])
    state.progress_dispatcher.increment_epoch()
    yield state
    await state.progress_dispatcher.stop()


@pytest.fixture
def client(app_state):
    ws = FakeWebSocket()
    app_state.websocket_connections.append(ws)
    return ws


# Longer than the dispatcher's throttle interval, so anything still queued has gone out
SETTLE = 0.3


async def test_direct_step_change_is_not_undone_by_older_queued_ones(app_state, client):
    """A scan that finishes within the throttle interval must leave clients in the editor."""
    dispatcher = app_state.progress_dispatcher
    dispatcher.start()
    dispatcher.notify(Step.PARTIAL_SCAN_PREP, 0)
    await asyncio.sleep(0.01)
    dispatcher.notify(Step.PARTIAL_SCAN_PREP, 100)
    await asyncio.sleep(0.01)
    dispatcher.notify(Step.PARTIAL_AUDIO_ANALYSIS, 0)
    await app_state.broadcast_step_change(Step.CHAPTER_EDITING)
    await asyncio.sleep(SETTLE)

    assert client.steps[-1] == Step.CHAPTER_EDITING.value
    assert client.messages[-1]["type"] == "step_change"


async def test_queued_step_changes_keep_their_order(app_state, client):
    dispatcher = app_state.progress_dispatcher
    dispatcher.notify(Step.PARTIAL_SCAN_PREP, 0)
    dispatcher.notify(Step.PARTIAL_SCAN_PREP, 100)
    dispatcher.notify(Step.PARTIAL_AUDIO_ANALYSIS, 0)
    dispatcher.notify(Step.CHAPTER_EDITING, 0)
    dispatcher.start()
    await asyncio.sleep(SETTLE)

    assert client.steps == [
        Step.PARTIAL_SCAN_PREP.value,
        Step.PARTIAL_AUDIO_ANALYSIS.value,
        Step.CHAPTER_EDITING.value,
    ]


async def test_steps_after_a_direct_step_change_still_go_out(app_state, client):
    """Including a return to the step that was running before it."""
    dispatcher = app_state.progress_dispatcher
    dispatcher.start()
    dispatcher.notify(Step.PARTIAL_SCAN_PREP, 0)
    await asyncio.sleep(0.05)
    await app_state.broadcast_step_change(Step.CHAPTER_EDITING)
    dispatcher.notify(Step.PARTIAL_SCAN_PREP, 0)
    await asyncio.sleep(SETTLE)

    assert client.steps == [
        Step.PARTIAL_SCAN_PREP.value,
        Step.CHAPTER_EDITING.value,
        Step.PARTIAL_SCAN_PREP.value,
    ]
