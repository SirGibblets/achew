import json
import logging
import re
from typing import List, Optional

from google import genai
from google.genai import types
from google.genai.errors import APIError, ClientError, ServerError

from app.models.abs import Book

from .base import AIService, ChapterList, IncrementalJSONParser, ModelInfo, ProviderInfo

logger = logging.getLogger(__name__)

# Display order by tier: the newest generation first, then the older tiers, each
# group cheapest first. Argon is deprecated, so it goes last. Matched against the
# end of the model name, longest suffix first, so "flash-lite" is not mistaken
# for "flash".
_TIER_ORDER = (
    ("helium", 0),
    ("hydrogen", 1),
    ("neon", 2),
    ("carbon", 3),
    ("flash-lite", 5),
    ("flash", 4),
    ("pro", 6),
    ("argon", 7),
)

_VERSION_RE = re.compile(r"gemini-(\d+(?:\.\d+)?)")


def _base_name(model_name: str) -> str:
    """Model name without a trailing "-preview" or "-latest" suffix."""
    for suffix in ("-preview", "-latest"):
        if model_name.endswith(suffix):
            return model_name[: -len(suffix)]
    return model_name


def _tier_rank(model_name: str) -> Optional[int]:
    """Display rank of the model's tier, or None for unsupported tiers."""
    base_name = _base_name(model_name)
    for suffix, rank in _TIER_ORDER:
        if base_name.endswith(suffix):
            return rank
    return None


def _model_sort_key(model_name: str) -> tuple[int, float]:
    """Tier first, then version descending (newest first) within a tier."""
    tier = _tier_rank(model_name)
    match = _VERSION_RE.search(model_name)
    version = -float(match.group(1)) if match else 0
    return (len(_TIER_ORDER) if tier is None else tier, version)


class GeminiService(AIService):
    """Google Gemini implementation of AIService"""

    def __init__(self, progress_callback, **config):
        super().__init__(progress_callback, **config)

    def _get_api_key(self, config=None):
        """Get the current API key from config or saved configuration"""
        # First try from passed config
        if config and config.get("api_key"):
            return config["api_key"]
        else:
            # Load from saved configuration
            from ...core.config import get_app_config

            app_config = get_app_config()
            return app_config.llm.gemini.api_key

    def _create_client(self, api_key=None, stable=False):
        """Create a Gemini client with the given or current API key"""
        if not api_key:
            api_key = self._get_api_key()

        if not api_key:
            raise ValueError("Gemini API key configuration is required")

        if stable:
            # Use stable version if requested
            return genai.Client(
                api_key=api_key,
                http_options=types.HttpOptions(api_version="v1"),  # Stable version
            )
        else:
            return genai.Client(api_key=api_key)

    async def load_saved_config(self) -> dict:
        """Load saved configuration for Gemini provider"""
        from ...core.config import get_app_config

        config = get_app_config()
        return {
            "api_key": config.llm.gemini.api_key or "",
            "enabled": config.llm.gemini.enabled,
            "validated": config.llm.gemini.validated,
            "validation_status": config.llm.gemini.validation_status,
            "validation_message": config.llm.gemini.validation_message,
        }

    async def save_config(self, **config) -> tuple[bool, str]:
        """Save configuration after successful validation"""
        from datetime import datetime, timezone

        from ...core.config import LLMProviderConfig, save_llm_provider_config

        try:
            # Get and validate API key
            api_key = self._get_api_key(config)
            if not api_key:
                return False, "Gemini API key configuration is required"

            # Validate first
            valid, message = await self.validate_config(**config)

            # Save configuration
            provider_config = LLMProviderConfig(
                api_key=api_key,
                enabled=config.get("enabled", True),
                validated=valid,
                last_validated=datetime.now(timezone.utc) if valid else None,
                validation_status="configured" if valid else "error",
                validation_message=message,
                config_changed=False,
            )

            success = save_llm_provider_config("gemini", provider_config)
            if success:
                self._saved_config = config.copy()
                return True, "Configuration saved successfully"
            else:
                return False, "Failed to save configuration"

        except Exception as e:
            return False, f"Error saving configuration: {str(e)}"

    def is_enabled(self) -> bool:
        """Check if this provider is enabled"""
        from ...core.config import get_app_config

        config = get_app_config()
        return config.llm.gemini.enabled

    async def set_enabled(self, enabled: bool) -> bool:
        """Enable or disable this provider"""
        from ...core.config import get_app_config, save_llm_provider_config

        try:
            config = get_app_config()
            config.llm.gemini.enabled = enabled
            if not enabled:
                config.llm.gemini.validation_status = "disabled"
            else:
                # When enabling, set status based on whether we have a valid config
                if config.llm.gemini.validated and config.llm.gemini.api_key:
                    config.llm.gemini.validation_status = "configured"
                else:
                    config.llm.gemini.validation_status = "not_validated"
            return save_llm_provider_config("gemini", config.llm.gemini)
        except Exception:
            return False

    def has_config_changed(self, **new_config) -> bool:
        """Check if configuration has changed from saved state"""
        if not self._saved_config:
            # Load saved config if not cached
            try:
                import asyncio

                saved = asyncio.run(self.load_saved_config())
                self._saved_config = saved
            except Exception:
                return True  # Assume changed if we can't load saved config

        # Compare relevant fields
        return new_config.get("api_key", "") != self._saved_config.get("api_key", "")

    def get_provider_state(self) -> ProviderInfo:
        """Get current provider state including enabled/configured status"""
        from ...core.config import get_app_config

        config = get_app_config()

        provider_info = self.get_provider_info()
        provider_info.is_available = True
        provider_info.is_enabled = config.llm.gemini.enabled
        provider_info.is_configured = config.llm.gemini.validated

        # Fix status logic - if enabled but no explicit status, check if validated
        if config.llm.gemini.enabled:
            if config.llm.gemini.validated:
                provider_info.validation_status = "configured"
                provider_info.validation_message = "Configured"
            else:
                provider_info.validation_status = config.llm.gemini.validation_status or "not_validated"
                provider_info.validation_message = config.llm.gemini.validation_message
        else:
            provider_info.validation_status = "disabled"
            provider_info.validation_message = None

        provider_info.config_changed = config.llm.gemini.config_changed

        return provider_info

    @classmethod
    def get_provider_info(cls) -> ProviderInfo:
        """Get information about the Gemini provider"""
        return ProviderInfo(
            id="gemini",
            name="Gemini",
            description="Requires a Google AI API key (free or paid tier).",
            setup_fields=[
                {
                    "name": "api_key",
                    "type": "password",
                    "label": "API Key",
                    "placeholder": "Gemini API Key",
                    "required": True,
                    "help_url": "https://aistudio.google.com/apikey",
                }
            ],
            is_available=True,
        )

    async def validate_config(self, **config) -> tuple[bool, str]:
        """Validate the Gemini configuration by trying to list models"""
        # Get API key using helper method
        api_key = self._get_api_key(config)

        # API key is required
        if not api_key:
            return False, "Gemini API key configuration is required"

        try:
            # Create client using helper method
            client = self._create_client(api_key)

            # Test the API key with a simple request
            client.models.list()
            return True, "Connected successfully"

        except Exception as e:
            logger.error(f"Gemini Validation exception: {type(e).__name__}: {e}", exc_info=True)
            if "API_KEY_INVALID" in str(e) or "invalid" in str(e).lower():
                return False, "Invalid API key"
            elif "quota" in str(e).lower() or "billing" in str(e).lower():
                return False, "API quota exceeded or billing issue"
            return False, f"Connection failed: {str(e)}"

    async def get_available_models(self) -> List[ModelInfo]:
        """Get list of available Gemini models"""
        try:
            # Get API key and create client
            api_key = self._get_api_key()
            if not api_key:
                logger.warning("Gemini No API key configured, returning empty model list")
                return []

            client = self._create_client(api_key)
            models_response = client.models.list()

            models = []

            for model in models_response:
                logger.debug(f"Gemini Processing model: {model.name}")

                if not model.name:
                    continue

                # The SDK sets supported_actions to None when the API omits it
                if (
                    "gemini" in model.name
                    and "generateContent" in (model.supported_actions or [])
                    and _tier_rank(model.name) is not None
                ):
                    display_name = model.display_name or model.name.replace("models/", "").replace("-", " ").title()
                    model_info = ModelInfo(
                        id=model.name,
                        name=display_name,
                        description=model.description,
                        supports_streaming=True,
                    )
                    models.append(model_info)
                    logger.debug(f"Gemini Added model: {model_info.name} (id: {model_info.id})")

            models.sort(key=lambda m: _model_sort_key(m.id))

            return models

        except Exception as e:
            logger.error(f"Failed to get Gemini models: {e}", exc_info=True)
            return []

    async def process_chapter_titles(
        self,
        titles: List[str],
        model_id: str,
        additional_instructions: Optional[List[str]] = None,
        deselect_non_chapters: bool = True,
        infer_opening_credits: bool = True,
        infer_end_credits: bool = True,
        preferred_titles: Optional[List[str]] = None,
        book: Optional[Book] = None,
    ) -> List[Optional[str]]:
        """Refine chapter titles using Gemini"""

        if not titles:
            logger.warning("Gemini No titles provided, returning empty list")
            return []

        additional_instructions = additional_instructions or []

        self._notify_progress(0, "Sending request to Gemini…")

        # Build system prompt dynamically based on options
        system_prompt = self._build_system_prompt(
            deselect_non_chapters=deselect_non_chapters,
            infer_opening_credits=infer_opening_credits,
            infer_end_credits=infer_end_credits,
            preferred_titles=preferred_titles,
            additional_instructions=additional_instructions,
            book=book,
        )

        # Create JSON input for all chapters
        user_message = f"Input data:\n{self._build_chapter_input(titles)}"

        # Retry on JSON decode errors
        max_retries = 1
        for attempt in range(max_retries + 1):
            try:
                if attempt > 0:
                    self._notify_progress(0, "Retrying…")

                # Get API key and create client
                api_key = self._get_api_key()
                if not api_key:
                    raise ValueError("Gemini API key configuration is required")

                processing_client = self._create_client(api_key)

                # Initialize incremental parser for progress tracking
                parser = IncrementalJSONParser()
                total_chapters = len(titles)

                # Combine system prompt and user message
                combined_prompt = f"{system_prompt}\n\n{user_message}"

                # Use structured output with ChapterList model
                stream_count = 0
                content_received = ""

                # Enable thinking for models 2.5 and above
                thinking_budget = 0
                if not any(v in model_id for v in ("gemini-1.5", "gemini-2.0")):
                    thinking_budget = 1024

                # Stream the response for progress updates
                async for chunk in await processing_client.aio.models.generate_content_stream(
                    model=model_id,
                    contents=combined_prompt,
                    config=types.GenerateContentConfig(
                        response_mime_type="application/json",
                        response_schema=ChapterList,
                        thinking_config=types.ThinkingConfig(
                            thinking_budget=thinking_budget,
                            include_thoughts=True,
                        ),
                    ),
                ):
                    stream_count += 1
                    logger.debug(f"Gemini Received chunk {stream_count}: {chunk}")

                    if not chunk.candidates:
                        continue
                    candidate_content = chunk.candidates[0].content
                    if candidate_content is None or candidate_content.parts is None:
                        continue
                    for part in candidate_content.parts:
                        if not part.text:
                            continue

                        if part.thought:
                            self._notify_progress(0, "Thinking…")
                        else:
                            content = part.text
                            content_received += content
                            logger.debug(f"Gemini Content chunk: '{content}'")

                            result = parser.feed(content)
                            if result["new_chapters"]:
                                progress_percent = result["total_parsed"] / total_chapters * 100
                                self._notify_progress(
                                    progress_percent,
                                    f"Processed {result['total_parsed']}/{total_chapters} chapters",
                                )

                if not content_received:
                    logger.error("Gemini No content received from streaming!")

                self._notify_progress(100, "Processing AI response…")

                # Parse the response
                try:
                    processed_chapters = self._extract_chapter_array(content_received)

                except (json.JSONDecodeError, ValueError) as e:
                    logger.error(f"Gemini Failed to parse Gemini response as JSON: {e}")
                    logger.error(f"Gemini Raw response: {content_received}")

                    if attempt < max_retries:
                        logger.warning(f"Gemini JSON decode error on attempt {attempt + 1}, retrying…")
                        continue
                    else:
                        raise

                # Convert to title list
                chapters = [
                    None if chapter.get("title") == "null" or chapter.get("title") is None else chapter.get("title")
                    for chapter in processed_chapters
                ]

                valid_chapters = len([t for t in chapters if t])

                self._notify_progress(100, f"Generated {valid_chapters} chapter titles")

                return chapters

            except ClientError as e:
                error_msg = f"Gemini Client error: {str(e)}"
                logger.error(f"Gemini Client error: {e}")
                self._notify_progress(0, error_msg)
                raise
            except ServerError as e:
                error_msg = f"Gemini server error - please wait and try again: {str(e)}"
                logger.error(f"Gemini server error: {e}")
                self._notify_progress(0, error_msg)
                raise
            except APIError as e:
                error_msg = f"Google Gemini API error: {str(e)}"
                logger.error(f"Gemini API error: {e}")
                self._notify_progress(0, error_msg)
                raise
            except json.JSONDecodeError as e:
                error_msg = f"Failed to parse Gemini response - invalid JSON format: {str(e)}"
                logger.error(f"Gemini JSON decode error: {e}")
                self._notify_progress(0, error_msg)
                raise
            except Exception as e:
                error_msg = f"Unexpected error during Gemini processing (model: {model_id}): {str(e)}"
                logger.error(f"Gemini unexpected error: {e}", exc_info=True)
                self._notify_progress(0, error_msg)
                raise

        raise RuntimeError("Gemini processing exhausted retries without producing a response")
