"""Entry point for the installed Windows application."""

import ctypes
import json
import multiprocessing
import sys
from pathlib import Path


def main():
    multiprocessing.freeze_support()
    import control_board

    if len(sys.argv) == 3 and sys.argv[1] == "--self-test":
        import airpods_call
        import airpods_translate
        import sounddevice
        from call_audio import AudioFrame, CaptureBuffer, EchoCancellation, Resampler, SILENCE
        from languages import LANGUAGES
        from sherpa_onnx import SileroVadModelConfig
        from windows_voice import installed_languages, prepare_windows_voice, synthesize_windows

        echo = EchoCancellation(CaptureBuffer(1))
        clean, _ = echo.process(AudioFrame(0, 0, SILENCE))
        resampled = Resampler(48_000, 16_000).convert(clean, final=True)
        if len(clean) != len(SILENCE) or len(resampled) != len(SILENCE) // 3:
            raise RuntimeError("The realtime audio libraries returned an unexpected frame size.")
        offline_languages = sorted(installed_languages())
        if offline_languages:
            language = offline_languages[0]
            text = control_board.PREVIEW_LINES[LANGUAGES[language].model_code]
            pcm, rate = synthesize_windows(text, prepare_windows_voice(language))
            if not pcm or rate <= 0:
                raise RuntimeError("Windows Speech returned no audio.")

        config = json.loads(Path(__file__).with_name("customer-config.json").read_text(encoding="utf-8"))
        result = {
            "frozen": bool(getattr(sys, "frozen", False)),
            "serviceUrl": config["serviceUrl"],
            "interfaceAvailable": (control_board.UI / "customer.html").is_file(),
            "audioDevices": len(sounddevice.query_devices()),
            "modelCache": str(airpods_translate.MODELS),
            "enginesAvailable": True,
            "realtimeAudioAvailable": True,
            "windowsOfflineVoiceLanguages": offline_languages,
        }
        Path(sys.argv[2]).write_text(json.dumps(result), encoding="utf-8")
        return
    config = json.loads(Path(__file__).with_name("customer-config.json").read_text(encoding="utf-8"))
    sys.argv = [sys.argv[0], "--customer", "--service-url", config["serviceUrl"], *sys.argv[1:]]
    control_board.main()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        if len(sys.argv) == 3 and sys.argv[1] == "--self-test":
            Path(sys.argv[2]).write_text(json.dumps({"error": str(error)}), encoding="utf-8")
            sys.exit(1)
        ctypes.windll.user32.MessageBoxW(
            None, "Pilingual could not start. Reinstall it or contact hello@jofolio.site.",
            "Pilingual", 0x10)
        sys.exit(1)
