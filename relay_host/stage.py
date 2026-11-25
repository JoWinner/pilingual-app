"""Copy the relay into an isolated source directory for Vercel CLI deployment."""

import argparse
from pathlib import Path
from shutil import copyfile


HOST = Path(__file__).resolve().parent


def stage(output):
    output.mkdir(parents=True)
    for name in (".python-version", ".vercelignore", "app.py", "requirements.txt", "vercel.json"):
        copyfile(HOST / name, output / name)
    for name in ("fish_realtime.py", "realtime_relay.py", "realtime_translation.py"):
        copyfile(HOST.parent / name, output / name)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="New directory for the relay source bundle")
    args = parser.parse_args()
    try:
        stage(args.output)
    except FileExistsError:
        parser.error("The output directory already exists. Choose a new directory for the relay bundle.")


if __name__ == "__main__":
    main()
