"""kit_autocal_worker.py: a set-up it can never measure is answered, not skipped forever.

    cd /tmp/fix-analysis && /opt/replay/venv/bin/python3 tests/test_kit_autocal_worker.py -v

Layout: /tmp/fix-analysis/kit_autocal_worker.py + tests/. No API, no autocal: the worker's API calls are replaced.
"""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

import kit_autocal_worker as worker  # noqa: E402


class TestAnalyseOff(unittest.TestCase):
    def setUp(self):
        self.posted = []
        self._post = worker.post
        worker.post = lambda sid, body: self.posted.append((sid, body))

    def tearDown(self):
        worker.post = self._post

    def test_posts_a_result_for_a_game_that_is_not_analysed(self):
        # Left alone it would sit in "measuring" for good: the API moves it on when told.
        worker.handle({"setupId": 41, "analyse": False, "cameraId": "camera21"})
        self.assertEqual(len(self.posted), 1)
        sid, body = self.posted[0]
        self.assertEqual(sid, 41)
        self.assertIs(body["ok"], False)
        self.assertIn("Analysis is off", body["error"])

    def test_still_waits_for_an_analysis_that_is_not_done(self):
        worker.handle({"setupId": 42, "analyse": True, "cameraId": "camera21", "analysisStatus": "running",
                       "analysisJobId": 7})
        self.assertEqual(self.posted, [])


if __name__ == "__main__":
    unittest.main()
