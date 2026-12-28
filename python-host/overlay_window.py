#!/usr/bin/env python3
"""Small macOS floating status window for WebRemoteDesktop host events."""
import json
import queue
import sys
import threading
import time

try:
    from AppKit import (
        NSApp,
        NSApplication,
        NSBackingStoreBuffered,
        NSColor,
        NSFont,
        NSMakeRect,
        NSScreen,
        NSTextField,
        NSTimer,
        NSView,
        NSWindow,
        NSWindowCollectionBehaviorCanJoinAllSpaces,
        NSWindowStyleMaskBorderless,
    )
    from Foundation import NSObject
    import objc
    _HAS_APPKIT = True
except ImportError:
    NSApp = NSApplication = NSBackingStoreBuffered = NSColor = NSFont = None
    NSMakeRect = NSScreen = NSTextField = NSTimer = NSView = NSWindow = None
    NSWindowCollectionBehaviorCanJoinAllSpaces = NSWindowStyleMaskBorderless = None
    NSObject = object
    objc = None
    _HAS_APPKIT = False


COMMAND_QUEUE = queue.Queue()

FADE_INTERVAL_SEC = 0.08
FADE_IN_STEP = 0.10
FADE_OUT_STEP = 0.08
MAX_WINDOW_ALPHA = 0.96
MIN_VISIBLE_ALPHA = 0.01
KEY_FADE_DELAY_SEC = 2.5
KEY_FADE_STEP = 0.05
MIN_KEY_ALPHA = 0.35


def compute_fade_step(online_count, visible, window_alpha, key_alpha, elapsed_since_key):
    """Pure state transition for overlay fade animations.

    Returns (should_show, next_window_alpha, should_hide, next_key_alpha, keep_running).
    When keep_running is False, callers must stop the fade timer so idle periods
    generate zero wakeups and zero WindowServer IPC.
    """
    should_show = False
    should_hide = False
    next_window_alpha = float(window_alpha)
    next_key_alpha = float(key_alpha)

    if int(online_count) > 0:
        if not visible:
            should_show = True
        next_window_alpha = min(MAX_WINDOW_ALPHA, next_window_alpha + FADE_IN_STEP)
        if elapsed_since_key > KEY_FADE_DELAY_SEC and next_key_alpha > MIN_KEY_ALPHA:
            next_key_alpha = max(MIN_KEY_ALPHA, next_key_alpha - KEY_FADE_STEP)
        keep_running = (next_window_alpha < MAX_WINDOW_ALPHA) or (next_key_alpha > MIN_KEY_ALPHA)
    else:
        next_window_alpha = max(0.0, next_window_alpha - FADE_OUT_STEP)
        if next_window_alpha <= MIN_VISIBLE_ALPHA:
            next_window_alpha = 0.0
            if visible:
                should_hide = True
            keep_running = False
        else:
            keep_running = True

    return should_show, next_window_alpha, should_hide, next_key_alpha, keep_running


class OverlayController(NSObject):
    def init(self):
        if _HAS_APPKIT:
            self = objc.super(OverlayController, self).init()
            if self is None:
                return None

        self.window = None
        self.container = None
        self.title_label = None
        self.viewer_label = None
        self.key_label = None
        self.last_key_time = 0.0
        self.online_count = 0
        self.viewers = []
        self.visible = False
        self.fade_timer = None
        self.window_alpha = 0.0
        self.key_alpha = 1.0
        return self

    def applicationDidFinishLaunching_(self, notification):
        self.buildWindow()
        # Drain any events queued before launch completed; subsequent events
        # arrive via performSelectorOnMainThread from stdin_reader (no 10Hz polling).
        self.drainQueue_(None)

    def _py_method(fn):
        return objc.python_method(fn) if _HAS_APPKIT else fn

    @_py_method
    def ensureFadeTimer(self):
        if self.fade_timer is None and _HAS_APPKIT:
            self.fade_timer = NSTimer.scheduledTimerWithTimeInterval_target_selector_userInfo_repeats_(
                FADE_INTERVAL_SEC, self, "tickFade:", None, True
            )

    @_py_method
    def stopFadeTimer(self):
        if self.fade_timer is not None:
            try:
                self.fade_timer.invalidate()
            except Exception:
                pass
            self.fade_timer = None

    @_py_method
    def buildWindow(self):
        screen = NSScreen.mainScreen().visibleFrame()
        width = 360
        height = 132
        margin = 22
        x = screen.origin.x + screen.size.width - width - margin
        y = screen.origin.y + margin

        self.window = NSWindow.alloc().initWithContentRect_styleMask_backing_defer_(
            NSMakeRect(x, y, width, height),
            NSWindowStyleMaskBorderless,
            NSBackingStoreBuffered,
            False,
        )
        self.window.setOpaque_(False)
        self.window.setBackgroundColor_(NSColor.clearColor())
        self.window.setLevel_(1000)
        self.window.setIgnoresMouseEvents_(True)
        self.window.setCollectionBehavior_(NSWindowCollectionBehaviorCanJoinAllSpaces)
        self.window.setAlphaValue_(0.0)

        self.container = NSView.alloc().initWithFrame_(NSMakeRect(0, 0, width, height))
        self.container.setWantsLayer_(True)
        layer = self.container.layer()
        layer.setCornerRadius_(14.0)
        layer.setBackgroundColor_(NSColor.colorWithCalibratedRed_green_blue_alpha_(0.05, 0.07, 0.10, 0.90).CGColor())
        layer.setBorderWidth_(1.0)
        layer.setBorderColor_(NSColor.colorWithCalibratedRed_green_blue_alpha_(0.35, 0.55, 0.95, 0.35).CGColor())

        self.title_label = self.makeLabel(18, 94, 324, 22, "WebRemoteDesktop", 13, True)
        self.viewer_label = self.makeLabel(18, 58, 324, 30, "等待访问者", 12, False)
        self.key_label = self.makeLabel(18, 22, 324, 24, "键盘：-", 12, False)
        self.key_label.setTextColor_(NSColor.colorWithCalibratedRed_green_blue_alpha_(0.55, 0.75, 1.0, 1.0))

        self.container.addSubview_(self.title_label)
        self.container.addSubview_(self.viewer_label)
        self.container.addSubview_(self.key_label)
        self.window.setContentView_(self.container)
        self.window.orderOut_(None)

    @_py_method
    def makeLabel(self, x, y, w, h, text, size, bold):
        label = NSTextField.alloc().initWithFrame_(NSMakeRect(x, y, w, h))
        label.setStringValue_(text)
        label.setBezeled_(False)
        label.setDrawsBackground_(False)
        label.setEditable_(False)
        label.setSelectable_(False)
        label.setFont_(NSFont.boldSystemFontOfSize_(size) if bold else NSFont.systemFontOfSize_(size))
        label.setTextColor_(NSColor.colorWithCalibratedRed_green_blue_alpha_(0.92, 0.95, 1.0, 1.0))
        return label

    def drainQueue_(self, sender):
        if self.window is None:
            return
        while True:
            try:
                event = COMMAND_QUEUE.get_nowait()
            except queue.Empty:
                break
            self.handleEvent(event)

    def handleStdinEof_(self, sender):
        self.stopFadeTimer()
        if _HAS_APPKIT and NSApp is not None:
            NSApp.terminate_(None)

    def tickFade_(self, timer):
        elapsed = time.time() - self.last_key_time
        should_show, next_win_alpha, should_hide, next_key_alpha, keep_running = compute_fade_step(
            self.online_count, self.visible, self.window_alpha, self.key_alpha, elapsed
        )
        if should_show:
            self.visible = True
            self.window.makeKeyAndOrderFront_(None)
        if next_win_alpha != self.window_alpha:
            self.window_alpha = next_win_alpha
            self.window.setAlphaValue_(next_win_alpha)
        if should_hide:
            self.visible = False
            self.window.orderOut_(None)
        if next_key_alpha != self.key_alpha:
            self.key_alpha = next_key_alpha
            self.key_label.setAlphaValue_(next_key_alpha)
        if not keep_running:
            self.stopFadeTimer()

    @_py_method
    def handleEvent(self, event):
        event_type = event.get("type")
        if event_type == "viewer-status":
            prev_online = self.online_count
            self.online_count = int(event.get("onlineCount") or 0)
            self.viewers = event.get("viewers") or []
            self.updateViewerLabel()
            if self.online_count != prev_online or self.online_count > 0:
                self.ensureFadeTimer()
        elif event_type == "key":
            text = event.get("text") or "-"
            viewer = event.get("viewerId")
            prefix = f"{viewer[:6]} " if viewer else ""
            self.key_label.setStringValue_(f"键盘：{prefix}{text}")
            self.key_alpha = 1.0
            self.key_label.setAlphaValue_(1.0)
            self.last_key_time = time.time()
            self.ensureFadeTimer()

    @_py_method
    def updateViewerLabel(self):
        if self.online_count <= 0:
            self.viewer_label.setStringValue_("无在线访问者")
            return

        short_viewers = []
        for viewer in self.viewers[:3]:
            viewer_id = (viewer.get("id") or "unknown")[:6]
            ip = viewer.get("ip") or "unknown"
            short_viewers.append(f"{viewer_id}@{ip}")
        extra = "" if self.online_count <= 3 else f" +{self.online_count - 3}"
        self.viewer_label.setStringValue_(f"在线 {self.online_count} 人：{', '.join(short_viewers)}{extra}")


def stdin_reader(stream=None, on_event=None, on_eof=None):
    source = sys.stdin if stream is None else stream
    for line in source:
        line = line.strip()
        if not line:
            continue
        try:
            COMMAND_QUEUE.put(json.loads(line))
        except Exception:
            continue
        if callable(on_event):
            on_event()
    if callable(on_eof):
        on_eof()


if __name__ == "__main__":
    app = NSApplication.sharedApplication()
    delegate = OverlayController.alloc().init()
    app.setDelegate_(delegate)
    threading.Thread(
        target=stdin_reader,
        kwargs={
            "on_event": lambda: delegate.performSelectorOnMainThread_withObject_waitUntilDone_(
                "drainQueue:", None, False
            ),
            "on_eof": lambda: delegate.performSelectorOnMainThread_withObject_waitUntilDone_(
                "handleStdinEof:", None, False
            ),
        },
        daemon=True,
    ).start()
    NSApp.run()
