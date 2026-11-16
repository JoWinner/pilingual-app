"""Language choices and the model codes shared by recognition and translation."""
from dataclasses import dataclass


@dataclass(frozen=True)
class Language:
    name: str
    model_code: str
    aliases: tuple[str, ...] = ()


LANGUAGES = {
    "en": Language("English", "en"),
    "zh": Language("Mandarin", "zh", ("Chinese", "中文", "普通话")),
    "ar": Language("Arabic", "ar", ("العربية",)),
    "de": Language("German", "de", ("Deutsch", "Germany", "Deutschland")),
    "de-at": Language("German (Austria)", "de", ("Austrian", "Österreich")),
    "de-ch": Language("German (Switzerland)", "de", ("Swiss", "Schweiz", "Swiss German")),
    "ja": Language("Japanese", "ja", ("Japan", "日本語")),
    "pt": Language("Portuguese", "pt", ("Português", "Portugal", "Brazil", "Brasil")),
    "ru": Language("Russian", "ru", ("Русский", "Russia")),
}


def default_caller(language):
    return "zh" if language == "en" else "en"


def translation_steps(source, target):
    source, target = LANGUAGES[source].model_code, LANGUAGES[target].model_code
    if source == target:
        return ()
    if "en" in (source, target):
        return ((source, target),)
    return ((source, "en"), ("en", target))
