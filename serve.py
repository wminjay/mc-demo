"""Offline single-player server (serves public/) + POST /shot?name=foo to save canvas screenshots."""
import base64
import os
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
os.chdir(os.path.join(ROOT, 'public'))


class Handler(SimpleHTTPRequestHandler):
    def do_POST(self):
        if not self.path.startswith('/shot'):
            self.send_error(404)
            return
        name = self.path.split('=')[1] if '=' in self.path else 'shot'
        data = self.rfile.read(int(self.headers['Content-Length'])).decode()
        b64 = data.split(',', 1)[1] if ',' in data else data
        with open(os.path.join(ROOT, f'{name}.png'), 'wb') as f:
            f.write(base64.b64decode(b64))
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'ok')

    def log_message(self, *args):
        pass


ThreadingHTTPServer(('0.0.0.0', 8123), Handler).serve_forever()
