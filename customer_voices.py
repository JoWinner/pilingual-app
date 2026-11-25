"""Customer recordings become saved voices; provider references remain internal."""
import base64
import binascii
from pathlib import Path
from threading import Event
from uuid import uuid4

from httpx import Client, HTTPError

from voice_providers import (CLONE_FORMATS, CONFIG, PCM_RATE, VoiceError, clone_request, clone_status,
                             create_clone, load_cloud_voice, provider_config)


class CustomerVoices:
    def __init__(self, store):
        self.store = store
        with store.connect() as db:
            db.execute('''CREATE TABLE IF NOT EXISTS customer_voices (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL,
                provider TEXT NOT NULL, provider_id TEXT NOT NULL)''')

    def list(self):
        with self.store.connect() as db:
            return [dict(row) for row in db.execute('SELECT id, name, status FROM customer_voices ORDER BY name, id')]

    def _get(self, voice_id):
        with self.store.connect() as db:
            row = db.execute('SELECT * FROM customer_voices WHERE id = ?', (voice_id,)).fetchone()
        if row is None:
            raise ValueError('That saved voice is unavailable. Choose Standard voice or add your recording again.')
        return dict(row)

    @staticmethod
    def public(voice):
        return {key: voice[key] for key in ('id', 'name', 'status')}

    def resolve(self, voice_id):
        voice = self._get(voice_id)
        if voice['status'] != 'ready':
            raise ValueError('Your voice is not ready yet. Open Manage my voice and check its status.')
        return voice

    def create(self, body):
        name = body.get('name', '')
        filename = body.get('filename', '')
        extension = Path(filename).suffix.lower() if isinstance(filename, str) else ''
        if (not isinstance(name, str) or not 1 <= len(name.strip()) <= 80 or not name.isprintable()
                or body.get('consent') is not True):
            raise ValueError('Enter a voice name and confirm you have permission to use this recording.')
        if extension not in CLONE_FORMATS or body.get('contentType') != CLONE_FORMATS[extension]:
            raise ValueError('Choose an MP3, WAV or M4A recording up to 8 MB.')
        try:
            audio = base64.b64decode(body.get('audioBase64', ''), validate=True)
        except (ValueError, TypeError, binascii.Error):
            raise ValueError('The recording could not be read. Choose the file again.') from None
        if not 0 < len(audio) <= 8_000_000:
            raise ValueError('Choose a recording up to 8 MB.')
        try:
            clone = create_clone('fish_audio', name.strip(), ('recording' + extension, audio, CLONE_FORMATS[extension]))
        except VoiceError:
            raise VoiceError('Your voice could not be created. Check the recording and try again.') from None
        voice = {'id': uuid4().hex, 'name': name.strip(), 'status': clone['status'],
                 'provider': clone['provider'], 'provider_id': clone['id']}
        with self.store.connect() as db:
            db.execute('INSERT INTO customer_voices VALUES (:id, :name, :status, :provider, :provider_id)', voice)
        return self.public(voice)

    def refresh(self, voice_id):
        voice = self._get(voice_id)
        try:
            status = clone_status(voice['provider'], voice['provider_id'], was_unverified=voice['status'] == 'verification')
        except VoiceError:
            raise VoiceError('Couldn’t check your voice. Try again shortly.') from None
        with self.store.connect() as db:
            db.execute('UPDATE customer_voices SET status = ? WHERE id = ?', (status, voice_id))
        return self.public(voice | {'status': status})

    def delete(self, voice_id):
        voice = self._get(voice_id)
        try:
            clone_request(voice['provider'], 'DELETE', path=CONFIG,
                          voice_id=voice['provider_id'])
        except VoiceError:
            raise VoiceError('Couldn’t remove your voice. Try again shortly.') from None
        with self.store.connect() as db:
            db.execute('DELETE FROM customer_voices WHERE id = ?', (voice_id,))
        return {}

    def preview(self, voice_id, language, text):
        if voice_id == 'standard':
            _, key, _ = provider_config('openai_live_translate')
            try:
                with Client(timeout=20, follow_redirects=False) as client:
                    response = client.post('https://api.openai.com/v1/audio/speech',
                        headers={'Authorization': 'Bearer ' + key},
                        json={'model': 'gpt-4o-mini-tts', 'voice': 'coral', 'input': text, 'response_format': 'pcm'})
                    response.raise_for_status()
                    pcm = response.content
            except HTTPError:
                raise VoiceError('Couldn’t preview Standard voice. Try again shortly.') from None
            if not pcm or len(pcm) % 2:
                raise VoiceError('The voice preview was incomplete. Try again.')
            return pcm, 24000
        clone = self.resolve(voice_id)
        voice = load_cloud_voice(clone['provider'], languages=(language,), voice_id=clone['provider_id'])
        try:
            return b''.join(voice.chunks(text, language, Event())), PCM_RATE
        except VoiceError:
            raise VoiceError('Couldn’t preview your voice. Try again shortly.') from None
