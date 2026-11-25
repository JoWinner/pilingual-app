"""Inventory and pre-download the assets used by the customer call engine."""

import multiprocessing
from threading import Thread

from languages import LANGUAGES


def model_catalog():
    import airpods_translate as speech

    def complete(root, files):
        return all((root / name).is_file() and (root / name).stat().st_size for name in files)

    def entry(key, name, group, folder, files):
        bundled = complete(speech.BUNDLED_MODELS / folder, files)
        cached = complete(speech.MODELS / folder, files)
        if key == "voice:zh" and not cached:
            cached = complete(speech.MODELS, ("zh_CN-huayan-x_low.onnx", "zh_CN-huayan-x_low.onnx.json"))
        return {"id": key, "name": name, "group": group,
                "status": "downloaded" if bundled or cached else "missing",
                "included": bundled}

    models = [entry("recognition", "Speech recognition", "Essentials", "whisper-base", speech.WHISPER_FILES),
              entry("activity", "Speech detection", "Essentials", "", ("silero_vad.onnx",))]
    for code in ("zh", "ar", "de", "ja", "pt", "ru"):
        for source, target in (("en", code), (code, "en")):
            models.append(entry(f"translation:{source}:{target}",
                                f"{LANGUAGES[source].name} → {LANGUAGES[target].name}", "Translation",
                                f"translate-{source}_{target}-{speech.ARGOS_VERSIONS[code]}",
                                ("metadata.json", "sentencepiece.model", "model/config.json",
                                 "model/model.bin", "model/shared_vocabulary.json")))
    if speech.uses_windows_voices():
        from windows_voice import installed_languages

        installed = installed_languages()
        models.extend({"id": f"voice:{code}", "name": language.name, "group": "Offline voices",
                       "status": "downloaded" if code in installed else "missing", "included": False,
                       "managedBy": "windows"}
                      for code, language in LANGUAGES.items())
        return models
    for code in ("en", "zh", "ar", "de", "ja", "pt", "ru"):
        if code == "zh":
            folder = speech.MANDARIN_VOICE
            files = (speech.MANDARIN_MODEL, "lexicon.txt", "tokens.txt", *speech.MANDARIN_RULES)
        else:
            folder = ""
            model = speech.PIPER_VOICES[code].rsplit("/", 1)[-1]
            files = (model, model + ".json")
        models.append(entry(f"voice:{code}", LANGUAGES[code].name, "Offline voices", folder, files))
    return models


def download_model(events, model_id):
    import os
    import sys
    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w", encoding="utf-8")
    if sys.stderr is None:
        sys.stderr = sys.stdout
    import airpods_translate as speech

    def progress(received, total):
        events.send({"status": "downloading", "received": received, "total": total})

    with events:
        try:
            parts = model_id.split(":")
            if parts[0] == "recognition":
                speech.prepare_recognizer(progress=progress)
            elif parts[0] == "activity":
                speech.prepare_vad(progress=progress)
            elif parts[0] == "translation":
                speech.prepare_translation(*parts[1:], progress=progress)
            else:
                speech.prepare_voice(parts[1], progress=progress)
            events.send({"status": "complete"})
        except Exception:
            events.send({"status": "failed", "message": "Download failed. Check your internet connection and try again."})


class ModelDownloads:
    def __init__(self, lock):
        self.lock = lock
        self.active = None
        self.result = None
        self.worker = None

    def snapshot(self):
        models = model_catalog()
        with self.lock:
            return {"models": models, "download": dict(self.result) if self.result else None,
                    "busy": self.active is not None}

    def start(self, model_id):
        from control_board import Conflict
        model = next((item for item in model_catalog() if item["id"] == model_id), None)
        if model is None:
            raise ValueError("Choose an available model.")
        # The caller holds the board lock to exclude calls and other downloads.
        if self.active is not None:
            raise Conflict("Wait for the current download or cancel it first.")
        if model.get("managedBy") == "windows":
            from windows_voice import open_voice_settings

            open_voice_settings()
            return
        self.active = model_id
        self.result = {"id": model_id, "status": "downloading"}
        Thread(target=self.run, args=(model_id,), daemon=True).start()

    def run(self, model_id):
        context = multiprocessing.get_context("spawn")
        receiver, sender = context.Pipe(duplex=False)
        worker = context.Process(target=download_model, args=(sender, model_id), daemon=True)
        try:
            with self.lock:
                if self.result["status"] == "cancelled":
                    return
                worker.start()
                sender.close()
                self.worker = worker
            with receiver:
                while receiver.poll(0.2) or worker.is_alive():
                    if not receiver.poll(0.1):
                        continue
                    try:
                        update = receiver.recv()
                    except EOFError:
                        break
                    with self.lock:
                        if self.result["status"] != "cancelled":
                            self.result = {"id": model_id, **update}
                    if update["status"] in ("complete", "failed"):
                        break
            worker.join()
        except Exception:
            with self.lock:
                if self.result["status"] != "cancelled":
                    self.result = {"id": model_id, "status": "failed",
                                   "message": "Download failed. Please try again."}
        finally:
            sender.close()
            receiver.close()
            if worker.pid is not None:
                if worker.is_alive():
                    worker.terminate()
                worker.join()
            worker.close()
            with self.lock:
                if self.result["status"] == "downloading":
                    self.result = {"id": model_id, "status": "failed",
                                   "message": "Download interrupted. Please try again."}
                self.active = None
                self.worker = None

    def cancel(self):
        if self.active is not None:
            self.result = {"id": self.active, "status": "cancelled"}
            if self.worker is not None and self.worker.is_alive():
                self.worker.terminate()
