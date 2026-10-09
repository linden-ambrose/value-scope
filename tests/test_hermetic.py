import os
import socket

import httpx
import pytest

from conftest import NetworkBlockedError


def test_network_blocked_socket():
    with pytest.raises(NetworkBlockedError):
        socket.create_connection(("example.com", 80))


def test_network_blocked_httpx():
    with pytest.raises(Exception):
        httpx.get("http://example.com")


def test_credentials_scrubbed():
    assert os.getenv("BRIGHT_DATA_API_KEY") is None
    assert os.getenv("FOODDATA_API_KEY") is None
