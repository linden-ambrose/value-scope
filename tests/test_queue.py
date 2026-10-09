import pytest

from brightdata_prefetch_queue import RequestQueue


@pytest.fixture
def queue(queue_db_path):
    with RequestQueue(db_path=queue_db_path, max_items=3) as q:
        yield q


def test_empty_queue(queue):
    assert queue.count() == 0
    assert queue.peek() is None
    assert queue.pop() is None
    assert queue.entries() == []


def test_push_is_lifo_and_pop_removes_newest(queue):
    for q in ("a", "b", "c"):
        queue.push(q)
    assert [e.query for e in queue.entries()] == ["c", "b", "a"]
    assert queue.peek().query == "c"
    assert queue.pop().query == "c"
    assert queue.count() == 2
    assert [e.query for e in queue.entries(limit=1)] == ["b"]


def test_push_dedupes_case_and_whitespace_and_moves_to_top(queue):
    queue.push("Protein  Bars")
    queue.push("oats")
    entry = queue.push("  protein bars ")
    assert entry.request_count == 2
    assert entry.query == "protein bars"  # latest display text wins
    assert queue.count() == 2
    assert [e.query for e in queue.entries()] == ["protein bars", "oats"]
    assert queue.entries()[0].request_count == 2


def test_push_rejects_empty(queue):
    for bad in ("", "   "):
        with pytest.raises(ValueError):
            queue.push(bad)
    assert queue.count() == 0


def test_trim_drops_oldest(queue):
    for q in ("a", "b", "c", "d", "e"):
        queue.push(q)
    assert queue.count() == 3
    assert [e.query for e in queue.entries()] == ["e", "d", "c"]


def test_trim_keeps_refreshed_old_entry(queue):
    for q in ("a", "b", "c"):
        queue.push(q)
    queue.push("a")  # refresh -> top
    queue.push("d")  # evicts oldest, which is now "b"
    assert [e.query for e in queue.entries()] == ["d", "a", "c"]


def test_persists_across_connections(queue_db_path):
    with RequestQueue(db_path=queue_db_path) as q:
        q.push("x")
    with RequestQueue(db_path=queue_db_path) as q:
        assert q.peek().query == "x"
        assert q.push("y").request_count == 1
