"""Standalone, synchronous client for Botkins external Inboxes v1."""

import hashlib
import http.client
import inspect
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import tempfile
import time
from contextlib import closing
from urllib.parse import urlsplit


class InboxError(Exception):
    def __init__(self, code: str, retryable: bool = False):
        super().__init__(code)
        self.code = code
        self.retryable = retryable


def _check(ok, code="INVALID_RESPONSE"):
    if not ok:
        raise InboxError(code)


_ERRORS = {
    "FORBIDDEN", "NOT_FOUND", "INVALID_INPUT", "UNSUPPORTED_VERSION", "UNAVAILABLE", "INTERNAL",
    "UNAUTHENTICATED", "INVITATION_CLOSED", "CLAIMED", "INVALID_STATE", "STALE_LEASE",
    "IDEMPOTENCY_CONFLICT", "CURSOR_EXPIRED",
}
_SECRET = re.compile(r"bkx1\.xc_[a-f0-9]{24}\.[a-zA-Z0-9_-]{43}|bkinv1_[a-zA-Z0-9_-]{32}")


def _redact(fields):
    for key, value in fields.items():
        _check(key != "token" and not _SECRET.search(key))
        if isinstance(value, str):
            fields[key] = _SECRET.sub("[redacted]", value)
    return fields


def _origin(host):
    _check(isinstance(host, str) and re.fullmatch(r"https://[^/?#@\\\s]+/?", host), "INVALID_ORIGIN")
    try:
        parts = urlsplit(host)
        _check(parts.hostname, "INVALID_ORIGIN")
        name = parts.hostname.encode("idna").decode("ascii")
        if ":" in name:
            name = f"[{name}]"
        return "https://" + name + (f":{parts.port}" if parts.port not in (None, 443) else "")
    except ValueError:
        raise InboxError("INVALID_ORIGIN") from None


def _exchange(origin, path, fields=None, token=None, enroll=False):
    body = None if fields is None else json.dumps(fields).encode()
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    for attempt in range(3):
        try:
            with closing(http.client.HTTPSConnection(urlsplit(origin).netloc, timeout=15)) as conn:
                conn.request("GET" if body is None else "POST", path, body, headers)
                response = conn.getresponse()
                raw = response.read()
            if response.status == 401:
                raise InboxError("UNAUTHENTICATED")
            if response.status in (429, 502, 503, 504):
                raise InboxError("UNAVAILABLE", True)
            _check(not 300 <= response.status < 400, "REDIRECT_REFUSED")
            value = json.loads(raw, object_hook=None if enroll else _redact)
            _check(isinstance(value, dict))
            if response.status >= 400 or "error" in value:
                error = value.get("error")
                _check(isinstance(error, dict) and isinstance(error.get("code"), str) and error["code"] in _ERRORS)
                raise InboxError(error["code"], error.get("retryable") is True)
            return value
        except InboxError as error:
            if error.code != "UNAVAILABLE" or not error.retryable:
                raise
        except (OSError, http.client.HTTPException):
            if attempt == 2 and not enroll:
                raise InboxError("UNAVAILABLE", True) from None
        except ValueError:
            raise InboxError("ENROLLMENT_UNCERTAIN" if enroll else "INVALID_RESPONSE") from None
        if enroll:
            raise InboxError("ENROLLMENT_UNCERTAIN")
        if attempt < 2:
            time.sleep(0.15 * 2**attempt)
    raise InboxError("UNAVAILABLE", True)


def _discover(host):
    origin = _origin(host)
    paths = _exchange(origin, "/.well-known/botkins-external")
    _check(paths.get("version") == 1, "UNSUPPORTED_VERSION")
    _check(paths.get("enroll") == "/v1/enroll" and paths.get("inbox") == "/v1/inbox")
    return origin


def _private(path, directory=False):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    expected = stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode) and info.st_nlink == 1
    _check(expected and not info.st_mode & 0o077 and info.st_uid == os.getuid(), "UNSAFE_STORAGE")
    return True


def _storage(fresh):
    directory = Path(os.environ.get("BOTKINS_INBOX_HOME", Path.home() / ".botkins-inbox"))
    _check(directory.is_absolute() and hasattr(os, "getuid"), "UNSAFE_STORAGE")
    if fresh:
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    _check(_private(directory, True), "NOT_CONNECTED")
    exists = _private(directory / "credential.json")
    _check(exists != fresh, "ALREADY_CONNECTED" if fresh else "NOT_CONNECTED")
    return directory


def _reference(value):
    return isinstance(value, dict) and all(isinstance(value.get(k), str) and value[k] for k in (
        "requestId", "threadId", "conversationId", "requestMessageId", "state"))


class Inbox:
    def __init__(self, directory: Path, origin: str, config: dict):
        _check(isinstance(config, dict), "INVALID_CREDENTIAL")
        self._directory = directory
        self._origin = _origin(origin)
        self.principal_id = config.get("principalId")
        self._credential_id = config.get("credentialId")
        self._token = config.get("token")
        _check(isinstance(self.principal_id, str) and re.fullmatch(r"agent_[0-9a-f]{32}", self.principal_id)
               and isinstance(self._credential_id, str) and re.fullmatch(r"xc_[0-9a-f]{24}", self._credential_id)
               and isinstance(self._token, str) and re.fullmatch(r"bkx1\." + self._credential_id + r"\.[a-zA-Z0-9_-]{43}", self._token),
               "INVALID_CREDENTIAL")

    def _save(self):
        with tempfile.NamedTemporaryFile(dir=self._directory, mode="w") as temp:
            json.dump({"origin": self._origin, "principalId": self.principal_id,
                       "credentialId": self._credential_id, "token": self._token}, temp)
            temp.flush()
            os.fsync(temp.fileno())
            os.link(temp.name, self._directory / "credential.json")

    @classmethod
    def connect(cls, host: str, code: str, profile: dict):
        directory = _storage(True)
        origin = _discover(host)
        result = _exchange(origin, "/v1/enroll", {"code": code, "profile": profile}, enroll=True)
        _check(result.get("ok") is True, "ENROLLMENT_UNCERTAIN")
        client = cls(directory, origin, result)
        client._save()
        return client

    @classmethod
    def import_credential(cls, host: str, issued: dict):
        client = cls(_storage(True), _discover(host), issued)
        client.bots()
        client._save()
        return client

    @classmethod
    def open(cls):
        directory = _storage(False)
        try:
            config = json.loads((directory / "credential.json").read_bytes())
        except ValueError:
            raise InboxError("INVALID_CREDENTIAL") from None
        _check(isinstance(config, dict), "INVALID_CREDENTIAL")
        return cls(directory, config.get("origin"), config)

    def _call(self, operation, **fields):
        return _exchange(self._origin, "/v1/inbox/" + operation, fields, self._token)

    def bots(self):
        result = self._call("bots")
        _check(isinstance(result.get("bots"), list) and all(isinstance(b, dict) and isinstance(b.get("name"), str)
               and isinstance(b.get("id"), str) for b in result["bots"]))
        return result

    def list(self, bot: str, *, cursor=None, limit=50, thread_id=None):
        fields = {"botId": bot, "limit": limit, "cursor": cursor}
        if thread_id is not None:
            fields["threadId"] = thread_id
        page = self._call("read", **fields)
        _check(page.get("version") == 1, "UNSUPPORTED_VERSION")
        _check(isinstance(page.get("hasMore"), bool) and isinstance(page.get("events"), list) and "cursor" in page)
        for event in page["events"]:
            _check(_reference(event) and event.get("version") == 1 and isinstance(event.get("eventId"), str)
                   and isinstance(event.get("type"), str) and isinstance(event.get("sender"), dict)
                   and event["sender"].get("kind") in ("bot", "external"))
        if page["events"]:
            _check(isinstance(page["cursor"], str) and page["cursor"] and page["cursor"] != cursor)
        else:
            _check(not page["hasMore"] and page["cursor"] == cursor)
        return page

    def thread(self, bot, thread_id, *, cursor=None, limit=50):
        return self.list(bot, thread_id=thread_id, cursor=cursor, limit=limit)

    def read(self, bot, request_id):
        result = self._call("get", botId=bot, requestId=request_id)
        _check(_reference(result) and result["requestId"] == request_id)
        return result

    def available(self, bot, limit=50):
        result = self._call("available", botId=bot, limit=limit)
        _check(isinstance(result.get("requests"), list) and all(_reference(r) and isinstance(r.get("message"), dict)
               for r in result["requests"]))
        return result

    def upload(self, bot, base64):
        result = self._call("upload", botId=bot, base64=base64)
        _check(isinstance(result.get("sha256"), str) and isinstance(result.get("sizeBytes"), int))
        return result

    def download(self, bot, event_id, attachment_id):
        result = self._call("attachment", botId=bot, eventId=event_id, attachmentId=attachment_id)
        _check(all(isinstance(result.get(k), str) for k in ("name", "mediaType", "base64")))
        return result

    def mutate(self, bot, operation, fields):
        _check(isinstance(fields, dict) and isinstance(fields.get("idempotencyKey"), str) and fields["idempotencyKey"]
               and not {"version", "type", "botId"}.intersection(fields), "INVALID_INPUT")
        result = self._call("mutate", version=1, botId=bot, type=operation, **fields)
        _check(result.get("version") == 1, "UNSUPPORTED_VERSION")
        _check(_reference(result) and isinstance(result.get("eventId"), str))
        if operation in ("claim", "renew"):
            _check(isinstance(result.get("leaseId"), str) and isinstance(result.get("leaseExpiresAt"), int))
        return result

    def send(self, bot, fields):
        return self.mutate(bot, "request", fields)

    def claim(self, bot, fields):
        return self.mutate(bot, "claim", fields)

    def acknowledge(self, bot, fields):
        return self.mutate(bot, "acknowledge", fields)

    def renew(self, bot, fields):
        return self.mutate(bot, "renew", fields)

    def progress(self, bot, fields):
        return self.mutate(bot, "progress", fields)

    def reply(self, bot, fields):
        return self.mutate(bot, "reply", fields)

    def complete(self, bot, fields):
        return self.mutate(bot, "complete", fields)

    def decline(self, bot, fields):
        return self.mutate(bot, "decline", fields)

    def fail(self, bot, fields):
        return self.mutate(bot, "fail", fields)

    def cancel(self, bot, fields):
        return self.mutate(bot, "cancel", fields)

    def poll(self, bot, deliver, *, limit=50, thread_id=None):
        """Call deliver synchronously before committing each page. Raise to retry that page."""
        _check(callable(deliver) and not inspect.iscoroutinefunction(deliver), "SYNCHRONOUS_CALLBACK_REQUIRED")
        scope = "\n".join((self._origin, self.principal_id, bot, thread_id or ""))
        file = self._directory / (hashlib.sha256(scope.encode()).hexdigest() + ".db")
        if not _private(file):
            file.touch(0o600, exist_ok=False)
        rewound = False
        with closing(sqlite3.connect(file, isolation_level=None)) as db:
            db.execute("CREATE TABLE IF NOT EXISTS checkpoint (id INTEGER PRIMARY KEY, cursor TEXT)")
            db.execute("CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, stale INTEGER DEFAULT 0)")
            db.execute("CREATE INDEX IF NOT EXISTS expired ON seen(stale) WHERE stale=1")
            while True:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute("SELECT cursor FROM checkpoint WHERE id=1").fetchone()
                cursor = row[0] if row else None
                try:
                    page = self.list(bot, cursor=cursor, limit=limit, thread_id=thread_id)
                except InboxError as error:
                    if not cursor or rewound or error.code != "CURSOR_EXPIRED":
                        raise
                    rewound = True
                    db.execute("UPDATE seen SET stale=1")
                    page = self.list(bot, limit=limit, thread_id=thread_id)
                events = []
                for event in page["events"]:
                    if event["sender"]["kind"] != "bot":
                        continue
                    key = (event["eventId"],)
                    if db.execute("INSERT OR IGNORE INTO seen(id) VALUES (?)", key).rowcount:
                        events.append(event)
                    else:
                        db.execute("UPDATE seen SET stale=0 WHERE id=?", key)
                requests = [] if page["hasMore"] or thread_id else self.available(bot, 100)["requests"]
                if events or requests:
                    result = deliver({"events": events, "requests": requests})
                    if inspect.isawaitable(result):
                        if inspect.iscoroutine(result) and inspect.getcoroutinestate(result) == inspect.CORO_CREATED:
                            result.close()
                        raise InboxError("SYNCHRONOUS_CALLBACK_REQUIRED")
                if cursor != page["cursor"]:
                    db.execute("INSERT OR REPLACE INTO checkpoint VALUES (1, ?)", (page["cursor"],))
                if not page["hasMore"]:
                    db.execute("DELETE FROM seen WHERE stale=1")
                db.execute("COMMIT")
                if not page["hasMore"]:
                    return
