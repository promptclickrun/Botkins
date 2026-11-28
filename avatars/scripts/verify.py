"""Verify both a local build and its public HTTP representation, including all ZIP contents."""
import argparse
import json
import re
import sys
from html.parser import HTMLParser
from io import BytesIO
from pathlib import Path
from urllib.parse import urljoin
from urllib.request import Request, urlopen
from urllib.error import HTTPError
from zipfile import ZipFile
from build import ROOT, digest, open_head, require


class Storefront(HTMLParser):
    def __init__(self):
        super().__init__()
        self.downloads = []
        self.images = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "a" and "download" in attrs:
            self.downloads.append(attrs["href"])
        if tag == "img":
            self.images.append(attrs["src"])


def verify(read):
    def asset(ref):
        path = ref["url"]
        require(re.fullmatch(r"/(assets|downloads)/[0-9a-f]{64}/[a-z0-9-]+\.(json|webp|zip)", path)
                and path.split("/")[2] == ref["sha256"], "Invalid asset URL")
        data = read(path, ref["contentType"])
        require(ref["sha256"] == digest(data) and ref["bytes"] == len(data), "Invalid public asset: " + path)
        return data

    page = Storefront()
    page.feed(read("/", "text/html").decode("utf-8"))
    catalog = json.loads(read("/v1/catalog.json", "application/json"))
    require(catalog["schemaVersion"] == 1, "Unsupported catalog")
    downloads, previews = [], set()
    for entry in catalog["collections"]:
        collection = json.loads(asset(entry["manifest"]))
        require((entry["id"], entry["version"], entry["count"]) ==
                (collection["id"], collection["version"], len(collection["heads"])), "Collection mismatch")
        downloads.append(entry["download"]["url"])
        with ZipFile(BytesIO(asset(entry["download"]))) as z:
            index = json.loads(z.read("collection.json"))
            require(index["id"] == collection["id"] and index["version"] == collection["version"],
                    "Collection ZIP metadata mismatch")
            require([h["id"] for h in index["heads"]] == [h["id"] for h in collection["heads"]],
                    "Collection ZIP index mismatch")
            require(sorted(z.namelist()) == sorted(["collection.json"] + [h["id"] + ".zip" for h in index["heads"]]),
                    "Unexpected collection ZIP files")
            for item, head in zip(index["heads"], collection["heads"]):
                preview = asset(head["preview"])
                manifest = json.loads(asset(head["manifest"]))
                data = asset(head["download"])
                blob = head["download"]["sha256"]
                internal, image = open_head(data, head["id"], blob)
                require(item == {"id": head["id"], "file": head["id"] + ".zip", "sha256": blob}
                        and z.read(item["file"]) == data, "Collection and single downloads differ")
                require(manifest == {**internal, "package": head["download"], "thumbnail": head["preview"]}
                        and image == preview, "Incorrect installed art")
                with ZipFile(BytesIO(data)) as single:
                    for name in (internal["vector"], internal["original"], *internal["layers"].values()):
                        info = internal["files"][name]
                        basename = name.rsplit("/", 1)[-1]
                        raw = read("/assets/" + info["sha256"] + "/" + basename,
                                   "image/svg+xml" if name.endswith(".svg") else "image/webp")
                        require(raw == single.read(name), "Client asset differs from its ZIP: " + name)
                downloads.append(head["download"]["url"])
                previews.add(head["preview"]["url"])
    require(sorted(page.downloads) == sorted(downloads) and set(page.images) == previews, "Storefront link mismatch")
    return len(downloads) - len(catalog["collections"])


def check_live(origin):
    def fetch(path, mime):
        with urlopen(Request(urljoin(origin, path), headers={"Accept-Encoding": "identity"}), timeout=30) as response:
            require(response.status == 200 and response.headers.get_content_type() == mime, "Bad response: " + path)
            require(response.headers.get("Access-Control-Allow-Origin") == "*", "Missing CORS")
            if path.startswith(("/downloads/", "/assets/")):
                require("immutable" in response.headers.get("Cache-Control", ""), "Missing immutable policy")
            if path.startswith("/downloads/"):
                require("attachment" in response.headers.get("Content-Disposition", ""), "Missing attachment header")
            if path == "/v1/catalog.json":
                etag = response.headers["ETag"]
                require(etag and "max-age=300" in response.headers.get("Cache-Control", ""), "Catalog cache policy")
                try:
                    urlopen(Request(urljoin(origin, path), headers={"If-None-Match": etag}), timeout=30).close()
                except HTTPError as error:
                    require(error.code == 304, "Unexpected revalidation response")
                else:
                    raise ValueError("Catalog did not revalidate")
            return response.read()
    return verify(fetch)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--origin", help="Verify the deployed HTTPS catalog")
    args = p.parse_args()
    count = check_live(args.origin) if args.origin else verify(
        lambda path, mime: (ROOT / "dist" / (path.strip("/") or "index.html")).read_bytes())
    print(f"Verified {count} individual faces, their previews, manifests, and complete collection downloads.")
