import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from pyiceberg.io import load_file_io
from scintille_lake.config import LakeConfig


@pytest.fixture
def s3() -> Iterator[tuple[str, list[str]]]:
    """An empty S3 that accepts every write, and the requests it got."""
    requests: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def answer(self) -> None:
            self.rfile.read(int(self.headers.get("Content-Length", 0)))
            requests.append(f"{self.command} {self.path}")
            self.send_response(200)
            self.send_header("ETag", '"x"')
            self.send_header("Content-Length", "0")
            self.end_headers()

        do_PUT = do_POST = answer

        def log_message(self, format: str, *args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}", requests
    server.shutdown()
    server.server_close()


def test_a_small_file_is_one_write(s3: tuple[str, list[str]]) -> None:
    endpoint, requests = s3
    io = load_file_io(
        {
            **LakeConfig().pyiceberg_properties(),
            "s3.endpoint": endpoint,
            "s3.access-key-id": "key",
            "s3.secret-access-key": "secret",
            "s3.session-token": "token",
            "s3.region": "auto",
        }
    )
    with io.new_output("s3://lake/metadata/snap.avro").create(overwrite=True) as file:
        file.write(b"x" * 1000)
    assert requests == ["PUT /lake/metadata/snap.avro"]
