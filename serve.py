#!/usr/bin/env python3
"""Local server for Paper Reading:
1. Serves static files with `Cache-Control: no-store` so edits show up on reload.
2. Persists reading state & files into `data/` (or `PAPER_READING_DATA_DIR`) for automatic Dropbox sync,
   strictly stripping API keys before writing `data/state.json`.
3. Proxies arXiv PDF downloads via `/api/arxiv/pdf?id=<arxivId>`.
"""
import hashlib
import json
import os
import re
import socket
import sys
import tempfile
import threading
import urllib.error
import urllib.parse
import urllib.request
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else int(os.environ.get('PORT', '8080'))
HOST = '127.0.0.1'

DATA_DIR = Path(os.environ.get('PAPER_READING_DATA_DIR') or ROOT_DIR / 'data').expanduser().resolve()

MAX_STATE_BYTES = 50 * 1024 * 1024   # 50 MB
MAX_ARXIV_BYTES = 150 * 1024 * 1024   # 150 MB
ALLOWED_BUCKETS = frozenset({'pdf', 'thumbs', 'texts', 'translations'})
KEY_RE = re.compile(r'^[A-Za-z0-9._-]+$')
ARXIV_NEW_RE = re.compile(r'^\d{4}\.\d{4,5}(v\d+)?$', re.ASCII)
ARXIV_OLD_RE = re.compile(r'^[a-zA-Z-]+/\d{7}(v\d+)?$', re.ASCII)
ARXIV_PDF_BASE = os.environ.get('PAPER_READING_ARXIV_PDF_BASE', 'https://arxiv.org/pdf').rstrip('/')
ARXIV_USER_AGENT = (
    'PaperReading/0.2 ('
    '+https://github.com/xhZhang824623/paper-reading-assistor)'
)

STATE_LOCK = threading.Lock()


def sanitize_state(data: dict) -> dict:
    """Force-clear API keys so secrets never reach disk / Dropbox."""
    if not isinstance(data, dict):
        raise ValueError('State body must be a JSON object')
    settings = data.get('settings')
    if isinstance(settings, dict):
        ai = settings.get('ai')
        if isinstance(ai, dict):
            if 'apiKey' in ai:
                ai['apiKey'] = ''
            providers = ai.get('providers')
            if isinstance(providers, (dict, list)):
                for prov in providers.values() if isinstance(providers, dict) else providers:
                    if isinstance(prov, dict) and 'apiKey' in prov:
                        prov['apiKey'] = ''
    return data


def state_payload(raw: bytes) -> bytes:
    state = sanitize_state(json.loads(raw.decode('utf-8')))
    return json.dumps(state, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode('utf-8')


def state_etag(raw: bytes) -> str:
    return '"' + hashlib.sha256(raw).hexdigest() + '"'


def atomic_write(target: Path, chunks) -> int:
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(target.parent), prefix='.upload-', suffix='.tmp')
    try:
        with os.fdopen(fd, 'wb') as f:
            for chunk in chunks:
                f.write(chunk)
            size = f.tell()
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_name, target)
        return size
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def sniff_bucket_content_type(bucket: str, data: bytes) -> str:
    if bucket == 'pdf':
        return 'application/pdf'
    if bucket in ('texts', 'translations'):
        return 'application/json; charset=utf-8'
    if bucket == 'thumbs':
        if data.startswith(b'\xff\xd8\xff'):
            return 'image/jpeg'
        if data.startswith(b'\x89PNG\r\n\x1a\n'):
            return 'image/png'
        if data.startswith(b'RIFF') and data[8:12] == b'WEBP':
            return 'image/webp'
    return 'application/octet-stream'


def parse_file_route(raw_path: str):
    """Validate `/api/storage/files/<bucket>/<key>`.
    Returns `(bucket, key, target_path)` or `(None, error_code, message)` on invalid input."""
    prefix = '/api/storage/files/'
    if raw_path == '/api/storage/files' or not raw_path.startswith(prefix):
        return None, 'invalid_path', 'Expected /api/storage/files/<bucket>/<key>'
    rest = raw_path[len(prefix):]
    parts = rest.split('/')
    if len(parts) != 2:
        return None, 'invalid_path', 'Invalid file path segments'
    bucket = urllib.parse.unquote(parts[0])
    key = urllib.parse.unquote(parts[1])
    if bucket not in ALLOWED_BUCKETS:
        return None, 'invalid_bucket', f'Unsupported bucket: {bucket}'
    if key == '.' or '..' in key or not KEY_RE.fullmatch(key):
        return None, 'invalid_key', 'Invalid file key'
    target = DATA_DIR / 'files' / bucket / key
    if target.is_symlink() or target.parent.is_symlink() or target.parent.parent.is_symlink():
        return None, 'invalid_key', 'Path traversal rejected'
    return (bucket, key, target), None, None


class _PayloadTooLargeError(Exception):
    pass


class _BadRequestError(Exception):
    pass


class Handler(SimpleHTTPRequestHandler):
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        '.mjs': 'text/javascript',
        '.js': 'text/javascript',
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT_DIR), **kwargs)

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        super().end_headers()

    def log_message(self, fmt, *args):
        pass

    def _send_bytes(self, status: int, body: bytes, content_type: str, extra_headers=None):
        try:
            self.send_response(status)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(body)))
            if extra_headers:
                for k, v in extra_headers.items():
                    self.send_header(k, v)
            self.end_headers()
            if self.command != 'HEAD':
                self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _send_json(self, status: int, obj: dict, extra_headers=None):
        payload = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self._send_bytes(status, payload, 'application/json; charset=utf-8', extra_headers)

    def _body_chunks(self, max_bytes=None):
        """Limit state requests before buffering, stream file uploads straight to disk."""
        chunked = self.headers.get('Transfer-Encoding', '').lower() == 'chunked'
        total = 0
        while True:
            try:
                if chunked:
                    size_line = self.rfile.readline(65536).split(b';', 1)[0]
                    length = int(size_line, 16)
                else:
                    length = int(self.headers.get('Content-Length', ''))
            except ValueError as exc:
                raise _BadRequestError('Missing or invalid body length') from exc
            if length < 0:
                raise _BadRequestError('Negative body length')
            if not length:
                return
            total += length
            if max_bytes is not None and total > max_bytes:
                raise _PayloadTooLargeError(f'Payload exceeds {max_bytes} bytes')
            while length:
                data = self.rfile.read(min(length, 1024 * 1024))
                if not data:
                    raise _BadRequestError('Incomplete request body')
                yield data
                length -= len(data)
            if not chunked:
                return
            if self.rfile.read(2) != b'\r\n':
                raise _BadRequestError('Missing chunk terminator')

    def _is_blocked_static_path(self, path: str) -> bool:
        try:
            target = Path(self.translate_path(path)).resolve()
        except (ValueError, OSError, RuntimeError):
            return True
        private = (ROOT_DIR / 'data', ROOT_DIR / '.git', DATA_DIR)
        return ROOT_DIR not in (target, *target.parents) or any(
            folder == target or folder in target.parents for folder in private
        )

    def do_HEAD(self):
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path.startswith('/api/'):
            self.do_GET()
            return
        if self._is_blocked_static_path(parsed.path):
            self._send_json(HTTPStatus.FORBIDDEN, {'ok': False, 'error': 'forbidden'})
            return
        try:
            super().do_HEAD()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path

        if path == '/api/storage/status':
            self._send_json(HTTPStatus.OK, {
                'ok': True,
                'mode': 'dropbox-local',
                'dataDir': 'data',  # Logical label. Do not expose an absolute filesystem path.
            })
            return

        if path == '/api/storage/state':
            state_path = DATA_DIR / 'state.json'
            try:
                with STATE_LOCK:
                    if state_path.is_symlink():
                        raise ValueError('Invalid state.json path')
                    raw = state_path.read_bytes()
                self._send_bytes(HTTPStatus.OK, state_payload(raw), 'application/json; charset=utf-8',
                                 {'ETag': state_etag(raw)})
            except FileNotFoundError:
                self._send_json(HTTPStatus.OK, {'empty': True})
            except (OSError, ValueError, RecursionError) as exc:
                self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {
                    'ok': False,
                    'error': 'corrupt_state',
                    'message': f'Failed to read state.json: {exc}',
                })
            return

        if path == '/api/storage/files' or path.startswith('/api/storage/files/'):
            info, err_code, err_msg = parse_file_route(path)
            if err_code:
                self._send_json(HTTPStatus.BAD_REQUEST, {'ok': False, 'error': err_code, 'message': err_msg})
                return
            bucket, _key, target = info
            try:
                with target.open('rb') as f:
                    mime = sniff_bucket_content_type(bucket, f.read(12))
                    f.seek(0)
                    self.send_response(HTTPStatus.OK)
                    self.send_header('Content-Type', mime)
                    self.send_header('Content-Length', str(os.fstat(f.fileno()).st_size))
                    self.end_headers()
                    if self.command != 'HEAD':
                        self.copyfile(f, self.wfile)
            except FileNotFoundError:
                self._send_json(HTTPStatus.NOT_FOUND, {'ok': False, 'error': 'not_found'})
            except (BrokenPipeError, ConnectionResetError):
                pass
            except OSError as exc:
                self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {'ok': False, 'error': 'read_failed', 'message': str(exc)})
            return

        if path == '/api/arxiv/pdf':
            self._handle_arxiv_pdf(parsed.query)
            return

        if path.startswith('/api/'):
            self._send_json(HTTPStatus.NOT_FOUND, {'ok': False, 'error': 'not_found'})
            return

        if self._is_blocked_static_path(path):
            self._send_json(HTTPStatus.FORBIDDEN, {'ok': False, 'error': 'forbidden'})
            return

        try:
            super().do_GET()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_PUT(self):
        path = urllib.parse.urlsplit(self.path).path
        try:
            if path == '/api/storage/state':
                self._put_state()
            elif path == '/api/storage/files' or path.startswith('/api/storage/files/'):
                info, err_code, err_msg = parse_file_route(path)
                if err_code:
                    self._send_json(HTTPStatus.BAD_REQUEST, {'ok': False, 'error': err_code, 'message': err_msg})
                    return
                bucket, key, target = info
                with STATE_LOCK:
                    if self.headers.get('If-None-Match') == '*' and target.exists():
                        self._send_json(HTTPStatus.PRECONDITION_FAILED, {'ok': False, 'error': 'file_exists'})
                        return
                    # A migration may replace only the exact file version it uploaded.
                    match = self.headers.get('If-Match')
                    if match is not None:
                        digest = hashlib.sha256()
                        if target.exists():
                            with target.open('rb') as prior:
                                for block in iter(lambda: prior.read(1024 * 1024), b''):
                                    digest.update(block)
                        if not target.exists() or match != '"' + digest.hexdigest() + '"':
                            self._send_json(HTTPStatus.PRECONDITION_FAILED, {'ok': False, 'error': 'file_changed'})
                            return
                    size = atomic_write(target, self._body_chunks())
                self._send_json(HTTPStatus.OK, {'ok': True, 'bucket': bucket, 'key': key, 'size': size})
            else:
                self._send_json(HTTPStatus.NOT_FOUND, {'ok': False, 'error': 'not_found'})
        except _PayloadTooLargeError as exc:
            self._send_json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {
                'ok': False, 'error': 'payload_too_large', 'message': str(exc),
            })
        except _BadRequestError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {'ok': False, 'error': 'bad_request', 'message': str(exc)})
        except OSError as exc:
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {
                'ok': False, 'error': 'write_failed', 'message': str(exc),
            })

    def _put_state(self):
        try:
            serialized = state_payload(b''.join(self._body_chunks(MAX_STATE_BYTES)))
        except (ValueError, RecursionError) as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {'ok': False, 'error': 'invalid_json', 'message': str(exc)})
            return

        # A Dropbox update or a second tab may have replaced the file since the last GET.
        target = DATA_DIR / 'state.json'
        match = self.headers.get('If-Match')
        create_only = self.headers.get('If-None-Match') == '*'
        with STATE_LOCK:
            if target.is_symlink():
                raise OSError('Invalid state.json path')
            conflict = create_only and target.exists()
            if match:
                conflict = not target.is_file() or state_etag(target.read_bytes()) != match
            if not conflict:
                atomic_write(target, [serialized])
        if conflict:
            self._send_json(HTTPStatus.PRECONDITION_FAILED, {
                'ok': False, 'error': 'state_changed',
                'message': '本地目录中的记录已变化，请先导出当前备份，再重新加载。',
            })
            return
        self._send_json(HTTPStatus.OK, {'ok': True, 'bytes': len(serialized)},
                        {'ETag': state_etag(serialized)})

    def do_DELETE(self):
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path

        if path == '/api/storage/files' or path.startswith('/api/storage/files/'):
            info, err_code, err_msg = parse_file_route(path)
            if err_code:
                self._send_json(HTTPStatus.BAD_REQUEST, {'ok': False, 'error': err_code, 'message': err_msg})
                return
            bucket, key, target = info
            try:
                with STATE_LOCK:
                    match = self.headers.get('If-Match')
                    state_file = DATA_DIR / 'state.json'
                    if state_file.is_symlink():
                        raise OSError('Invalid state.json path')
                    raw = state_file.read_bytes() if state_file.is_file() else b''
                    if match and (not raw or state_etag(raw) != match):
                        self._send_json(HTTPStatus.PRECONDITION_FAILED, {'ok': False, 'error': 'state_changed'})
                        return
                    state = json.loads(raw) if raw else {}
                    rows = state.get('events' if bucket == 'thumbs' else 'papers', [])
                    clearing = bucket == 'translations' and match and self.headers.get('X-Clear-Translation')
                    if any(row.get('id') == key and (not clearing or row.get('showTranslation')) for row in rows):
                        self._send_json(HTTPStatus.CONFLICT, {'ok': False, 'error': 'still_referenced'})
                        return
                    target.unlink(missing_ok=True)
            except (OSError, ValueError) as exc:
                self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {
                    'ok': False,
                    'error': 'delete_failed',
                    'message': str(exc),
                })
                return
            self._send_json(HTTPStatus.OK, {'ok': True})
            return

        self._send_json(HTTPStatus.NOT_FOUND, {'ok': False, 'error': 'not_found'})

    def _handle_arxiv_pdf(self, query: str):
        qs = urllib.parse.parse_qs(query, keep_blank_values=True)
        ids = qs.get('id', [])
        arxiv_id = ids[0] if len(ids) == 1 else ''
        if not arxiv_id or not (ARXIV_NEW_RE.fullmatch(arxiv_id) or ARXIV_OLD_RE.fullmatch(arxiv_id)):
            self._send_json(HTTPStatus.BAD_REQUEST, {
                'ok': False,
                'error': 'invalid_arxiv_id',
                'message': '无效的 arXiv ID 格式',
            })
            return

        url = f'{ARXIV_PDF_BASE}/{arxiv_id}.pdf'
        req = urllib.request.Request(
            url,
            headers={
                'User-Agent': ARXIV_USER_AGENT,
                'Accept': 'application/pdf,*/*',
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                expected = resp.headers.get('Content-Length')
                data = resp.read(MAX_ARXIV_BYTES + 1)
                if len(data) <= MAX_ARXIV_BYTES and expected is not None and len(data) != int(expected):
                    self._send_json(HTTPStatus.BAD_GATEWAY, {
                        'ok': False, 'error': 'truncated_pdf', 'message': 'PDF 下载不完整，请稍后重试',
                    })
                    return
        except urllib.error.HTTPError as exc:
            status = HTTPStatus.NOT_FOUND if exc.code == 404 else HTTPStatus.BAD_GATEWAY
            err_code = 'arxiv_not_found' if exc.code == 404 else 'arxiv_http_error'
            self._send_json(status, {
                'ok': False,
                'error': err_code,
                'upstreamStatus': exc.code,
                'message': f'arXiv PDF 下载失败（HTTP {exc.code}）',
            })
            return
        except (TimeoutError, socket.timeout):
            self._send_json(HTTPStatus.GATEWAY_TIMEOUT, {
                'ok': False,
                'error': 'arxiv_timeout',
                'message': '请求 arXiv PDF 超时（30s）',
            })
            return
        except urllib.error.URLError as exc:
            if isinstance(exc.reason, (TimeoutError, socket.timeout)):
                self._send_json(HTTPStatus.GATEWAY_TIMEOUT, {
                    'ok': False,
                    'error': 'arxiv_timeout',
                    'message': '请求 arXiv PDF 超时（30s）',
                })
                return
            self._send_json(HTTPStatus.BAD_GATEWAY, {
                'ok': False,
                'error': 'arxiv_network_error',
                'message': f'无法连接 arXiv：{exc.reason}',
            })
            return
        except Exception as exc:
            self._send_json(HTTPStatus.BAD_GATEWAY, {
                'ok': False,
                'error': 'arxiv_fetch_failed',
                'message': str(exc),
            })
            return

        if len(data) > MAX_ARXIV_BYTES:
            self._send_json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {
                'ok': False,
                'error': 'pdf_too_large',
                'message': 'arXiv PDF 超过大小上限',
            })
            return

        if data.startswith(b'%PDF-') and b'%%EOF' not in data[-2048:]:
            self._send_json(HTTPStatus.BAD_GATEWAY, {
                'ok': False, 'error': 'truncated_pdf', 'message': 'PDF 缺少结束标记',
            })
            return
        if not data.startswith(b'%PDF-'):
            self._send_json(HTTPStatus.BAD_GATEWAY, {
                'ok': False,
                'error': 'invalid_pdf_content',
                'message': 'arXiv 返回内容不是有效 PDF（可能触发验证码或文件尚未生成）',
            })
            return

        safe_filename = arxiv_id.replace('/', '_') + '.pdf'
        self._send_bytes(
            HTTPStatus.OK,
            data,
            'application/pdf',
            extra_headers={'Content-Disposition': f'inline; filename="{safe_filename}"'},
        )


if __name__ == '__main__':
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    actual_port = server.server_address[1]
    print('Paper Reading: http://localhost:%d/' % actual_port, flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
