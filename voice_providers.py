"""Stream cloud-generated voices into the existing Windows audio routes."""
from configparser import ConfigParser, Error as ConfigError
from contextlib import closing
from dataclasses import dataclass, field
from http.client import HTTPException
import json
from os import getenv
from pathlib import Path
from re import fullmatch
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

from dotenv import dotenv_values
from elevenlabs import ElevenLabs
from elevenlabs.core.api_error import ApiError
from httpx import Client, HTTPStatusError, TransportError

from languages import LANGUAGES


CONFIG = Path(__file__).resolve().with_name("voice-providers.ini")
PROVIDERS = {
    "fish_audio": ("Fish Audio", "s2.1-pro"),
    "elevenlabs": ("ElevenLabs", "eleven_v4"),
}
API_KEY_ENV = {
    "fish_audio": "FISH_API_KEY",
    "elevenlabs": "ELEVENLABS_API_KEY",
    "openai_live_translate": "OPENAI_API_KEY",
}
PCM_RATE = 16000
MAX_CLONE_BYTES = 10 * 1024 * 1024
CLONE_FORMATS = {".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4"}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


OPENER = build_opener(NoRedirect)


class VoiceConfigError(ValueError):
    pass


class VoiceError(RuntimeError):
    def __init__(self, message, *, fatal=False):
        super().__init__(message)
        self.fatal = fatal


@dataclass(frozen=True)
class CloudVoice:
    provider: str
    model: str
    voices: dict[str, str]
    api_key: str = field(repr=False)

    @property
    def name(self):
        return PROVIDERS[self.provider][0]

    def _fish_audio(self, text, language):
        body = {"text": text, "format": "pcm", "sample_rate": PCM_RATE,
                "reference_id": self.voices[language], "latency": "balanced", "language": language}
        headers = {"Content-Type": "application/json",
                   "Authorization": f"Bearer {self.api_key}", "model": self.model}
        request = Request("https://api.fish.audio/v1/tts",
                          data=json.dumps(body, ensure_ascii=False).encode("utf-8"), headers=headers)
        with OPENER.open(request, timeout=8) as response:
            content_type = response.headers.get("Content-Type", "").split(";", 1)[0].lower().strip()
            if not (content_type.startswith("audio/") or content_type == "application/octet-stream"):
                raise VoiceError(f"{self.name} returned an unexpected audio response.")
            if content_type in {"audio/mpeg", "audio/mp3", "audio/ogg", "audio/wav", "audio/x-wav"}:
                raise VoiceError(f"{self.name} returned encoded audio instead of PCM.")
            received = 0
            while data := response.read1(PCM_RATE // 5):
                received += len(data)
                yield data
            length = response.headers.get("Content-Length", "")
            if length.isdecimal() and received != int(length):
                raise VoiceError(f"{self.name} returned incomplete PCM audio.")

    def _eleven_audio(self, text, language):
        language_code = LANGUAGES[language].model_code if self.model != "eleven_multilingual_v2" else None
        with Client(timeout=8, follow_redirects=False) as transport:
            client = ElevenLabs(api_key=self.api_key, httpx_client=transport, timeout=8)
            yield from client.text_to_speech.stream(
                text=text, voice_id=self.voices[language], model_id=self.model,
                language_code=language_code, output_format="pcm_16000",
                request_options={"max_retries": 0},
            )

    def chunks(self, text, language, stopped):
        if stopped.is_set():
            return
        tail = b""
        received = 0
        try:
            stream = self._eleven_audio if self.provider == "elevenlabs" else self._fish_audio
            with closing(stream(text, language)) as audio:
                while not stopped.is_set():
                    data = next(audio, None)
                    if data is None or stopped.is_set():
                        break
                    received += len(data)
                    data = tail + data
                    size = len(data) - len(data) % 2
                    tail = data[size:]
                    if size:
                        yield data[:size]
                if not stopped.is_set():
                    if tail:
                        raise VoiceError(f"{self.name} returned incomplete PCM audio.")
                    if not received:
                        raise VoiceError(f"{self.name} returned no audio.")
        except (HTTPError, ApiError) as error:
            if isinstance(error, HTTPError):
                error.close()
                code = error.code
            else:
                code = error.status_code
            if code in (401, 403):
                raise VoiceError(f"{self.name} rejected the API key or its permissions.", fatal=True) from None
            if code == 402:
                raise VoiceError(f"{self.name} requires available credits or a paid plan.", fatal=True) from None
            if code == 404:
                raise VoiceError(f"{self.name} could not find the configured voice or model.", fatal=True) from None
            if code == 429:
                raise VoiceError(f"{self.name} is rate-limiting requests. This reply was skipped.") from None
            raise VoiceError(f"{self.name} could not generate this reply (HTTP {code}).") from None
        except (URLError, HTTPException, OSError, TransportError):
            raise VoiceError(f"{self.name} did not finish sending audio. Check the connection.") from None


def provider_config(provider, path=CONFIG, *, required=True):
    environment_key = API_KEY_ENV[provider]
    name, default_model = PROVIDERS.get(provider, ("OpenAI realtime translation", ""))
    config = ConfigParser(interpolation=None)
    try:
        config.read(path, encoding="utf-8-sig")
    except (ConfigError, UnicodeError):
        raise VoiceConfigError(f"Could not read {path.name}. Check its INI format.") from None
    options = config[provider] if config.has_section(provider) else {}
    api_key = options.get("api_key", "")
    if not api_key:
        api_key = getenv(environment_key, "").strip()
    if provider == "elevenlabs" and not api_key:
        api_key = (dotenv_values(path.with_name(".env")).get(environment_key) or "").strip()
    if (required and not api_key) or not all("!" <= char <= "~" for char in api_key):
        raise VoiceConfigError(
            f"Set a valid api_key under [{provider}] in {path.name}, or set {environment_key}, to use {name}.")
    return options, api_key, default_model


def load_cloud_voice(provider, path=CONFIG, *, languages=("en", "zh"), voice_id=None, allow_missing=False):
    options, api_key, default_model = provider_config(provider, path)
    voices = {}
    missing = set()
    for language in languages:
        key = "voice_" + language.replace("-", "_")
        base_key = "voice_" + LANGUAGES[language].model_code
        voice = voice_id or options.get(key) or options.get(base_key, "")
        if voice:
            voices[language] = voice
        else:
            missing.add(key)
    if missing:
        if allow_missing:
            return None
        raise VoiceConfigError(f"Set {', '.join(sorted(missing))} under [{provider}] in {path.name}.")
    if any(not all("!" <= char <= "~" for char in voice) for voice in voices.values()):
        raise VoiceConfigError(f"Check the voice IDs under [{provider}] in {path.name}.")
    model = options.get("model", "").strip() or default_model
    if not all("!" <= char <= "~" for char in model):
        raise VoiceConfigError(f"Check the model ID under [{provider}] in {path.name}.")
    return CloudVoice(provider, model, voices, api_key)


def valid_clone_id(value):
    return isinstance(value, str) and fullmatch(r"[a-zA-Z0-9_-]{1,128}", value) is not None


def clone_request(provider, method, *, path, voice_id=None, name=None, sample=None):
    _, key, _ = provider_config(provider, path)
    if provider == "elevenlabs":
        url = "https://api.elevenlabs.io/v1/voices"
        headers = {"xi-api-key": key}
        suffix = "/add"
        data = {"name": name}
        file_field = "files"
    else:
        url = "https://api.fish.audio/model"
        headers = {"Authorization": f"Bearer {key}"}
        suffix = ""
        data = {"type": "tts", "title": name, "train_mode": "fast", "visibility": "private"}
        file_field = "voices"
    label = PROVIDERS[provider][0]
    try:
        with Client(timeout=60 if method == "POST" else 8, follow_redirects=False) as transport:
            if method == "POST":
                response = transport.post(url + suffix, headers=headers, data=data, files={file_field: sample})
            elif method == 'DELETE':
                response = transport.delete(url + '/' + voice_id, headers=headers)
                if response.status_code == 404:
                    return {}
                response.raise_for_status()
                return {}
            else:
                response = transport.get(url + "/" + voice_id, headers=headers)
                if response.status_code == 404:
                    return None
            response.raise_for_status()
            result = response.json()
            if not isinstance(result, dict):
                raise ValueError
            return result
    except HTTPStatusError as error:
        code = error.response.status_code
        message = {
            401: "rejected the API key or its permissions",
            402: "requires available credits or a paid plan",
            403: "rejected the API key or its permissions",
            413: "rejected the file size",
            422: "could not use this audio sample",
            429: "is rate-limiting requests. Try again shortly",
        }.get(code, f"could not complete the voice request (HTTP {code})")
        raise VoiceError(f"{label} {message}.") from None
    except TransportError:
        action = ("Check your provider account before uploading again." if method == "POST"
                  else "Check your connection and refresh voices.")
        raise VoiceError(f"{label} did not finish the voice request. {action}") from None
    except ValueError:
        raise VoiceError(f"{label} returned an unexpected voice response.") from None


def fish_clone_status(result):
    state = result.get("state")
    if state == "trained":
        return "ready"
    return "failed" if state == "failed" else "processing"


def create_clone(provider, name, sample, *, path=CONFIG):
    result = clone_request(provider, "POST", path=path, name=name, sample=sample)
    if provider == "elevenlabs":
        voice_id = result.get("voice_id")
        status = "ready" if result.get("requires_verification") is False else "verification"
    else:
        voice_id = result.get("_id")
        status = fish_clone_status(result)
    if not valid_clone_id(voice_id):
        raise VoiceError(f"{PROVIDERS[provider][0]} did not return a valid voice ID.")
    return {"provider": provider, "id": voice_id, "name": name, "status": status}


def clone_status(provider, voice_id, *, path=CONFIG, was_unverified=False):
    if not valid_clone_id(voice_id):
        raise ValueError("Invalid voice ID.")
    result = clone_request(provider, "GET", path=path, voice_id=voice_id)
    if result is None:
        return "unavailable"
    if provider == "fish_audio":
        return fish_clone_status(result)
    if result.get("safety_control") in ("BAN", "ENTERPRISE_BAN"):
        return "unavailable"
    verification = result.get("voice_verification")
    if not isinstance(verification, dict):
        verification = {}
    requires_verification = verification.get("requires_verification")
    needs_verification = (result.get("safety_control") in ("CAPTCHA", "ENTERPRISE_CAPTCHA")
                          or requires_verification is True
                          or (was_unverified and requires_verification is not False))
    if needs_verification and verification.get("is_verified") is not True:
        return "verification"
    return "ready"
