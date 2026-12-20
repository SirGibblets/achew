"""Tests that Whisper MLX transcribes with the selected model (app/services/asr_providers/whisper_mlx_service.py)."""

from types import SimpleNamespace

from app.services.asr_providers.whisper_mlx_service import WhisperMLXASRService


def _noop(*args, **kwargs):
    pass


def test_transcribes_with_the_selected_model():
    """mlx_whisper falls back to whisper-tiny when it isn't told which model to use."""
    used: list[str | None] = []

    def transcribe(audio_file, *, path_or_hf_repo=None, **kwargs):
        used.append(path_or_hf_repo)
        return {"text": "Rozdział pierwszy"}

    service = WhisperMLXASRService(_noop, model_path="mlx-community/whisper-large-v3-turbo", language="pl")
    service.mlx_whisper = SimpleNamespace(transcribe=transcribe)

    assert service._transcribe_file("segment.mp3") == "Rozdział pierwszy"
    assert used == ["mlx-community/whisper-large-v3-turbo"]
