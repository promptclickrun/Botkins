// A stand-in for GitHub on the test machine, for .github/workflows/move-from-0.18.2.yml.
//
//   node fake-github.mjs <folder> <cert.pem> <key.pem> <log file> <port>
//
// The machine's /etc/hosts sends github.com and api.github.com here (setup.sh), so the programs of
// 0.18.2 ask this where they ask GitHub, with their own addresses. The certificate is made for the
// run and is in the machine's store.
//
//   <folder>/v<version>/<file>   the files of a release
//   <folder>/releases.json       what is published now: [{ "version": "0.18.3", "prerelease": true }, ...]
//                                Read again for every request, so a test can publish and promote.
//
// The latest release is the highest one that is no prerelease, as on GitHub. What is asked about
// this project is answered here; anything else on GitHub (the engine of the bots' harness, say)
// is passed on to the real one.
import { appendFileSync, createReadStream, readFileSync, statSync } from "node:fs";
import { Resolver } from "node:dns/promises";
import { createServer, request as onward } from "node:https";
import { join } from "node:path";

const [folder, cert, key, log, port] = process.argv.slice(2);
if (!port) throw new Error("node fake-github.mjs <folder> <cert.pem> <key.pem> <log file> <port>");

const REPO = "/promptclickrun/Botkins";
const API = "/repos/promptclickrun/Botkins";
const HOME = "https://github.com" + REPO;

const published = () => JSON.parse(readFileSync(join(folder, "releases.json"), "utf8"));
/** 1 when a is the later version. A preview, "1.2.3-preview.1", comes before the release of its number. */
const order = (a, b) => {
  const parts = (version) => {
    const [core, preview] = version.split("-preview.");
    return [...core.split(".").map(Number), preview === undefined ? Infinity : Number(preview)];
  };
  const [x, y] = [parts(a), parts(b)];
  const at = x.findIndex((part, i) => part !== y[i]);
  return at < 0 ? 0 : x[at] > y[at] ? 1 : -1;
};
const newestFirst = () => published().sort((a, b) => order(b.version, a.version));
const latest = () => newestFirst().find((release) => !release.prerelease);
const find = (version) => published().find((release) => release.version === version);
const fileOf = (version, name) => {
  if (!find(version) || !/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(name)) return null;
  const path = join(folder, "v" + version, name);
  try {
    const stat = statSync(path);
    return stat.isFile() ? { path, size: stat.size } : null;
  } catch {
    return null;
  }
};
const names = (version) => {
  try {
    return readFileSync(join(folder, "v" + version, "SHA256SUMS"), "utf8").split("\n").filter(Boolean).map((line) => line.slice(66)).concat(["SHA256SUMS", "SHA256SUMS.asc"]);
  } catch {
    return [];
  }
};
const asApi = (release) => ({
  tag_name: "v" + release.version,
  name: "Botkins " + release.version,
  draft: false,
  prerelease: release.prerelease,
  html_url: HOME + "/releases/tag/v" + release.version,
  assets: names(release.version).map((name) => ({ name, browser_download_url: HOME + "/releases/download/v" + release.version + "/" + name })),
});
const feed = () =>
  '<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom">\n<title>Release notes from Botkins</title>\n' +
  newestFirst().map((release) => '<entry><id>tag:github.com,2008:Repository/1/v' + release.version + '</id><link rel="alternate" type="text/html" href="' + HOME + "/releases/tag/v" + release.version + '"/><title>Botkins ' + release.version + "</title></entry>\n").join("") +
  "</feed>\n";

const resolver = new Resolver();
resolver.setServers(["1.1.1.1", "8.8.8.8"]);
/** The real GitHub, asked by its address: /etc/hosts says this computer. */
async function passOn(incoming, response, host) {
  const [address] = await resolver.resolve4(host);
  const out = onward({ host: address, servername: host, port: 443, method: incoming.method, path: incoming.url, headers: { ...incoming.headers, host } }, (answer) => {
    response.writeHead(answer.statusCode, answer.headers);
    answer.pipe(response);
  });
  out.on("error", () => response.destroy());
  incoming.pipe(out);
}

createServer({ cert: readFileSync(cert), key: readFileSync(key) }, (request, response) => {
  const host = String(request.headers.host ?? "").replace(/:\d+$/, "");
  const url = new URL(request.url, "https://" + host);
  const path = url.pathname;
  response.on("finish", () => appendFileSync(log, new Date().toISOString() + " " + request.method + " " + host + request.url + " " + response.statusCode + "\n"));
  const send = (status, body = "", type = "text/plain", more = {}) => {
    response.writeHead(status, { "Content-Type": type, "Content-Length": Buffer.byteLength(body), ...more });
    response.end(request.method === "HEAD" ? undefined : body);
  };
  const to = (location) => send(302, "", "text/plain", { Location: location });
  const missing = () => send(404, "Not Found");
  const reading = ["GET", "HEAD"].includes(request.method);
  try {
    if (host === "api.github.com" && path.toLowerCase().startsWith(API.toLowerCase() + "/releases")) {
      const rest = path.slice((API + "/releases").length);
      if (!reading) return missing();
      if (rest === "") return send(200, JSON.stringify(newestFirst().map(asApi)), "application/json");
      if (rest === "/latest") return latest() ? send(200, JSON.stringify(asApi(latest())), "application/json") : missing();
      const tag = /^\/tags\/v(\d+\.\d+\.\d+(?:-preview\.\d+)?)$/.exec(rest);
      return tag && find(tag[1]) ? send(200, JSON.stringify(asApi(find(tag[1]))), "application/json") : missing();
    }
    const asset = /^\/_assets\/v(\d+\.\d+\.\d+(?:-preview\.\d+)?)\/([^/]+)$/.exec(path);
    if (host === "github.com" && asset) {
      const file = reading && fileOf(asset[1], asset[2]);
      if (!file) return missing();
      response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": file.size });
      return request.method === "HEAD" ? response.end() : createReadStream(file.path).pipe(response);
    }
    if (host === "github.com" && (path === REPO || path.startsWith(REPO + "/"))) {
      const rest = path.slice(REPO.length);
      if (!reading) return missing();
      if (rest === "/releases.atom") return send(200, feed(), "application/atom+xml");
      if (rest === "/releases/latest") return latest() ? to(HOME + "/releases/tag/v" + latest().version) : missing();
      const download = /^\/releases\/latest\/download\/([^/]+)$/.exec(rest);
      if (download) return latest() ? to(HOME + "/releases/download/v" + latest().version + "/" + download[1]) : missing();
      const file = /^\/releases\/download\/v(\d+\.\d+\.\d+(?:-preview\.\d+)?)\/([^/]+)$/.exec(rest);
      if (file) return fileOf(file[1], file[2]) ? to("https://github.com/_assets/v" + file[1] + "/" + file[2]) : missing();
      const tag = /^\/releases\/tag\/v(\d+\.\d+\.\d+(?:-preview\.\d+)?)$/.exec(rest);
      return tag && find(tag[1]) ? send(200, "<!DOCTYPE html><title>Botkins " + tag[1] + "</title>", "text/html") : missing();
    }
    return void passOn(request, response, host).catch(() => response.destroy());
  } catch (error) {
    send(500, String(error.message));
  }
}).listen(Number(port), "::", () => console.log("The stand-in GitHub listens on " + port + "."));
