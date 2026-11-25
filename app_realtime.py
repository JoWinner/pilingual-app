"""Connect app sessions and transcript events to the streaming call engine."""
import asyncio
from uuid import uuid4

from fish_realtime import FishSpeechSession
from languages import LANGUAGES
from realtime_call import run_realtime_call
from realtime_client import run_relay_call
from realtime_translation import TARGETS
from voice_providers import VoiceConfigError, load_cloud_voice, provider_config


def realtime_targets(settings):
    targets = tuple(LANGUAGES[settings[key]].model_code for key in ('language', 'caller_language'))
    if any(target not in TARGETS for target in targets) or targets[0] == targets[1]:
        raise VoiceConfigError('Choose two different languages supported by live translation.')
    return targets


def validate_realtime(settings):
    targets = realtime_targets(settings)
    _, key, _ = provider_config('openai_live_translate')
    selected = settings.get('customerVoice', 'standard')
    voice = None
    if selected != 'standard':
        clone = settings.get('_realtime_voice')
        if not clone:
            raise VoiceConfigError('Choose Standard voice or add your recording using Add my voice.')
        voice = load_cloud_voice(clone['provider'], languages=(settings['caller_language'],), voice_id=clone['provider_id'])
    return targets, key, voice


class LiveTranscript:
    def __init__(self, emit, local_language, caller_language):
        self.emit = emit
        self.languages = {'To caller': (local_language, caller_language), 'You hear': (caller_language, local_language)}
        self.turns = {}

    def observe(self, route, kind, value, stamp):
        if kind not in ('source', 'caption'):
            return
        previous = self.turns.get(route)
        if previous is None or stamp - previous['stamp'] > 1_500_000_000 or len(previous['translation']) > 1600:
            source, target = self.languages[route]
            previous = {'phrase': uuid4().hex, 'route': route, 'source': source, 'target': target,
                        'spoken': '', 'translation': '', 'stamp': stamp}
            self.turns[route] = previous
        previous['stamp'] = stamp
        previous['spoken' if kind == 'source' else 'translation'] += value
        self.emit('phrase', **{key: val for key, val in previous.items() if key != 'stamp'})


def run_managed_realtime(routes, settings, stopped, emit, mic_allowed, endpoint, token):
    targets = realtime_targets(settings)
    transcript = LiveTranscript(emit, settings['language'], settings['caller_language'])

    def status(message):
        if message.startswith('READY.'):
            emit('ready', message='Both directions are streaming.')
        else:
            emit('preparing', message=message)

    emit('preparing', message='Connecting live translation…')
    asyncio.run(run_relay_call(
        routes, endpoint, token, *targets, voice_id=settings['customerVoice'],
        stopped=stopped, mic_allowed=mic_allowed, status=status, observe=transcript.observe,
    ))


def run_app_realtime(routes, settings, stopped, emit, mic_allowed):
    targets, key, voice = validate_realtime(settings)
    if stopped.is_set():
        return
    transcript = LiveTranscript(emit, settings['language'], settings['caller_language'])

    def voice_factory(target):
        if voice.provider == 'fish_audio':
            return FishSpeechSession(voice.api_key, voice.voices[settings['caller_language']], target)
        from eleven_realtime import ElevenSpeechSession
        return ElevenSpeechSession(voice, settings['caller_language'])

    def status(message):
        if message.startswith('READY.'):
            emit('ready', message='Both directions are streaming.')
        elif 'reconnecting' in message:
            emit('preparing', message='Reconnecting translation…')
        elif 'listening' in message:
            emit('preparing', message='Connecting the other side of the call…')

    emit('preparing', message='Connecting realtime translation…')
    asyncio.run(run_realtime_call(
        routes, *targets, key, stopped=stopped, mic_allowed=mic_allowed, status=status,
        observe=transcript.observe, voice_factory=voice_factory if voice is not None else None,
        source_transcript=True))
