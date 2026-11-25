"""Open the customer edition beside the developer launcher."""

import ctypes
import json
import subprocess
import sys
from pathlib import Path


def main():
    project = Path(__file__).resolve().parent
    executable = project / ".venv" / "Scripts" / "pythonw.exe"
    try:
        config = project / "customer-config.json"
        packaged = ["--service-url", json.loads(config.read_text(encoding="utf-8"))["serviceUrl"]] if config.is_file() else []
        if not config.is_file() and (project / 'voice-providers.ini').is_file():
            packaged.append('--local-realtime')
        subprocess.Popen([executable, project / "control_board.py", "--customer", *packaged, *sys.argv[1:]], cwd=project)
    except (OSError, ValueError, KeyError):
        ctypes.windll.user32.MessageBoxW(None, "Pilingual is not installed correctly. Run the setup first.",
                                         "Pilingual", 0x10)


if __name__ == "__main__":
    main()
