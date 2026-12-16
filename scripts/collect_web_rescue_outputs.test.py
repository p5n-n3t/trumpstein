import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import collect_web_rescue_outputs as collector


class CollectorUnitTests(unittest.TestCase):
    def test_jsonl_reports_bad_row_location(self):
        with self.assertRaisesRegex(ValueError, r"fixture.jsonl:2"):
            collector.jsonl(b'{"ok": true}\nnot-json\n', "fixture.jsonl")

    def test_word_count_uses_whitespace(self):
        self.assertEqual(collector.count_words("one\ntwo  three"), 3)
        self.assertEqual(collector.count_words(None), 0)

    def test_load_merged_indexes_by_record_id(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "merged.jsonl"
            path.write_text(json.dumps({"record_id": "entry-7", "entry_number": 7}) + "\n")
            self.assertIn("entry-7", collector.load_merged(path))

    def test_load_merged_rejects_duplicate_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "merged.jsonl"
            row = json.dumps({"record_id": "entry-7"})
            path.write_text(row + "\n" + row + "\n")
            with self.assertRaisesRegex(ValueError, "duplicate current merged ID"):
                collector.load_merged(path)

    def test_assignments_flatten_workers_and_reject_duplicate(self):
        payload = {"workers": [{"records": [{"record_id": "entry-1", "position": 0}]}]}
        with patch.object(collector, "git", return_value=json.dumps(payload).encode()):
            self.assertEqual(collector.load_assignments("ref", "root")["entry-1"]["position"], 0)
        payload["workers"].append({"records": [{"record_id": "entry-1", "position": 2}]})
        with patch.object(collector, "git", return_value=json.dumps(payload).encode()):
            with self.assertRaisesRegex(ValueError, "duplicate assigned ID"):
                collector.load_assignments("ref", "root")


if __name__ == "__main__":
    unittest.main()
