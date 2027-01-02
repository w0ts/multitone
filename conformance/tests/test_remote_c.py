"""The shared REMOTE CONTROL (kit/csrc/multitone/remote.c, spec/remote-control.md), compiled for this computer against a +Drive
sector in memory, beside mtkit/remote.py."""
from __future__ import annotations

import binascii
import ctypes
import pathlib
import shutil
import struct
import subprocess
import tempfile
import unittest

from conformance.mtkit import remote as R

SRC = pathlib.Path(__file__).resolve().parents[2] / "kit/csrc/multitone"
HOST = """
#include <stdint.h>
uint8_t host_sector[512];
uint32_t host_guest = 1, host_drive = 1, host_rfail, host_wfail, host_reads, host_writes;
/* the sector's words as the DN2 reads them: the high byte first */
static int host_read(void *b)
{
    uint32_t *w = b;
    host_reads++;
    for (int i = 0; i < 128; i++)
        w[i] = (uint32_t)host_sector[4 * i] << 24 | host_sector[4 * i + 1] << 16 | host_sector[4 * i + 2] << 8 | host_sector[4 * i + 3];
    if (host_rfail)
        return host_rfail--, -1;
    return 0;
}
static int host_write(const void *b)
{
    const uint32_t *w = b;
    host_writes++;
    if (host_wfail)
        return -1;
    for (int i = 0; i < 512; i++)
        host_sector[i] = (uint8_t)(w[i / 4] >> (24 - 8 * (i & 3)));
    return 0;
}
#define MT_RC_HOST
#define MT_RC_READ(b)  host_read(b)
#define MT_RC_WRITE(b) host_write(b)
#define MT_RC_DRIVE()  (host_drive != 0u)
#define MT_RC_GUEST()  (host_guest != 0u)
#include "remote.c"
"""
NOTHING, SHARED, OWN = 0, 1, 2
EMPTY = bytes(512)


class Remote(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cc = shutil.which("cc") or shutil.which("gcc") or shutil.which("clang")
        if cc is None:
            raise RuntimeError("test_remote_c needs a host C compiler (cc)")
        with tempfile.TemporaryDirectory(prefix="mtremote-") as td:
            d = pathlib.Path(td)
            # (this computer's object format may want another name for the data section: the attribute is the DN2's)
            (d / "host.c").write_text(HOST.replace('#include "remote.c"', (SRC / "remote.c").read_text()
                                                   .replace('__attribute__((section(".data")))', "")))
            subprocess.run([cc, "-std=gnu11", "-Wall", "-Wextra", "-Werror", "-O2", "-fsanitize=undefined",
                            "-fno-sanitize-recover=all", "-shared", "-fPIC", "-I", str(SRC), "-o", str(d / "r.so"),
                            str(d / "host.c")], check=True)
            cls.so = ctypes.CDLL(str(d / "r.so"))

    def setUp(self):
        self.buf = ctypes.create_string_buffer(512)
        self.start(EMPTY)

    def var(self, name):
        return ctypes.c_uint32.in_dll(self.so, name)

    def start(self, sector: bytes | None = None, guest: bool = True, own: bool = False) -> bool:
        """a power-on: -> what the firmware's REMOTE CONTROL is"""
        for n in ("host_rfail", "host_wfail", "host_reads", "host_writes", "mt_remote_state", "mt_remote_want"):
            self.var(n).value = 0
        self.var("host_guest").value, self.var("host_drive").value = int(guest), 1
        if sector is not None:
            ctypes.memmove((ctypes.c_uint8 * 512).in_dll(self.so, "host_sector"), sector, 512)
        return bool(self.so.mt_remote_load(self.buf, int(own)))

    @property
    def sector(self) -> bytes:
        return bytes((ctypes.c_uint8 * 512).in_dll(self.so, "host_sector"))

    def turn(self, on: bool, shown: bool) -> int:
        return self.so.mt_remote_turn(int(on), int(shown))

    def poll(self) -> int:
        return self.so.mt_remote_poll(self.buf)

    def test_a_start_reads_what_the_sector_says_and_writes_nothing(self):
        torn = R.make(R.ON)[:300] + bytes(212)
        for s in (EMPTY, b"\xff" * 512, R.make(R.NEVER), R.make(R.ON), R.make(R.OFF), torn, R.make(R.ON, version=2),
                  R.make(R.OFF, version=0), struct.pack(">III", R.MAGIC, 1, 7) + bytes(500)):
            for own in (False, True):
                for guest in (False, True):
                    self.assertEqual(self.start(s, guest, own), R.effective(s, own, guest), (s[:12].hex(), own, guest))
                    self.assertEqual((self.poll(), self.var("host_writes").value, self.sector), (0, 0, s))

    def test_a_sector_that_cannot_be_read_is_never_set(self):
        self.start(R.make(R.ON))
        for own in (0, 1):
            self.var("host_rfail").value = 2
            self.assertEqual(self.so.mt_remote_load(self.buf, own), 1)         # read at the third try
            self.var("host_rfail").value = 3
            self.assertEqual(self.so.mt_remote_load(self.buf, own), own)
        self.var("host_rfail").value = 3
        self.assertEqual(self.so.mt_remote_put(R.OFF, self.buf), -1)
        self.assertEqual(self.var("host_writes").value, 0)

    def test_switched_in_one_firmware_it_counts_in_the_next(self):
        for on in (True, False):
            self.assertEqual(self.start(EMPTY, own=not on), not on)
            self.assertEqual(self.turn(on, not on), SHARED)
            self.assertEqual(self.poll(), 0)
            self.assertEqual(self.sector, R.make(R.ON if on else R.OFF))
            self.assertEqual(self.start(own=not on), on)                       # another member
            self.assertEqual(self.start(own=not on, guest=False), not on)      # flashed as the OS: its own

    def test_a_turn_before_the_start_has_read_it_wins(self):
        self.start(R.make(R.OFF))
        self.var("mt_remote_state").value = R.NEVER
        self.assertEqual(self.turn(True, True), SHARED)
        self.assertEqual((self.so.mt_remote_load(self.buf, 0), self.poll(), self.sector), (1, 0, R.make(R.ON)))

    def test_a_turn_to_the_value_shown_is_stored_while_never_set_only(self):
        for on in (True, False):
            self.start(EMPTY, own=on)
            self.assertEqual(self.turn(on, on), SHARED)
            self.assertEqual((self.turn(on, on), self.poll()), (NOTHING, 0))   # (the same turn again)
            self.assertEqual(self.sector, R.make(R.ON if on else R.OFF))
            self.start(own=on)
            self.assertEqual((self.turn(on, on), self.poll(), self.var("host_writes").value), (NOTHING, 0, 0))

    def test_flashed_as_the_os_nothing_of_the_sector_changes(self):
        for s in (EMPTY, R.make(R.ON)):
            self.start(s, guest=False, own=False)
            self.assertEqual((self.turn(False, False), self.turn(True, False), self.poll()), (NOTHING, OWN, 0))
            self.so.mt_remote_reset()
            self.assertEqual((self.poll(), self.var("host_writes").value, self.sector), (0, 0, s))

    def test_factory_reset_is_never_set_again_and_keeps_later_settings(self):
        old = struct.pack(">III", R.MAGIC, 1, R.ON) + bytes(range(1, 249)) * 2
        old = R.make(R.ON, old + struct.pack(">I", binascii.crc32(old)))
        self.assertTrue(self.start(old))
        self.so.mt_remote_reset()
        self.assertEqual(self.poll(), 0)
        self.assertEqual(self.sector, R.make(R.NEVER, old))
        self.assertEqual(self.sector[12:508], old[12:508])
        self.assertTrue(self.start(own=True))
        self.start(EMPTY)
        self.so.mt_remote_reset()
        self.assertEqual((self.poll(), self.sector), (0, EMPTY))               # nothing there: nothing written

    def test_a_later_version_is_never_written_over(self):
        later = R.make(R.ON, version=2)
        self.start(later, own=False)
        self.assertEqual((self.turn(True, False), self.poll()), (SHARED, 1))   # 1: the firmware saves its own
        self.so.mt_remote_reset()
        self.assertEqual((self.poll(), self.var("host_writes").value, self.sector), (0, 0, later))

    def test_a_refused_write_says_so_and_the_drive_is_waited_for(self):
        self.start(EMPTY)
        self.var("host_wfail").value = 1
        self.assertEqual((self.turn(True, False), self.poll(), self.poll()), (SHARED, 1, 0))
        self.start(EMPTY)
        self.var("host_drive").value = 0
        self.assertEqual((self.turn(True, False), self.poll(), self.sector), (SHARED, 0, EMPTY))
        self.var("host_drive").value = 1
        self.assertEqual((self.poll(), self.sector), (0, R.make(R.ON)))


if __name__ == "__main__":
    unittest.main()
