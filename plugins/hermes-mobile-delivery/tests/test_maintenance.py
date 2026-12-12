import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from hermes_mobile_delivery import spool
from hermes_mobile_delivery.maintenance import maintain


class DeliveryMaintenanceTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "queue.sqlite3"
        self.file = self.path.with_name("private.md")
        self.file.write_bytes(b"12345")

    def test_preserves_pending_retried_other_profiles_and_recent_terminal_items(self):
        with patch("hermes_mobile_delivery.spool.time.time", return_value=1_000) as now:
            def add(profile="work"):
                return spool.enqueue(self.path, profile, "不输出正文", [(self.file, None)])

            old, recent, failed, retried, queued, active = [add() for _ in range(6)]
            other = add("other")
            old_id = next(spool.attachments(self.path, old))[0]["attachment_id"]
            spool.cancel(self.path, "work", old)
            spool.cancel(self.path, "other", other)
            for item in (failed, retried):
                token = spool.begin_attempt(self.path, "work", item)
                spool.finish_attempt(self.path, "work", item, "failed", 400, "INVALID", attempt_token=token)
            spool.retry(self.path, "work", retried)
            spool.begin_attempt(self.path, "work", active)
            now.return_value += 32 * 86400
            spool.cancel(self.path, "work", recent)
            before = self.path.read_bytes()
            preview = maintain(self.path, "work")
            self.assertEqual(before, self.path.read_bytes())
            self.assertEqual(preview["usage"]["cancelled"], {"count": 2, "text_bytes": 30, "attachment_bytes": 10})
            self.assertEqual(preview["released_attachment_ids"], [])
            self.assertNotIn("不输出正文", json.dumps(preview, ensure_ascii=False))
            self.assertNotIn("private.md", str(preview))
            result = maintain(self.path, "work", apply=True)
            self.assertEqual(result["terminal"], preview["terminal"])
            self.assertEqual(result["released_attachment_ids"], [old_id])
            self.assertEqual(list(spool.attachments(self.path, old)), [])
            self.assertEqual(len(maintain(self.path, "work", apply=True, include_failed=True)["released_attachment_ids"]), 1)
            self.assertEqual(spool.inspect_queue(self.path, "work", failed), [])
            for item in (recent, retried, queued, active, other):
                self.assertEqual(next(spool.attachments(self.path, item))[1], b"12345")

    def test_requires_existing_private_queue_and_positive_grace_period(self):
        with self.assertRaises(FileNotFoundError):
            maintain(self.path, "work", apply=True)
        self.assertFalse(self.path.exists())
        with self.assertRaises(ValueError):
            maintain(self.path, "work", days=0, apply=True)
        self.path.symlink_to(self.file)
        with self.assertRaises(OSError):
            maintain(self.path, "work", apply=True)

    def test_legacy_terminal_items_get_a_full_grace_period(self):
        with patch("hermes_mobile_delivery.spool.time.time", return_value=1000) as now:
            item = spool.enqueue(self.path, "work", "")
            spool.cancel(self.path, "work", item)
            with spool._database(self.path) as db:
                db.execute("ALTER TABLE delivery_state DROP COLUMN terminal_at")
            now.return_value += 365 * 86400
            spool.inspect_queue(self.path, "work")
            self.assertFalse(maintain(self.path, "work", apply=True)["terminal"][0]["eligible"])
