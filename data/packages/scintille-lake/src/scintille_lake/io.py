"""S3 access of the tables with fewer billed writes."""

from typing import Any

from pyarrow.fs import FileSystem
from pyiceberg.io.pyarrow import PyArrowFileIO


class SinglePutFileIO(PyArrowFileIO):
    """Writes a small file with one PutObject instead of a three request multipart upload."""

    def _initialize_s3_fs(self, netloc: str | None) -> FileSystem:
        # PyIceberg has no setting for this option, so the file system is rebuilt with it.
        reduced: Any = super()._initialize_s3_fs(netloc).__reduce__()
        rebuild, (options,) = reduced
        fs: FileSystem = rebuild({**options, "allow_delayed_open": True})
        return fs
