"""Pure tests for overlay_window idle-wakeup elimination and stdin EOF shutdown."""
import io
import queue
import unittest

import overlay_window


class OverlayWindowIdleTest(unittest.TestCase):
    def setUp(self):
        while True:
            try:
                overlay_window.COMMAND_QUEUE.get_nowait()
            except queue.Empty:
                break

    def test_already_idle_returns_stop_with_no_show_or_hide(self):
        show, win_alpha, hide, key_alpha, keep = overlay_window.compute_fade_step(
            online_count=0,
            visible=False,
            window_alpha=0.0,
            key_alpha=0.35,
            elapsed_since_key=10.0,
        )
        self.assertFalse(show)
        self.assertFalse(hide)
        self.assertEqual(win_alpha, 0.0)
        self.assertEqual(key_alpha, 0.35)
        self.assertFalse(keep)

    def test_fade_in_and_key_fade_settle_to_stop(self):
        visible = False
        win_alpha = 0.0
        key_alpha = 1.0
        keep = True
        for _ in range(30):
            show, win_alpha, hide, key_alpha, keep = overlay_window.compute_fade_step(
                online_count=1,
                visible=visible,
                window_alpha=win_alpha,
                key_alpha=key_alpha,
                elapsed_since_key=0.5,
            )
            if show:
                visible = True
            self.assertFalse(hide)
        self.assertTrue(visible)
        self.assertEqual(win_alpha, overlay_window.MAX_WINDOW_ALPHA)
        self.assertEqual(key_alpha, 1.0)
        # Key still bright, so timer stays armed until key fades after delay.
        self.assertTrue(keep)

        for _ in range(30):
            show, win_alpha, hide, key_alpha, keep = overlay_window.compute_fade_step(
                online_count=1,
                visible=visible,
                window_alpha=win_alpha,
                key_alpha=key_alpha,
                elapsed_since_key=overlay_window.KEY_FADE_DELAY_SEC + 1.0,
            )
            self.assertFalse(show)
            self.assertFalse(hide)
        self.assertEqual(key_alpha, overlay_window.MIN_KEY_ALPHA)
        self.assertFalse(keep)

    def test_fade_out_hides_and_stops_timer(self):
        visible = True
        win_alpha = 0.96
        key_alpha = 0.35
        keep = True
        hid = False
        for _ in range(20):
            show, win_alpha, hide, key_alpha, keep = overlay_window.compute_fade_step(
                online_count=0,
                visible=visible,
                window_alpha=win_alpha,
                key_alpha=key_alpha,
                elapsed_since_key=5.0,
            )
            self.assertFalse(show)
            if hide:
                hid = True
                visible = False
            if not keep:
                break
        self.assertTrue(hid)
        self.assertFalse(visible)
        self.assertEqual(win_alpha, 0.0)
        self.assertFalse(keep)

    def test_stdin_reader_dispatches_events_and_eof(self):
        events = []
        eof_calls = []
        stream = io.StringIO('{"type":"viewer-status","onlineCount":1}\nnot-json\n\n{"type":"key","text":"A"}\n')
        overlay_window.stdin_reader(
            stream=stream,
            on_event=lambda: events.append(True),
            on_eof=lambda: eof_calls.append(True),
        )
        self.assertEqual(len(events), 2)
        self.assertEqual(len(eof_calls), 1)
        first = overlay_window.COMMAND_QUEUE.get_nowait()
        second = overlay_window.COMMAND_QUEUE.get_nowait()
        self.assertEqual(first["type"], "viewer-status")
        self.assertEqual(second["type"], "key")
        self.assertTrue(overlay_window.COMMAND_QUEUE.empty())


if __name__ == "__main__":
    unittest.main()
