"""Customer voice choices own the clone IDs; customers never enter provider settings."""
import base64
import unittest
from unittest.mock import patch

from control_board import Store
from customer_voices import CustomerVoices
from voice_providers import VoiceConfigError
import app_realtime


class CustomerVoiceFlowTests(unittest.TestCase):
    def setUp(self):
        self.store = Store(None)
        self.addCleanup(self.store.close)
        self.voices = CustomerVoices(self.store)
        self.body = {'name': 'My voice', 'filename': 'sample.wav', 'contentType': 'audio/wav',
                     'audioBase64': base64.b64encode(b'sample recording').decode(), 'consent': True}

    def test_upload_creates_a_saved_customer_voice_without_exposing_provider_ids(self):
        with patch('customer_voices.create_clone', return_value={
                'id': 'private-provider-reference', 'provider': 'fish_audio', 'name': 'My voice', 'status': 'processing'}):
            created = self.voices.create(self.body)
        self.assertNotEqual(created['id'], 'private-provider-reference')
        self.assertEqual(self.voices.list(), [created])
        self.assertEqual(set(created), {'id', 'name', 'status'})
        with patch('customer_voices.clone_status', return_value='ready'):
            self.assertEqual(self.voices.refresh(created['id'])['status'], 'ready')
        clone = self.voices.resolve(created['id'])
        self.assertEqual(clone['provider_id'], 'private-provider-reference')
        self.assertNotIn('private-provider-reference', str(self.voices.list()))
        self.assertEqual(CustomerVoices(self.store).list(), self.voices.list())
        with patch('customer_voices.clone_request') as remove:
            self.voices.delete(created['id'])
        self.assertEqual(remove.call_args.kwargs['voice_id'], 'private-provider-reference')
        self.assertEqual(self.voices.list(), [])

    def test_consent_is_required_before_creating_a_voice(self):
        with patch('customer_voices.create_clone') as create:
            with self.assertRaises(ValueError):
                self.voices.create(self.body | {'consent': False})
            create.assert_not_called()

    def test_customer_clone_is_resolved_for_realtime_without_configured_voice_ids(self):
        settings = {'language': 'en', 'caller_language': 'pt', 'customerVoice': 'saved-customer-voice',
                    '_realtime_voice': {'provider': 'fish_audio', 'provider_id': 'private-provider-reference'}}
        with patch('app_realtime.provider_config', return_value=({}, 'fixture-openai', '')), \
                patch('app_realtime.load_cloud_voice') as load:
            app_realtime.validate_realtime(settings)
        self.assertEqual(load.call_args.kwargs['voice_id'], 'private-provider-reference')

    def test_raw_provider_names_are_not_customer_voice_choices(self):
        with patch('app_realtime.provider_config', return_value=({}, 'fixture-openai', '')):
            with self.assertRaises(VoiceConfigError):
                app_realtime.validate_realtime({'language': 'en', 'caller_language': 'pt', 'customerVoice': 'fish_audio'})
