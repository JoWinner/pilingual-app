"""Create a portable Windows user build configured for a Convex HTTP endpoint."""

import argparse
import json
from pathlib import Path
from urllib.parse import urlsplit
from zipfile import ZIP_DEFLATED, ZipFile


ROOT = Path(__file__).resolve().parents[1]
FILES = (
    "Open-Pilingual-Customer.pyw", "control_board.py", "customer_service.py", "voice_providers.py",
    "airpods_bench.py", "airpods_call.py", "airpods_translate.py", "languages.py", "windows_voice.py",
    "requirements-customer.txt",
    "call_audio.py", "realtime_translation.py", "realtime_call.py", "realtime_client.py", "fish_realtime.py",
    "app_realtime.py", "eleven_realtime.py",
    "customer_voices.py",
    "model_downloads.py",
    "board/customer.html", "board/customer.js", "board/customer.css", "board/board.css",
    "board/pilingual-logo.png", "board/earbuds.png", "CUSTOMER-SETUP.md",
)
SETUP = r"""@echo off
cd /d "%~dp0"
if not exist ".venv\Scripts\pythonw.exe" (
    py -3 -m venv .venv || goto :failed
)
".venv\Scripts\python.exe" -m pip install -r requirements.txt || goto :failed
call "Open Pilingual.cmd"
exit /b %errorlevel%
:failed
echo Could not install Pilingual. Check the Python and internet requirements in CUSTOMER-SETUP.md.
pause
exit /b 1
"""
START = r"""@echo off
if not exist "%~dp0.venv\Scripts\pythonw.exe" (
    echo Run Install Pilingual.cmd first.
    pause
    exit /b 1
)
start "" "%~dp0.venv\Scripts\pythonw.exe" "%~dp0Open-Pilingual-Customer.pyw"
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--service-url", required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    parts = urlsplit(args.service_url)
    if (parts.scheme != "https" or not parts.hostname or parts.username or parts.password or parts.query
            or parts.fragment or parts.path not in ("", "/")):
        parser.error("--service-url must be the HTTPS origin of a configured deployment")

    args.output.parent.mkdir(parents=True, exist_ok=True)
    with ZipFile(args.output, "w", compression=ZIP_DEFLATED) as release:
        for name in FILES:
            archive_name = "requirements.txt" if name == "requirements-customer.txt" else name
            release.write(ROOT / name, f"Pilingual/{archive_name}")
        release.writestr("Pilingual/customer-config.json", json.dumps({"serviceUrl": args.service_url.rstrip("/")}))
        release.writestr("Pilingual/Install Pilingual.cmd", SETUP.replace("\n", "\r\n"))
        release.writestr("Pilingual/Open Pilingual.cmd", START.replace("\n", "\r\n"))


if __name__ == "__main__":
    main()
