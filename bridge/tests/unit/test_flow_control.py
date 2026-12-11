from __future__ import annotations

import asyncio
import unittest

from cc_haha_gateway.flow_control import CreditPump, FlowClosedError, ReceiveWindow, SendWindow
from cc_haha_gateway.protocol import MAX_SAFE_SEQUENCE, ProtocolError


class SendWindowTests(unittest.IsolatedAsyncioTestCase):
    async def full_window(self) -> SendWindow:
        window = SendWindow()
        for seq in range(1, 5):
            self.assertEqual(seq, (await window.reserve()).commit())
        return window

    async def test_four_slots_and_cumulative_idempotent_credit(self) -> None:
        window = await self.full_window()
        entered = asyncio.Event()
        async def reserve():
            entered.set()
            return await window.reserve()
        waiter = asyncio.create_task(reserve())
        await entered.wait()
        self.assertFalse(waiter.done())
        window.apply_credit(1)
        reservation = await asyncio.wait_for(waiter, 1)
        self.assertEqual(5, reservation.commit())
        window.apply_credit(1)
        window.apply_credit(0)
        self.assertEqual(4, window.sent_seq - window.peer_consumed)
        with self.assertRaises(ProtocolError):
            window.apply_credit(6)

    async def test_reservation_release_and_commit(self) -> None:
        window = SendWindow()
        reservation = await window.reserve()
        self.assertEqual(1, window.reserved)
        reservation.release()
        reservation.release()
        self.assertEqual(0, window.reserved)
        with self.assertRaises(ProtocolError):
            reservation.commit()
        reservation = await window.reserve()
        self.assertEqual(1, reservation.commit())
        reservation.release()
        with self.assertRaises(ProtocolError):
            reservation.commit()
        self.assertEqual(0, window.reserved)

    async def test_close_wakes_all_and_preserves_first_error(self) -> None:
        window = await self.full_window()
        events = [asyncio.Event(), asyncio.Event()]
        async def reserve(event):
            event.set()
            return await window.reserve()
        tasks = [asyncio.create_task(reserve(event)) for event in events]
        for event in events:
            await event.wait()
        error = RuntimeError("closed")
        window.close(error)
        window.close(ValueError("later"))
        results = await asyncio.gather(*tasks, return_exceptions=True)
        self.assertTrue(all(result is error for result in results))

    async def test_deadline_and_cancel_do_not_steal_credit(self) -> None:
        window = await self.full_window()
        with self.assertRaises(TimeoutError):
            await window.reserve(deadline=asyncio.get_running_loop().time() + 0.01)
        entered = asyncio.Event()
        async def reserve():
            entered.set()
            return await window.reserve()
        task = asyncio.create_task(reserve())
        await entered.wait()
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertEqual(0, window.reserved)
        window.apply_credit(4)
        self.assertEqual(5, (await window.reserve()).commit())
        with self.assertRaises(TimeoutError):
            await window.reserve(deadline=asyncio.get_running_loop().time() - 1)

    async def test_closed_reservation_releases_and_sequence_never_wraps(self) -> None:
        window = SendWindow()
        reservation = await window.reserve()
        window.close()
        with self.assertRaises(FlowClosedError):
            reservation.commit()
        reservation.release()
        self.assertEqual(0, window.reserved)
        window = SendWindow()
        window._sent_seq = window._peer_consumed = MAX_SAFE_SEQUENCE - 1
        self.assertEqual(MAX_SAFE_SEQUENCE, (await window.reserve()).commit())
        window.apply_credit(MAX_SAFE_SEQUENCE)
        with self.assertRaises(ProtocolError):
            await window.reserve()


class ReceiveWindowTests(unittest.TestCase):
    def test_dequeue_does_not_release_credit(self) -> None:
        window = ReceiveWindow()
        for seq in range(1, 5):
            window.accept(seq)
        with self.assertRaises(ProtocolError):
            window.accept(5)
        self.assertEqual(1, window.delivered(1))
        self.assertEqual(1, window.delivered(1))
        window.accept(5)
        self.assertEqual(4, window.received_seq - window.local_consumed)

    def test_order_end_and_drain(self) -> None:
        window = ReceiveWindow()
        with self.assertRaises(ProtocolError):
            window.accept(2)
        window.accept(1)
        for seq in (1, 3, True):
            with self.assertRaises(ProtocolError):
                window.accept(seq)
        with self.assertRaises(ProtocolError):
            window.delivered(2)
        with self.assertRaises(ProtocolError):
            window.end(0)
        window.end(1)
        self.assertEqual(1, window.delivered(1))
        with self.assertRaises(ProtocolError):
            window.end(1)
        with self.assertRaises(ProtocolError):
            window.accept(2)

    def test_empty_end_and_closed_lease_cannot_revive(self) -> None:
        ReceiveWindow().end(0)
        window = ReceiveWindow()
        window.accept(1)
        window.close()
        self.assertEqual(0, window.delivered(1))
        with self.assertRaises(FlowClosedError):
            window.accept(2)


class CreditPumpTests(unittest.IsolatedAsyncioTestCase):
    async def test_merge_bound_fairness_and_no_per_credit_task(self) -> None:
        sent = []
        entered = asyncio.Event()
        release = asyncio.Event()
        finished = asyncio.Event()
        async def send(frame):
            sent.append(frame)
            if len(sent) == 1:
                entered.set()
                await release.wait()
            if len(sent) == 3:
                finished.set()
        pump = CreditPump(send, max_streams=2)
        pump.register("a")
        pump.register("b")
        with self.assertRaises(ProtocolError):
            pump.register("c")
        pump.mark("a", 1)
        task = asyncio.create_task(pump.run())
        await entered.wait()
        pump.mark("b", 1)
        for consumed in range(2, 101):
            pump.mark("a", consumed)
        pump.mark("a", 10)
        self.assertEqual(2, pump.pending_count)
        release.set()
        await asyncio.wait_for(finished.wait(), 1)
        self.assertEqual([("a", 1), ("b", 1), ("a", 100)], [(frame["stream_id"], frame["consumed"]) for frame in sent])
        await pump.close()
        await asyncio.gather(task, return_exceptions=True)
        self.assertEqual(0, pump.pending_count)

    async def test_discard_and_late_mark(self) -> None:
        async def send(frame):
            self.fail("discarded credit sent")
        pump = CreditPump(send)
        pump.register("a")
        pump.mark("a", 1)
        pump.discard("a")
        pump.mark("a", 2)
        self.assertEqual(0, pump.pending_count)
        await pump.close()
        await pump.run()
        with self.assertRaises(FlowClosedError):
            pump.register("b")

    async def test_send_failure_and_timeout_propagate(self) -> None:
        async def fail(frame):
            raise OSError("transport failed")
        async def stall(frame):
            await asyncio.Event().wait()
        for send, expected in ((fail, OSError), (stall, TimeoutError)):
            pump = CreditPump(send, send_timeout=0.01)
            pump.register("a")
            pump.mark("a", 1)
            with self.assertRaises(expected):
                await pump.run()
            self.assertEqual(0, pump.pending_count)

    async def test_close_interrupts_blocked_send_and_duplicate_runner_rejected(self) -> None:
        entered = asyncio.Event()
        async def send(frame):
            entered.set()
            await asyncio.Event().wait()
        pump = CreditPump(send)
        pump.register("a")
        pump.mark("a", 1)
        task = asyncio.create_task(pump.run())
        await entered.wait()
        with self.assertRaises(RuntimeError):
            await pump.run()
        await pump.close()
        self.assertTrue(task.done())


if __name__ == "__main__":
    unittest.main()
