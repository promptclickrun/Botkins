"""Check the generated release project before an opted-in archive or upload."""
import json
import os
from pathlib import Path
import plistlib
import ssl
import subprocess
import sys
from xml.etree import ElementTree


def require(ok, field):
    if not ok:
        sys.exit("Refusing to build with a mismatched update " + field)


platform = sys.argv[1]
channel = os.environ["BOTKINS_OTA_CHANNEL"]
require(platform in ("ios", "android") and channel in ("beta", "production"), "target")
baseline = json.loads(Path(f".expo/{platform}-{channel}.json").read_text())
require(baseline["platform"] == platform and baseline["channel"] == channel, "baseline")
expected = f"botkins-{platform}-{channel}-{baseline['fingerprint']}"
if platform == "ios":
    subprocess.run(["node", "ota/native.mjs", "ios", "--verify"], check=True)
    config = plistlib.loads(Path("ios/Botkins/Supporting/Expo.plist").read_bytes())
    require(config["EXUpdatesEnabled"] is True and config.get("EXUpdatesHasEmbeddedUpdate", True) is True, "fallback")
    require(config["EXUpdatesCheckOnLaunch"] == "ALWAYS" and config["EXUpdatesLaunchWaitMs"] == 0, "launch policy")
    require(not config.get("EXUpdatesConfigCodeSigningAllowUnsignedManifests") and
            not config.get("EXUpdatesDisableAntiBrickingMeasures"), "safety policy")
    runtime = config["EXUpdatesRuntimeVersion"]
    url = config["EXUpdatesURL"]
    headers = config["EXUpdatesRequestHeaders"]
    certificate = config["EXUpdatesCodeSigningCertificate"]
    metadata = config["EXUpdatesCodeSigningMetadata"]
else:
    root = Path("android/app/src/main")
    prefix = "{http://schemas.android.com/apk/res/android}"
    manifest = ElementTree.parse(root / "AndroidManifest.xml")
    config = {
        node.get(prefix + "name").split(".")[-1]: node.get(prefix + "value")
        for node in manifest.findall("./application/meta-data")
        if node.get(prefix + "name", "").startswith("expo.modules.updates.")
    }
    require(config["ENABLED"] == "true" and config.get("HAS_EMBEDDED_UPDATE", "true") == "true", "fallback")
    require(config["EXPO_UPDATES_CHECK_ON_LAUNCH"] == "ALWAYS" and config["EXPO_UPDATES_LAUNCH_WAIT_MS"] == "0", "launch policy")
    require(config.get("CODE_SIGNING_ALLOW_UNSIGNED_MANIFESTS", "false") == "false" and
            config.get("DISABLE_ANTI_BRICKING_MEASURES", "false") == "false", "safety policy")
    require(config["EXPO_RUNTIME_VERSION"] == "@string/expo_runtime_version", "runtime reference")
    strings = ElementTree.parse(root / "res/values/strings.xml")
    runtime = strings.findtext("./string[@name='expo_runtime_version']")
    url = config["EXPO_UPDATE_URL"]
    headers = json.loads(config["UPDATES_CONFIGURATION_REQUEST_HEADERS_KEY"])
    certificate = config["CODE_SIGNING_CERTIFICATE"]
    metadata = json.loads(config["CODE_SIGNING_METADATA"])

require(runtime == expected == os.environ["BOTKINS_OTA_RUNTIME"], "runtime")
require(url == "https://updates.botkins.app/manifest", "server")
require(headers == {"expo-channel-name": channel}, "channel")
require(metadata == {"keyid": "main", "alg": "rsa-v1_5-sha256"}, "signature policy")
require(ssl.PEM_cert_to_DER_cert(certificate) == ssl.PEM_cert_to_DER_cert(Path("ota/certificate.crt").read_text()), "certificate")
print(f"Verified {platform} {channel} update configuration and certificate")
