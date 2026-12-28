"""Tests for aioice 0.10.2 cleanup patches (spin loop, TURN waiters, transactions)."""
import asyncio
import unittest

import aioice
import aioice.ice as aioice_ice
import aioice.stun as aioice_stun
import aioice.turn as aioice_turn
import aiortc

from aioice_cleanup_patch import install_aioice_cleanup_patches


class _DummyUdpTransport:
    def __init__(self):
        self.closed = False

    def sendto(self, data, addr=None):
        pass

    def close(self):
        self.closed = True

    def is_closing(self):
        return self.closed

    def get_extra_info(self, key, default=None):
        return ("127.0.0.1", 50000)


class _DummyTrack(aiortc.VideoStreamTrack):
    async def recv(self):
        await asyncio.sleep(0.05)
        raise asyncio.CancelledError()


class AioiceCleanupPatchTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        install_aioice_cleanup_patches()

    async def test_idempotent_install(self):
        first = install_aioice_cleanup_patches()
        second = install_aioice_cleanup_patches()
        self.assertTrue(all(first.values()))
        self.assertTrue(all(second.values()))
        self.assertTrue(getattr(aioice_ice.Connection.check_periodic, "_wrd_cleanup_patched", False))
        self.assertTrue(getattr(aioice_ice.Connection.close, "_wrd_cleanup_patched", False))
        self.assertTrue(getattr(aioice_turn.TurnClientMixin.send_data, "_wrd_cleanup_patched", False))
        self.assertTrue(getattr(aioice_turn.TurnClientMixin.delete, "_wrd_cleanup_patched", False))
        self.assertTrue(getattr(aioice_turn.TurnTransport.close, "_wrd_cleanup_patched", False))
        self.assertTrue(getattr(aioice_turn.TurnTransport.sendto, "_wrd_cleanup_patched", False))

    async def test_trickle_ice_close_while_checking_leaks_zero_tasks_and_stops_spin(self):
        baseline = {t for t in asyncio.all_tasks() if t is not asyncio.current_task()}

        pc_viewer = aiortc.RTCPeerConnection()
        pc_viewer.createDataChannel("input")
        pc_viewer.addTransceiver("video", direction="recvonly")
        offer = await pc_viewer.createOffer()
        await pc_viewer.setLocalDescription(offer)

        # Strip a=end-of-candidates to mirror real browser trickle-ICE offers.
        sdp_lines = [
            line for line in pc_viewer.localDescription.sdp.splitlines()
            if "end-of-candidates" not in line
        ]
        trickle_offer = aiortc.RTCSessionDescription(
            sdp="\r\n".join(sdp_lines) + "\r\n",
            type="offer",
        )

        pc_host = aiortc.RTCPeerConnection()
        pc_host.addTrack(_DummyTrack())
        await pc_host.setRemoteDescription(trickle_offer)
        ans = await pc_host.createAnswer()
        await pc_host.setLocalDescription(ans)
        await asyncio.sleep(0.1)

        ice_transport = pc_host.getTransceivers()[0].receiver.transport.transport
        conn = ice_transport._connection
        monitor_task = ice_transport._RTCIceTransport__monitor_task
        self.assertIsNotNone(monitor_task)

        await pc_host.close()
        await pc_viewer.close()
        # Allow any already-scheduled 20ms sleep inside connect() to wake once
        # and exit cleanly via patched check_periodic() returning False.
        await asyncio.sleep(0.06)

        calls = 0
        orig_periodic = conn.check_periodic

        def counted():
            nonlocal calls
            calls += 1
            return orig_periodic()

        conn.check_periodic = counted
        await asyncio.sleep(0.35)

        self.assertTrue(conn._check_list_done)
        self.assertTrue(conn._remote_candidates_end)
        self.assertTrue(conn._closed)
        self.assertEqual(calls, 0, "check_periodic must not spin after Connection.close()")
        self.assertTrue(monitor_task.done(), "RTCIceTransport._monitor must exit after ConnectionClosed")

        leaked = [t for t in asyncio.all_tasks() if t is not asyncio.current_task() and t not in baseline]
        self.assertEqual(leaked, [], f"unexpected leaked tasks: {[t.get_coro() for t in leaked]}")

    async def test_turn_send_data_cleans_waiters_on_timeout_and_cancel(self):
        proto = aioice_turn.TurnClientUdpProtocol(
            ("127.0.0.1", 3478),
            username="u",
            password="p",
            lifetime=600,
            channel_refresh_time=500,
        )
        proto.transport = _DummyUdpTransport()

        async def failing_bind(channel, addr):
            await asyncio.sleep(0.03)
            raise aioice_stun.TransactionTimeout()

        proto.channel_bind = failing_bind
        addr = ("1.2.3.4", 5678)
        t1 = asyncio.create_task(proto.send_data(b"pkt1", addr))
        await asyncio.sleep(0.01)
        t2 = asyncio.create_task(proto.send_data(b"pkt2", addr))
        t3 = asyncio.create_task(proto.send_data(b"pkt3", addr))

        results = await asyncio.wait_for(asyncio.gather(t1, t2, t3, return_exceptions=True), timeout=0.5)
        self.assertTrue(all(isinstance(r, aioice_stun.TransactionTimeout) for r in results))
        self.assertEqual(proto.peer_connect_waiters, {})

        # Cancellation case
        bind_started = asyncio.Event()

        async def slow_bind(channel, addr):
            bind_started.set()
            await asyncio.sleep(5.0)

        proto.channel_bind = slow_bind
        addr2 = ("5.6.7.8", 9012)
        c1 = asyncio.create_task(proto.send_data(b"a", addr2))
        await bind_started.wait()
        c2 = asyncio.create_task(proto.send_data(b"b", addr2))
        await asyncio.sleep(0.01)
        c1.cancel()

        res_c = await asyncio.wait_for(asyncio.gather(c1, c2, return_exceptions=True), timeout=0.5)
        self.assertIsInstance(res_c[0], asyncio.CancelledError)
        self.assertIsInstance(res_c[1], ConnectionError)
        self.assertEqual(proto.peer_connect_waiters, {})

    async def test_turn_transport_close_blocks_sendto_and_cleans_waiters_and_transactions(self):
        loop = asyncio.get_running_loop()
        proto = aioice_turn.TurnClientUdpProtocol(
            ("127.0.0.1", 3478),
            username="u",
            password="p",
            lifetime=600,
            channel_refresh_time=500,
        )
        proto.transport = _DummyUdpTransport()
        proto.relayed_address = ("8.129.25.34", 52864)

        bind_started = asyncio.Event()

        async def hanging_bind(channel, addr):
            bind_started.set()
            await asyncio.sleep(10.0)

        async def hanging_request(request):
            await asyncio.sleep(10.0)

        proto.channel_bind = hanging_bind
        proto.request_with_retry = hanging_request

        # Attach a pending transaction with a live timer handle
        req = aioice_stun.Message(aioice_stun.Method.REFRESH, aioice_stun.Class.REQUEST)
        tx = aioice_stun.Transaction(req, ("127.0.0.1", 3478), proto)
        tx_handle = loop.call_later(30.0, lambda: None)
        tx._Transaction__timeout_handle = tx_handle
        proto.transactions[req.transaction_id] = tx

        transport = aioice_turn.TurnTransport(proto)
        addr = ("8.129.25.34", 51147)
        t1 = asyncio.create_task(proto.send_data(b"first", addr))
        await bind_started.wait()
        t2 = asyncio.create_task(proto.send_data(b"second", addr))
        await asyncio.sleep(0.01)

        # Calling close() twice must schedule delete() only once and clean up waiters/txs.
        transport.close()
        transport.close()

        before = set(asyncio.all_tasks())
        transport.sendto(b"after-close", addr)
        after = set(asyncio.all_tasks())
        self.assertEqual(after - before, set(), "sendto() after close() must not spawn tasks")

        waiter_result = await asyncio.wait_for(asyncio.gather(t2, return_exceptions=True), timeout=0.5)
        self.assertIsInstance(waiter_result[0], ConnectionError)
        self.assertEqual(proto.peer_connect_waiters, {})
        self.assertTrue(tx_handle.cancelled())
        self.assertTrue(tx._Transaction__future.done())
        _ = tx._Transaction__future.exception()

        t1.cancel()
        await asyncio.gather(t1, return_exceptions=True)
        # Wait for bounded delete() (2.0s max) to close the underlying transport.
        deadline = loop.time() + 2.5
        while not proto.transport.closed and loop.time() < deadline:
            await asyncio.sleep(0.05)
        self.assertTrue(proto.transport.closed)

    async def test_connection_close_cancels_active_checks_and_emits_connection_closed(self):
        conn = aioice.Connection(ice_controlling=False)
        await conn.gather_candidates()
        protocol = conn._protocols[0]
        loop = asyncio.get_running_loop()

        req = aioice_stun.Message(aioice_stun.Method.BINDING, aioice_stun.Class.REQUEST)
        tx = aioice_stun.Transaction(req, ("127.0.0.1", 3478), protocol)
        tx_handle = loop.call_later(30.0, lambda: None)
        tx._Transaction__timeout_handle = tx_handle
        protocol.transactions[req.transaction_id] = tx

        remote = aioice.Candidate(
            foundation="r1", component=1, transport="udp", priority=100,
            host="127.0.0.1", port=51234, type="host",
        )
        pair = aioice_ice.CandidatePair(protocol, remote)
        started = asyncio.Event()

        async def slow_check():
            started.set()
            await asyncio.sleep(10.0)

        pair_task = asyncio.create_task(slow_check())
        pair.task = pair_task
        conn._check_list.append(pair)
        await started.wait()

        event_task = asyncio.create_task(conn.get_event())
        await asyncio.sleep(0)

        await conn.close()
        event = await asyncio.wait_for(event_task, timeout=0.5)
        self.assertIsInstance(event, aioice_ice.ConnectionClosed)
        self.assertTrue(pair_task.done())
        self.assertIsNone(pair.task)
        self.assertTrue(tx_handle.cancelled())
        self.assertTrue(tx._Transaction__future.done())
        _ = tx._Transaction__future.exception()
        self.assertTrue(conn._check_list_done)


if __name__ == "__main__":
    unittest.main()
