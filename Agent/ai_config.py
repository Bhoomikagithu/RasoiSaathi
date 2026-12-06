"""Vertex AI client and model configuration for the agent package."""

import os

from dotenv import load_dotenv
from google import genai
from google.genai import types

load_dotenv()


DEFAULT_TEXT_MODEL = "gemini-4-hydrogen"
DEFAULT_LIVE_MODEL = "gemini-live-2.5-flash-native-audio"


def get_text_model() -> str:
    return os.getenv("GEMINI_TEXT_MODEL", DEFAULT_TEXT_MODEL).strip() or DEFAULT_TEXT_MODEL


def get_live_model() -> str:
    return os.getenv("GEMINI_LIVE_MODEL", DEFAULT_LIVE_MODEL).strip() or DEFAULT_LIVE_MODEL


def get_deterministic_config() -> types.GenerateContentConfig:
    return types.GenerateContentConfig(temperature=0.1)


def create_genai_client() -> genai.Client | None:
    if os.getenv("GOOGLE_GENAI_USE_VERTEXAI", "").casefold() != "true":
        return None

    project = os.getenv("GOOGLE_CLOUD_PROJECT")
    location = os.getenv("GOOGLE_CLOUD_LOCATION")
    if not project or not location:
        raise RuntimeError(
            "GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION are required for Vertex AI"
        )
    return genai.Client(
        vertexai=True,
        project=project,
        location=location,
        http_options=types.HttpOptions(
            timeout=20000,
            retry_options=types.HttpRetryOptions(attempts=1),
        ),
    )
