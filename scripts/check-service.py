#!/usr/bin/env python3
"""Read-only smoke checks for the deployed Manmanmai application."""

import datetime
import json
from pathlib import Path
import re
import sys
import time
import urllib.error
import urllib.request


SITE_URL = "https://xdy1130.github.io/manmanmai/"
REQUEST_TIMEOUT = 10
RETRY_DELAYS = (2, 5)
RETRY_STATUSES = {408, 429, 500, 502, 503, 504, *range(520, 531)}


def public_configuration(source):
    project = re.search(
        r"const\s+SUPABASE_PROJECT_URL\s*=\s*['\"](https://[a-z0-9]+\.supabase\.co)['\"]",
        source,
    )
    key = re.search(
        r"const\s+SUPABASE_PUBLISHABLE_KEY\s*=\s*['\"](sb_publishable_[A-Za-z0-9_-]+)['\"]",
        source,
    )
    if not project or not key:
        raise ValueError("Public client configuration is missing")
    return project.group(1), key.group(1)


def report(name, attempt, status, result):
    timestamp = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")
    print(
        f"{timestamp} check={name} attempt={attempt} http={status} result={result}",
        flush=True,
    )


def valid_response(response, kind):
    if kind == "database":
        return True
    # Read only a small public response. Neither body nor headers are logged.
    body = response.read(4096)
    if kind == "site":
        return b"<title>" in body and "慢慢买".encode("utf-8") in body
    try:
        return json.loads(body).get("name") == "GoTrue"
    except (ValueError, AttributeError):
        return False


def check_endpoint(name, url, method, headers):
    for attempt in range(len(RETRY_DELAYS) + 1):
        request = urllib.request.Request(url, method=method, headers=headers)
        retry = False
        status = "none"
        result = "network-error"
        try:
            with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT) as response:
                status = response.status
                if status in (200, 206) and valid_response(response, name):
                    report(name, attempt + 1, status, "ok")
                    return True
                result = "unexpected-response"
                retry = status in RETRY_STATUSES
        except urllib.error.HTTPError as error:
            status = error.code
            result = "http-error"
            retry = status in RETRY_STATUSES
            error.close()
        except (urllib.error.URLError, TimeoutError, OSError):
            retry = True
        report(name, attempt + 1, status, result)
        if not retry or attempt == len(RETRY_DELAYS):
            return False
        time.sleep(RETRY_DELAYS[attempt])
    return False


def main():
    try:
        source = (Path(__file__).resolve().parents[1] / "index.html").read_text(
            encoding="utf-8"
        )
        project, key = public_configuration(source)
    except (OSError, ValueError):
        report("configuration", 1, "none", "unavailable")
        return 1

    public_headers = {"User-Agent": "manmanmai-service-smoke-check"}
    backend_headers = {**public_headers, "apikey": key}
    checks = (
        ("site", SITE_URL, "GET", public_headers),
        ("auth", project + "/auth/v1/health", "GET", backend_headers),
        (
            "database",
            project + "/rest/v1/app_state?select=id&limit=0",
            "HEAD",
            backend_headers,
        ),
    )
    results = [check_endpoint(*check) for check in checks]
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
