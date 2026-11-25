"""Build a Windows MSI with a bundled Python runtime and speech dependencies."""

import argparse
import hashlib
import importlib.metadata
import json
import shutil
import subprocess
import sys
from html.parser import HTMLParser
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit
from uuid import NAMESPACE_URL, uuid5
from xml.etree import ElementTree as ET


ROOT = Path(__file__).resolve().parents[1]
NS = "http://schemas.microsoft.com/wix/2006/wi"
POLICIES = ("terms", "usage", "user-agreement", "affiliate-agreement")
EXCLUDED_VOICE_PACKAGES = {"piper-tts", "pyopenjtalk", "pyopenjtalk-plus"}
WINDOWS_VOICE_TABLE = Path("_internal/winrt/windows/media/speechsynthesis/_table.pywinrt")
STARTER_FILES = (
    "silero_vad.onnx",
    *(f"whisper-base/{file}" for file in ("config.json", "tokenizer.json", "vocabulary.txt", "model.bin")),
    *(f"translate-{direction}-1_9/{file}" for direction in ("en_zh", "zh_en")
      for file in ("metadata.json", "README.md", "sentencepiece.model",
                   "model/config.json", "model/model.bin", "model/shared_vocabulary.json")),
)


class PolicyText(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts = []
        self.in_main = False

    def handle_starttag(self, tag, attrs):
        if tag == "main":
            self.in_main = True
        if self.in_main and tag in ("h1", "h2", "p", "li"):
            self.parts.append("\n\n")

    def handle_endtag(self, tag):
        if tag == "main":
            self.in_main = False

    def handle_data(self, data):
        if self.in_main:
            self.parts.append(data.strip() + " ")


def collect_third_party_notices(destination):
    for package in importlib.metadata.distributions():
        name = package.metadata["Name"]
        if name.lower().replace("_", "-") in EXCLUDED_VOICE_PACKAGES:
            continue
        for item in package.files or ():
            if "licenses" in item.parts or item.name.lower().startswith(("license", "copying", "notice")):
                source = Path(package.locate_file(item))
                if source.is_file():
                    target = destination / name / Path(*item.parts[-2:])
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(source, target)


def build_bundle(work, service_url, name, starter_models=None):
    from PIL import Image

    work.mkdir(parents=True, exist_ok=True)
    (work / "customer-config.json").write_text(
        json.dumps({"serviceUrl": service_url}), encoding="utf-8")
    icon = work / "pilingual.ico"
    with Image.open(ROOT / "board/pilingual-logo.png") as logo:
        canvas = Image.new("RGBA", (256, 256))
        logo.thumbnail((230, 230))
        canvas.alpha_composite(logo.convert("RGBA"), ((256 - logo.width) // 2, (256 - logo.height) // 2))
        canvas.save(icon, sizes=[(32, 32), (48, 48), (256, 256)])
    notices = work / "notices"
    notices.mkdir(exist_ok=True)
    for slug in POLICIES:
        parser = PolicyText()
        parser.feed((ROOT / f"website/legal/{slug}.html").read_text(encoding="utf-8"))
        (notices / f"{slug}.txt").write_text("".join(parser.parts), encoding="utf-8")
    command = [
        sys.executable, "-m", "PyInstaller", "--noconfirm", "--clean", "--onedir", "--windowed",
        "--name", name, "--paths", str(ROOT), "--icon", str(icon),
        "--distpath", str(work / "bundle"), "--workpath", str(work / "analysis"),
        "--specpath", str(work),
        "--add-data", f"{work / 'customer-config.json'};.",
    ]
    for slug in POLICIES:
        command.extend(["--add-data", f"{notices / f'{slug}.txt'};notices"])
    for file in ("customer.html", "customer.js", "customer.css", "board.css", "pilingual-logo.png", "earbuds.png"):
        command.extend(["--add-data", f"{ROOT / 'board' / file};board"])
    if starter_models is not None:
        for relative in map(Path, STARTER_FILES):
            file = starter_models / relative
            if not file.is_file() or not file.stat().st_size:
                raise ValueError(f"Starter model file is missing: {file}")
            command.extend(["--add-data", f"{file};starter-models/{relative.parent.as_posix()}"])
        command.extend(["--add-data", f"{ROOT / 'docs/starter-model-notices.txt'};notices"])
    for package in ("ctranslate2", "sherpa_onnx", "faster_whisper",
                    "onnxruntime", "_sounddevice_data", "soxr", "pywebrtc_audio"):
        command.extend(["--collect-all", package])
    for package in ("torch", "matplotlib", "IPython", "piper", "pyopenjtalk"):
        command.extend(["--exclude-module", package])
    with TemporaryDirectory(dir=work, prefix="licenses-") as licenses:
        collect_third_party_notices(Path(licenses))
        command.extend(["--add-data", f"{licenses};notices/third-party", str(ROOT / "scripts/customer_entry.py")])
        subprocess.run(command, cwd=ROOT, check=True)
    return work / "bundle" / name, icon


def make_msi(bundle, icon, work, output, version, sandbox, wix):
    ET.register_namespace("", NS)

    def add(parent, tag, **attrs):
        return ET.SubElement(parent, f"{{{NS}}}{tag}", attrs)

    name = "Pilingual Preview" if sandbox else "Pilingual"
    upgrade_code = str(uuid5(NAMESPACE_URL, "https://pilingual.jofolio.site/installer/" + name))
    root = ET.Element(f"{{{NS}}}Wix")
    product = add(root, "Product", Id="*", Name=name, Language="1033", Version=version,
                  Manufacturer="Pilingual", UpgradeCode=upgrade_code)
    add(product, "Package", InstallerVersion="500", Compressed="yes", InstallScope="perUser", Platform="x64")
    add(product, "MajorUpgrade", DowngradeErrorMessage="A newer version of Pilingual is already installed.")
    add(product, "MediaTemplate", EmbedCab="yes", CompressionLevel="mszip")
    add(product, "Property", Id="ARPHELPLINK", Value="https://pilingual.jofolio.site/#support")
    add(product, "Property", Id="ARPCONTACT", Value="hello@jofolio.site")
    add(product, "Property", Id="ARPPRODUCTICON", Value="PilingualIcon")
    location = add(product, "Property", Id="INSTALLFOLDER")
    add(location, "RegistrySearch", Id="PreviousInstallDirectory", Root="HKCU",
        Key=f"Software\\Pilingual\\Installer\\{name}", Name="InstallDirectory", Type="raw", Win64="yes")
    add(product, "Icon", Id="PilingualIcon", SourceFile=str(icon))
    windows_build = add(product, "Property", Id="WINDOWSBUILD")
    add(windows_build, "RegistrySearch", Id="WindowsBuildNumber", Root="HKLM",
        Key="SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion",
        Name="CurrentBuildNumber", Type="raw", Win64="yes")
    add(product, "Condition", Message="Pilingual requires 64-bit Windows 10 or later.").text = (
        "Installed OR (VersionNT64 AND WINDOWSBUILD >= 10240)")
    target = add(product, "Directory", Id="TARGETDIR", Name="SourceDir")
    local = add(target, "Directory", Id="LocalAppDataFolder")
    programs = add(local, "Directory", Id="Programs", Name="Programs")
    install = add(programs, "Directory", Id="INSTALLFOLDER", Name=name)
    menu = add(target, "Directory", Id="ProgramMenuFolder")
    start_menu = add(menu, "Directory", Id="PilingualMenu", Name=name)
    desktop = add(target, "Directory", Id="DesktopFolder")
    feature = add(product, "Feature", Id="PilingualApp", Title=name, Level="1")
    directories = {Path("."): install}
    for file in sorted(bundle.rglob("*")):
        if not file.is_file():
            continue
        relative = file.relative_to(bundle)
        parent = Path(".")
        for part in relative.parent.parts:
            child = parent / part
            if child not in directories:
                identifier = "dir" + hashlib.sha256(str(child).encode()).hexdigest()[:24]
                directories[child] = add(directories[parent], "Directory", Id=identifier, Name=part)
            parent = child
        identifier = "file" + hashlib.sha256(str(relative).encode()).hexdigest()[:24]
        component = add(directories[relative.parent], "Component", Id=identifier, Guid=str(
            uuid5(NAMESPACE_URL, upgrade_code + "/" + relative.as_posix())), Win64="yes")
        add(component, "File", Id=identifier, Source=str(file), Name=file.name)
        add(component, "RegistryValue", Root="HKCU", Key=f"Software\\Pilingual\\Installer\\{name}",
            Name=identifier, Type="integer", Value="1", KeyPath="yes")
        add(feature, "ComponentRef", Id=identifier)
    for relative, directory in directories.items():
        identifier = "folder" + hashlib.sha256(str(relative).encode()).hexdigest()[:24]
        component = add(directory, "Component", Id=identifier, Guid=str(
            uuid5(NAMESPACE_URL, upgrade_code + "/folder/" + relative.as_posix())), Win64="yes")
        add(component, "RemoveFolder", Id="remove" + identifier, On="uninstall")
        if relative == Path("."):
            add(component, "RemoveFolder", Id="RemoveProgramsFolder", Directory="Programs", On="uninstall")
            add(component, "RegistryValue", Root="HKCU", Key=f"Software\\Pilingual\\Installer\\{name}",
                Name="InstallDirectory", Type="string", Value="[INSTALLFOLDER]")
        add(component, "RegistryValue", Root="HKCU", Key=f"Software\\Pilingual\\Installer\\{name}",
            Name=identifier, Type="integer", Value="1", KeyPath="yes")
        add(feature, "ComponentRef", Id=identifier)
    for directory, suffix in ((start_menu, "Start"), (desktop, "Desktop")):
        component = add(directory, "Component", Id="Shortcut" + suffix, Guid=str(
            uuid5(NAMESPACE_URL, upgrade_code + "/shortcut/" + suffix)), Win64="yes")
        add(component, "Shortcut", Id="Open" + suffix, Name=name, Target=f"[INSTALLFOLDER]{bundle.name}.exe",
            WorkingDirectory="INSTALLFOLDER", Icon="PilingualIcon")
        add(component, "RegistryValue", Root="HKCU", Key=f"Software\\Pilingual\\Installer\\{name}",
            Name="Shortcut" + suffix, Type="integer", Value="1", KeyPath="yes")
        if suffix == "Start":
            add(component, "RemoveFolder", Id="RemoveMenu", On="uninstall")
        add(feature, "ComponentRef", Id="Shortcut" + suffix)
    add(product, "Property", Id="WIXUI_INSTALLDIR", Value="INSTALLFOLDER")
    add(product, "UIRef", Id="WixUI_InstallDir")
    add(product, "WixVariable", Id="WixUILicenseRtf", Value=str(work / "agreement.rtf"))
    policy = (work / "notices/user-agreement.txt").read_text(encoding="utf-8")
    # RTF carries the full agreement in the native Windows Installer wizard.
    rtf = "".join("\\u" + str(ord(char) if ord(char) < 32768 else ord(char) - 65536) + "?"
                  if ord(char) > 127 else "\\" + char if char in "\\{}" else "\\par\n"
                  if char == "\n" else char for char in policy)
    (work / "agreement.rtf").write_text("{\\rtf1\\ansi " + rtf + "}", encoding="ascii")
    source = work / "Pilingual.wxs"
    ET.ElementTree(root).write(source, encoding="utf-8", xml_declaration=True)
    subprocess.run([str(wix / "candle.exe"), "-nologo", "-arch", "x64", "-out",
                    str(work / "Pilingual.wixobj"), str(source)], check=True)
    output.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run([str(wix / "light.exe"), "-nologo", "-ext", str(wix / "WixUIExtension.dll"),
                    "-out", str(output), str(work / "Pilingual.wixobj")], check=True)
    digest = hashlib.sha256(output.read_bytes()).hexdigest()
    output.with_suffix(".msi.sha256").write_text(f"{digest}  {output.name}\n", encoding="utf-8")
    print(f"Installer ready: {output}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--service-url", required=True)
    parser.add_argument("--work-dir", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--wix-dir", type=Path, required=True)
    parser.add_argument("--version", default="1.0.0")
    parser.add_argument("--sandbox", action="store_true")
    parser.add_argument("--reuse-bundle", action="store_true")
    parser.add_argument("--starter-models", type=Path, help="Include the base recognizer and English–Mandarin models from this model cache.")
    args = parser.parse_args()
    url = urlsplit(args.service_url)
    if (sys.platform != "win32" or url.scheme != "https" or not url.hostname
            or url.path not in ("", "/") or url.query or url.fragment or url.username or url.password):
        parser.error("Build on Windows with an HTTPS service origin.")
    work = args.work_dir.resolve()
    name = "Pilingual Preview" if args.sandbox else "Pilingual"
    if args.reuse_bundle:
        bundle, icon = work / "bundle" / name, work / "pilingual.ico"
        bundled_config = json.loads((bundle / "_internal/customer-config.json").read_text(encoding="utf-8"))
        if bundled_config["serviceUrl"] != args.service_url.rstrip("/"):
            parser.error("The existing bundle points to a different service origin.")
    else:
        starter_models = args.starter_models.resolve() if args.starter_models else None
        bundle, icon = build_bundle(work, args.service_url.rstrip("/"), name, starter_models)
    if not (bundle / WINDOWS_VOICE_TABLE).is_file():
        parser.error("The bundle is missing the Windows Speech runtime. Install requirements-customer.txt and rebuild.")
    make_msi(bundle, icon, work, args.output.resolve(), args.version, args.sandbox, args.wix_dir.resolve())


if __name__ == "__main__":
    main()
