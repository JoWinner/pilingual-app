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
        from piper import PiperVoice
        from sherpa_onnx import SileroVadModelConfig
        from pyopenjtalk import g2p

        config = json.loads(Path(__file__).with_name("customer-config.json").read_text(encoding="utf-8"))
        result = {
            "frozen": bool(getattr(sys, "frozen", False)),
            "serviceUrl": config["serviceUrl"],
            "interfaceAvailable": (control_board.UI / "customer.html").is_file(),
            "audioDevices": len(sounddevice.query_devices()),
            "modelCache": str(airpods_translate.MODELS),
            "enginesAvailable": True,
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
