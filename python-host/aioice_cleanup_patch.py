"""Defensive cleanup patches for aioice 0.10.2 task and waiter leaks.

Confirmed production issues in aioice 0.10.2:
1. Connection.close() enqueues ICE_FAILED but never sets _check_list_done=True,
   never sets _remote_candidates_end=True, and never cancels active pair.task
   coroutines. On trickle-ICE offers, closing a PeerConnection while checking
   leaves Connection.connect() spinning forever at ~50 Hz.
2. TurnClientMixin.send_data() appends futures to peer_connect_waiters[addr]
   before awaiting channel_bind() without except/finally cleanup. When
   channel_bind() fails or the TURN client closes, queued waiters hang forever.
3. TurnClientMixin.delete() does not fail waiters or cancel pending STUN
   transactions, and TurnTransport.sendto() keeps spawning tasks after close().
"""
import asyncio
import logging

logger = logging.getLogger(__name__)

_PATCH_ATTR = "_wrd_cleanup_patched"


def _cancel_protocol_transactions(protocol):
    """Cancel retry timers and fail unresolved STUN transactions on a protocol."""
    transactions = getattr(protocol, "transactions", None)
    if not isinstance(transactions, dict):
        return 0
    try:
        from aioice import stun
    except Exception:
        return 0
    cancelled = 0
    for tx in list(transactions.values()):
        handle = getattr(tx, "_Transaction__timeout_handle", None)
        if handle is not None:
            try:
                handle.cancel()
            except Exception:
                pass
        future = getattr(tx, "_Transaction__future", None)
        if future is not None and not future.done():
            try:
                future.set_exception(stun.TransactionTimeout())
                cancelled += 1
            except Exception:
                pass
    return cancelled


def _fail_turn_waiters(client, exc):
    """Fail and clear all queued TURN peer_connect_waiters futures."""
    waiters_map = getattr(client, "peer_connect_waiters", None)
    if not isinstance(waiters_map, dict):
        return 0
    failed = 0
    for addr in list(waiters_map.keys()):
        waiters = waiters_map.pop(addr, ())
        for waiter in waiters:
            if waiter is not None and not waiter.done():
                try:
                    waiter.set_exception(exc)
                    failed += 1
                except Exception:
                    pass
    return failed


def _consume_teardown_task_exception(task):
    """Prevent 'Task exception was never retrieved' on fire-and-forget TURN tasks."""
    if task.cancelled():
        return
    try:
        exc = task.exception()
    except Exception:
        return
    if exc is None:
        return
    try:
        from aioice import stun
        expected = (stun.TransactionError, ConnectionError, OSError, RuntimeError, AttributeError)
    except Exception:
        expected = (ConnectionError, OSError, RuntimeError, AttributeError)
    if isinstance(exc, expected):
        logger.debug("Ignoring expected TURN task exception during teardown: %s", type(exc).__name__)
    else:
        logger.warning("Unexpected TURN task exception: %s", type(exc).__name__)


def install_aioice_cleanup_patches():
    """Install idempotent cleanup patches on aioice.ice and aioice.turn."""
    import aioice.ice as aioice_ice
    import aioice.turn as aioice_turn

    patched = {
        "check_periodic": False,
        "connection_close": False,
        "turn_send_data": False,
        "turn_delete": False,
        "turn_transport_close": False,
        "turn_transport_sendto": False,
    }

    conn_cls = aioice_ice.Connection

    orig_check_periodic = conn_cls.check_periodic
    if not getattr(orig_check_periodic, _PATCH_ATTR, False):
        def _patched_check_periodic(self):
            if (
                getattr(self, "_closed", False)
                or getattr(self, "_wrd_closing", False)
                or getattr(self, "_check_list_done", False)
            ):
                return False
            return orig_check_periodic(self)

        setattr(_patched_check_periodic, _PATCH_ATTR, True)
        conn_cls.check_periodic = _patched_check_periodic
        patched["check_periodic"] = True
    else:
        patched["check_periodic"] = True

    orig_close = conn_cls.close
    if not getattr(orig_close, _PATCH_ATTR, False):
        async def _patched_close(self):
            # Do NOT set self._closed = True before calling orig_close(),
            # because orig_close() gates ConnectionClosed() emission on
            # `if not self._closed:`. Skipping it hangs RTCIceTransport._monitor().
            self._wrd_closing = True
            self._remote_candidates_end = True

            if not getattr(self, "_check_list_done", False):
                state_queue = getattr(self, "_check_list_state", None)
                if state_queue is not None:
                    try:
                        state_queue.put_nowait(aioice_ice.ICE_FAILED)
                    except Exception:
                        pass
                self._check_list_done = True

            cancelled_tasks = []
            for pair in list(getattr(self, "_check_list", ()) or ()):
                task = getattr(pair, "task", None)
                if task is not None:
                    if not task.done():
                        task.cancel()
                        cancelled_tasks.append(task)
                    pair.task = None

            for protocol in list(getattr(self, "_protocols", ()) or ()):
                _cancel_protocol_transactions(protocol)
                transport = getattr(protocol, "transport", None)
                inner = getattr(transport, "_TurnTransport__inner_protocol", None)
                if inner is not None:
                    inner._wrd_closed = True
                    _fail_turn_waiters(inner, ConnectionError("ICE connection closed"))
                    _cancel_protocol_transactions(inner)

            await orig_close(self)

            if cancelled_tasks:
                try:
                    await asyncio.wait_for(
                        asyncio.gather(*cancelled_tasks, return_exceptions=True),
                        timeout=0.2,
                    )
                except (asyncio.TimeoutError, Exception):
                    pass

        setattr(_patched_close, _PATCH_ATTR, True)
        conn_cls.close = _patched_close
        patched["connection_close"] = True
    else:
        patched["connection_close"] = True

    turn_mixin = aioice_turn.TurnClientMixin

    orig_send_data = turn_mixin.send_data
    if not getattr(orig_send_data, _PATCH_ATTR, False):
        async def _patched_send_data(self, data, addr):
            if getattr(self, "_wrd_closed", False):
                return
            if addr in self.peer_connect_waiters:
                loop = asyncio.get_running_loop()
                waiter = loop.create_future()
                self.peer_connect_waiters[addr].append(waiter)
                await waiter
                if getattr(self, "_wrd_closed", False):
                    return

            channel = self.peer_to_channel.get(addr)
            now = aioice_turn.time.time()
            if channel is None:
                if getattr(self, "_wrd_closed", False):
                    return
                self.peer_connect_waiters[addr] = []
                channel = self.channel_number
                self.channel_number += 1

                try:
                    await self.channel_bind(channel, addr)
                except BaseException as exc:
                    waiters = self.peer_connect_waiters.pop(addr, ())
                    waiter_exc = (
                        ConnectionError("TURN channel bind cancelled")
                        if isinstance(exc, asyncio.CancelledError)
                        else exc
                    )
                    for waiter in waiters:
                        if waiter is not None and not waiter.done():
                            waiter.set_exception(waiter_exc)
                    raise

                self.channel_refresh_at[channel] = now + self.channel_refresh_time
                self.channel_to_peer[channel] = addr
                self.peer_to_channel[addr] = channel

                for waiter in self.peer_connect_waiters.pop(addr, ()):
                    if waiter is not None and not waiter.done():
                        waiter.set_result(None)
            elif now > self.channel_refresh_at[channel]:
                await self.channel_bind(channel, addr)
                self.channel_refresh_at[channel] = now + self.channel_refresh_time

            if getattr(self, "_wrd_closed", False) or getattr(self, "transport", None) is None:
                return
            header = aioice_turn.struct.pack("!HH", channel, len(data))
            self._send(header + data)

        setattr(_patched_send_data, _PATCH_ATTR, True)
        turn_mixin.send_data = _patched_send_data
        patched["turn_send_data"] = True
    else:
        patched["turn_send_data"] = True

    orig_delete = turn_mixin.delete
    if not getattr(orig_delete, _PATCH_ATTR, False):
        async def _patched_delete(self):
            self._wrd_closed = True
            _fail_turn_waiters(self, ConnectionError("TURN client closed"))
            _cancel_protocol_transactions(self)
            try:
                await asyncio.wait_for(orig_delete(self), timeout=2.0)
            except (asyncio.TimeoutError, OSError, AttributeError, ConnectionError):
                pass
            finally:
                refresh_task = getattr(self, "refresh_task", None)
                if refresh_task is not None:
                    if not refresh_task.done():
                        refresh_task.cancel()
                    self.refresh_task = None
                transport = getattr(self, "transport", None)
                if transport is not None:
                    try:
                        if not getattr(transport, "is_closing", lambda: False)():
                            transport.close()
                    except Exception:
                        pass

        setattr(_patched_delete, _PATCH_ATTR, True)
        turn_mixin.delete = _patched_delete
        patched["turn_delete"] = True
    else:
        patched["turn_delete"] = True

    turn_transport = aioice_turn.TurnTransport

    orig_transport_close = turn_transport.close
    if not getattr(orig_transport_close, _PATCH_ATTR, False):
        def _patched_transport_close(self):
            self._wrd_closed = True
            inner = getattr(self, "_TurnTransport__inner_protocol", None)
            if inner is not None:
                inner._wrd_closed = True
                _fail_turn_waiters(inner, ConnectionError("TURN transport closed"))
                _cancel_protocol_transactions(inner)
                if not getattr(self, "_wrd_delete_scheduled", False):
                    self._wrd_delete_scheduled = True
                    task = asyncio.create_task(inner.delete())
                    task.add_done_callback(_consume_teardown_task_exception)

        setattr(_patched_transport_close, _PATCH_ATTR, True)
        turn_transport.close = _patched_transport_close
        patched["turn_transport_close"] = True
    else:
        patched["turn_transport_close"] = True

    orig_transport_sendto = turn_transport.sendto
    if not getattr(orig_transport_sendto, _PATCH_ATTR, False):
        def _patched_transport_sendto(self, data, addr):
            inner = getattr(self, "_TurnTransport__inner_protocol", None)
            if (
                getattr(self, "_wrd_closed", False)
                or inner is None
                or getattr(inner, "_wrd_closed", False)
            ):
                return
            task = asyncio.create_task(inner.send_data(data, addr))
            task.add_done_callback(_consume_teardown_task_exception)

        setattr(_patched_transport_sendto, _PATCH_ATTR, True)
        turn_transport.sendto = _patched_transport_sendto
        patched["turn_transport_sendto"] = True
    else:
        patched["turn_transport_sendto"] = True

    return patched
