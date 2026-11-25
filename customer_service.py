"""Windows client for the managed Pilingual service."""

import ctypes
import json
import os
import secrets
from ctypes import wintypes
from http.client import HTTPException
from threading import Lock
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request
from uuid import uuid4

from voice_providers import OPENER, PCM_RATE, VoiceError


AGREEMENT_VERSION = "pilingual-user-2026-11-17"


class ServiceError(ValueError):
    def __init__(self, message, status=400, code="request_failed"):
        super().__init__(message)
        self.status = status
        self.code = code


class ManagedVoiceError(VoiceError):
    def __init__(self, error, *, fatal=False):
        super().__init__(str(error), fatal=fatal)
        self.code = error.code


class DataBlob(ctypes.Structure):
    _fields_ = [("size", wintypes.DWORD), ("data", ctypes.POINTER(ctypes.c_ubyte))]


def protect_for_windows_user(data, *, decrypt=False):
    buffer = (ctypes.c_ubyte * len(data)).from_buffer_copy(data)
    source = DataBlob(len(data), buffer)
    target = DataBlob()
    crypt = ctypes.windll.crypt32
    operation = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    if not operation(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(target)):
        raise OSError("Windows could not access this PC's activation.")
    try:
        return ctypes.string_at(target.data, target.size)
    finally:
        ctypes.windll.kernel32.LocalFree(target.data)


class WindowsVault:
    def __init__(self, path):
        self.path = path

    def load(self):
        try:
            encrypted = self.path.read_bytes()
        except FileNotFoundError:
            return {}
        return json.loads(protect_for_windows_user(encrypted, decrypt=True))

    def save(self, value):
        data = protect_for_windows_user(json.dumps(value).encode("utf-8"))
        self.path.parent.mkdir(parents=True, exist_ok=True)
        pending = self.path.with_suffix(".tmp")
        pending.write_bytes(data)
        pending.replace(self.path)


ERROR_MESSAGES = {
    "activation_limit": "Your company has used all its PC activations. Ask your administrator to free a spot.",
    "license_expired": "Your Pilingual license has expired. Ask your administrator to renew it.",
    "device_revoked": "This PC needs to sign in again.",
    "desktop_request_expired": "Your sign-in request expired. Start a new one to continue.",
    "desktop_request_not_found": "Your sign-in request is no longer available. Start a new one to continue.",
    "desktop_request_unavailable": "This sign-in could not finish. Start a new request in Pilingual.",
    "voice_inactive": "Managed voice is unavailable on your plan. Choose Offline voice to continue.",
    "voice_limit_reached": "Your shared voice allowance is used up. Choose Offline voice to continue.",
    "invalid_code": "That license code could not be used. Check it and try again.",
    "invalid_partner_code": "That partner code could not be applied. Check it and try again.",
    "checkout_unavailable": "This checkout is no longer available. Start a new checkout to continue.",
    "checkout_not_found": "This checkout could not be found. Start a new checkout to continue.",
    "voice_not_found": "That voice is unavailable. Choose another voice to continue.",
    "voice_unavailable": "The online voice is unavailable. Choose Offline voice to continue.",
}


class CustomerService:
    def __init__(self, url, vault):
        parts = urlsplit(url)
        if url and (not parts.hostname or parts.username or parts.password or parts.query or parts.fragment
                    or parts.path not in ("", "/") or (parts.scheme != "https" and
                    not (parts.scheme == "http" and parts.hostname in ("127.0.0.1", "localhost")))):
            raise ValueError("The service address must be an HTTPS origin or a local test address.")
        self.url = url.rstrip("/")
        self.vault = vault
        self.lock = Lock()
        self.credentials = vault.load()

    def _open(self, path, body=None, *, authenticated=True):
        if not self.url:
            raise ServiceError("Pilingual activation is not configured on this build.", 503, "service_unavailable")
        headers = {}
        if authenticated:
            token = self.credentials.get("token")
            if not token:
                raise ServiceError("Sign in to this PC first.", 401, "device_revoked")
            headers["Authorization"] = "Bearer " + token
        data = None
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"
        try:
            return OPENER.open(Request(self.url + path, data=data, headers=headers), timeout=15)
        except HTTPError as error:
            with error:
                try:
                    payload = json.loads(error.read(8192))
                    code = payload.get("code", "request_failed") if isinstance(payload, dict) else "request_failed"
                except (OSError, ValueError):
                    code = "request_failed"
            if not isinstance(code, str) or not code.isascii() or len(code) > 64:
                code = "request_failed"
            message = ERROR_MESSAGES.get(code, "Pilingual couldn’t complete that request. Check your details and try again.")
            raise ServiceError(message, error.code, code) from None
        except (OSError, URLError, HTTPException):
            raise ServiceError("Couldn’t reach Pilingual. Try again.", 503, "service_unavailable") from None

    def request(self, path, body=None, *, authenticated=True):
        try:
            with self._open(path, body, authenticated=authenticated) as response:
                return json.loads(response.read(1_048_576))
        except (OSError, ValueError, HTTPException) as error:
            if isinstance(error, ServiceError):
                raise
            raise ServiceError("Pilingual returned an incomplete response. Try again.", 502) from None

    def _save(self, new):
        self.vault.save(new)
        self.credentials = new

    @staticmethod
    def _account(result):
        return result.get("account", result) if isinstance(result, dict) else None

    def account(self):
        if not self.credentials.get("token"):
            return None
        return self._account(self.request("/v1/account"))

    def _activated(self, result):
        token = result.get("token") if isinstance(result, dict) else None
        account = result.get("account") if isinstance(result, dict) else None
        if not isinstance(token, str) or not token or not isinstance(account, dict):
            raise ServiceError("Activation could not be confirmed. Try again.", 502)
        saved = {"token": token}
        if "installationId" in self.credentials:
            saved["installationId"] = self.credentials["installationId"]
        self._save(saved)
        return account

    def pending_sign_in(self):
        with self.lock:
            url = self.credentials.get("desktopSignIn", {}).get("url")
            return {"url": url} if url else None

    def start_sign_in(self, body):
        with self.lock:
            agreement = body.get("agreementVersion")
            if agreement != AGREEMENT_VERSION:
                raise ServiceError("Read and accept the current user agreement to continue.")
            pending = self.credentials.get("desktopSignIn", {})
            if pending.get("agreementVersion") == agreement and pending.get("supportsRealtime") and pending.get("url"):
                return {"url": pending["url"]}
            installation = self.credentials.get("installationId") or secrets.token_urlsafe(32)
            if pending.get("agreementVersion") != agreement or not pending.get("supportsRealtime"):
                pending = {"claimSecret": secrets.token_urlsafe(32), "agreementVersion": agreement, "supportsRealtime": True}
                self._save(self.credentials | {"installationId": installation, "desktopSignIn": pending})
            try:
                result = self.request("/v1/desktop/start", self._device(pending | {"installationId": installation}),
                                      authenticated=False)
            except ServiceError as error:
                if error.code == "desktop_request_expired":
                    self._save({key: value for key, value in self.credentials.items() if key != "desktopSignIn"})
                raise
            url = result.get("url") if isinstance(result, dict) else None
            request_id = result.get("requestId") if isinstance(result, dict) else None
            if not isinstance(url, str) or not isinstance(request_id, str) or not request_id:
                raise ServiceError("Sign-in could not be started. Try again.", 502)
            parts = urlsplit(url)
            if (not parts.hostname or parts.username or parts.password or
                    (parts.scheme != "https" and not
                     (parts.scheme == "http" and parts.hostname in ("127.0.0.1", "localhost")))):
                raise ServiceError("Pilingual returned an invalid sign-in address.", 502)
            pending = pending | {"requestId": request_id, "url": url}
            self._save(self.credentials | {"desktopSignIn": pending})
            return {"url": url}

    def claim_sign_in(self):
        with self.lock:
            pending = self.credentials.get("desktopSignIn", {})
            if "requestId" not in pending:
                return None
            try:
                result = self.request("/v1/desktop/claim", {
                    key: pending[key] for key in ("requestId", "claimSecret")
                }, authenticated=False)
            except ServiceError as error:
                if error.code in {"desktop_request_expired", "desktop_request_not_found", "desktop_request_unavailable", "device_revoked",
                                  "activation_limit", "license_expired"}:
                    self._save({key: value for key, value in self.credentials.items() if key != "desktopSignIn"})
                raise
            return self._activated(result) if result is not None else None

    def activate(self, body):
        with self.lock:
            installation = self.credentials.get("pendingInstallation")
            if not installation:
                installation = secrets.token_urlsafe(32)
                self._save(self.credentials | {"pendingInstallation": installation})
            request = self._device(body) | {"installationId": installation}
            return self._activated(self.request("/v1/activate", request, authenticated=False))

    @staticmethod
    def _device(body):
        return body | {"deviceName": body.get("deviceName") or os.environ.get("COMPUTERNAME", "Windows PC")}

    def _checkout_request(self, path, body):
        try:
            return self.request(path, body, authenticated=False)
        except ServiceError as error:
            if error.code in {"checkout_not_found", "checkout_unavailable"}:
                self._save({key: value for key, value in self.credentials.items() if key != "checkout"})
            raise

    def checkout(self, body):
        with self.lock:
            pending = self.credentials.get("checkout", {})
            if pending.get("details") != body:
                pending = {"details": body, "claimSecret": secrets.token_urlsafe(32)}
                self._save(self.credentials | {"checkout": pending})
            result = self._checkout_request("/v1/checkout", self._device(body) | {"claimSecret": pending["claimSecret"]})
            self._save(self.credentials | {"checkout": pending | {"checkoutId": result["checkoutId"]}})
            return {"url": result["url"]}

    def claim(self):
        with self.lock:
            pending = self.credentials.get("checkout", {})
            if "checkoutId" not in pending:
                return None
            result = self._checkout_request("/v1/checkout/claim", {
                key: pending[key] for key in ("checkoutId", "claimSecret")
            })
            return self._activated(result) if result and result.get("token") else None

    def stream(self, text, language, voice_id, call_id, stopped, *, preview=False):
        if stopped.is_set():
            return
        tail = b""
        received = 0
        try:
            body = {"text": text, "language": language, "voiceId": voice_id,
                    "callId": call_id, "requestId": uuid4().hex}
            with self._open("/v1/speech/preview" if preview else "/v1/speech", body) as response:
                mime = response.headers.get_content_type()
                if mime not in ("audio/pcm", "audio/l16", "audio/raw", "application/octet-stream"):
                    raise VoiceError("The online voice returned an unreadable response.")
                while not stopped.is_set() and (chunk := response.read1(PCM_RATE // 5)):
                    received += len(chunk)
                    chunk = tail + chunk
                    size = len(chunk) - len(chunk) % 2
                    tail = chunk[size:]
                    if size and not stopped.is_set():
                        yield chunk[:size]
                length = response.headers.get("Content-Length", "")
                if not stopped.is_set() and (not received or tail or (length.isdecimal() and received != int(length))):
                    raise VoiceError("The online voice returned incomplete audio.")
        except ServiceError as error:
            fatal = error.code in {"voice_limit_reached", "voice_inactive", "device_revoked", "license_expired",
                                   "voice_not_found", "voice_unavailable"}
            raise ManagedVoiceError(error, fatal=fatal) from None
        except (OSError, HTTPException):
            if not stopped.is_set():
                raise VoiceError("The online voice connection was interrupted.") from None


class ManagedCallVoice:
    provider = "managed"

    def __init__(self, service, call_id, voice_id):
        self.service = service
        self.call_id = call_id
        self.voice_id = voice_id

    def chunks(self, text, language, stopped):
        yield from self.service.stream(text, language, self.voice_id, self.call_id, stopped)
