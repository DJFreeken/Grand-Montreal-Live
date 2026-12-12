#!/usr/bin/env python3
"""
Grand Montréal Live — Lightweight local server (gzip + LAN Wi-Fi support).
Zero external dependencies (Python 3 standard library only).
"""

import gzip
import http.server
import json
import mimetypes
import os
import socketserver
import sys
import time
import urllib.parse

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
PUBLIC_DIR = os.path.join(BASE_DIR, "public")
PORT = int(os.environ.get("PORT", "8770"))

COMPRESSIBLE_EXTS = {".json", ".js", ".css", ".html", ".svg"}
# In-memory gzip cache for large JSON data files so reloads are instant
GZIP_CACHE = {}


class RegionalHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=PUBLIC_DIR, **kwargs)

    def log_message(self, format, *args):
        try:
            sys.stderr.write(f"[MTL] {self.address_string()} - {format % args}\n")
            sys.stderr.flush()
        except Exception:
            pass

    def _send_json(self, code: int, payload: dict):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/api/health":
            self._send_json(200, {"ok": True, "time": int(time.time())})
            return

        rel = parsed.path.lstrip("/") or "index.html"
        full_path = os.path.normpath(os.path.join(PUBLIC_DIR, rel))
        if not full_path.startswith(PUBLIC_DIR) or not os.path.isfile(full_path):
            self.send_error(404, "Not found")
            return

        ext = os.path.splitext(full_path)[1].lower()
        if rel == "manifest.json":
            ctype = "application/manifest+json; charset=utf-8"
        else:
            ctype = mimetypes.guess_type(full_path)[0] or "application/octet-stream"
            if ext in (".html", ".css", ".js", ".json"):
                ctype += "; charset=utf-8"

        accept_enc = self.headers.get("Accept-Encoding", "")
        use_gzip = "gzip" in accept_enc and ext in COMPRESSIBLE_EXTS

        if use_gzip and rel.startswith("data/"):
            mtime = os.path.getmtime(full_path)
            cached = GZIP_CACHE.get(full_path)
            if cached and cached[0] == mtime:
                body = cached[1]
            else:
                with open(full_path, "rb") as f:
                    body = gzip.compress(f.read(), compresslevel=5)
                GZIP_CACHE[full_path] = (mtime, body)
        else:
            with open(full_path, "rb") as f:
                raw = f.read()
            if use_gzip and len(raw) > 1024:
                body = gzip.compress(raw, compresslevel=5)
            else:
                use_gzip = False
                body = raw

        self.send_response(200)
        self.send_header("Content-Type", ctype)
        if use_gzip:
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(body)))
        if rel.startswith("data/"):
            self.send_header("Cache-Control", "public, max-age=3600")
        else:
            self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)


class ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def main():
    os.makedirs(PUBLIC_DIR, exist_ok=True)
    server = ThreadingHTTPServer(("0.0.0.0", PORT), RegionalHandler)
    print(f"Grand Montreal Live running at http://0.0.0.0:{PORT}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
