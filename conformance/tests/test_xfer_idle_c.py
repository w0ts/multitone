"""The fast channel's limits on waiting (kit/csrc/mtusb/usbxfer.c, xf_poll): 10 s for a silent host, 60 s when the next step is the channel's own
task's. The functions' own text from usbxfer.c, compiled here with the variables they read.

2026-12-28's xf_poll counted the host's 10 s while two full blocks waited for the task: a Digitone II whose screen kept every task below it
waiting gave up a good send (error 8, 131,072 bytes asked, none written)."""
import pathlib
import re
import shutil
import subprocess
import tempfile
import unittest

SRC = pathlib.Path(__file__).resolve().parents[2] / "kit/csrc/mtusb/usbxfer.c"
S = 1500                                                # FRAMES a second
HARNESS = """
#include <stdio.h>
#include <stdlib.h>
typedef unsigned u32;
enum { X_IDLE = 0, X_RUN = 1, X_DONE = 2, X_ERROR = 3, E_IDLE = 8 };
enum { B_FREE = 0, B_FILLING = 1, B_FULL = 2, B_SENT = 3 };
#define STALL_OUT 1u
#define STALL_IN 0x10000u
static u32 FRAMES, ENDPTCTRL2, dropped, flushed;
static volatile u32 xf_state = X_RUN, xf_err, xf_dead, writing, seen, b_state[2];
static u32 rd, asked, total = 200000, fill, take;
#define MT_XF_DROP() (dropped++)
static u32 irq_off(void) { return 0; }
static void irq_back(u32 sr) { (void)sr; }
static void flush_ep2(void) { flushed++; }
%s
int main(int n, char **v)                               /* rd asked b0 b1 writing from step polls: a poll every STEP frames */
{
    u32 a[8];
    for (int i = 0; i < 8; i++)
        a[i] = (u32)strtoul(v[i + 1], 0, 0);
    (void)n, (void)asked, (void)total, (void)fill, (void)take, (void)b_state;        /* (what an xf_poll may leave unread) */
    rd = a[0], asked = a[1], b_state[0] = a[2], b_state[1] = a[3], writing = a[4];
    FRAMES = a[5], seen = FRAMES | 1u;
    u32 k = 0;
    for (; k < a[7] && xf_state == X_RUN; k++) {
        FRAMES += a[6];
        xf_poll();
    }
    printf("%%u %%u %%u %%u %%u %%#x\\n", xf_state, xf_err, k, dropped, flushed, ENDPTCTRL2);
}
"""


def code():
    """the limits, our_turn when it is there, xf_poll"""
    t = SRC.read_text()
    limits = re.findall(r"^#define (?:IDLE|OWN)_FRAMES .*$", t, re.M)
    ours = re.findall(r"^static int our_turn\(void\)\n\{.*?^\}", t, re.M | re.S)
    return "\n".join(limits + ours + re.findall(r"^void xf_poll\(void\)\n\{.*?^\}", t, re.M | re.S))


@unittest.skipUnless(shutil.which("cc"), "no C compiler")
class Idle(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.tmp.cleanup)
        d = pathlib.Path(cls.tmp.name)
        (d / "t.c").write_text(HARNESS % code())
        subprocess.run(["cc", "-Wall", "-Werror", "-o", d / "t", d / "t.c"], check=True)

    def ends(self, rd=0, asked=131072, b=(0, 0), writing=0, at=1000, seconds=200):
        """polled 10 times a second -> the seconds after which it ended, None: it still runs"""
        out = subprocess.run([pathlib.Path(self.tmp.name) / "t", *map(str, (rd, asked, *b, writing, at, S // 10, 10 * seconds))],
                             check=True, capture_output=True, text=True).stdout.split()
        state, err, polls, dropped, flushed = map(int, out[:5])
        if state == 1:
            self.assertEqual((err, dropped, flushed), (0, 0, 0))
            return None
        self.assertEqual((state, err, dropped, flushed, int(out[5], 16)), (3, 8, 1, 1, 0x10000 if rd else 1))
        return polls / 10

    def test_a_silent_host(self):
        self.assertAlmostEqual(self.ends(b=(1, 0)), 10, delta=0.2)          # a header or data waited for
        self.assertAlmostEqual(self.ends(rd=1, b=(2, 3)), 10, delta=0.2)    # reading back: both buffers full or sent, nobody takes them

    def test_our_own_delay(self):
        for name, x in (("both blocks full", dict(b=(2, 2))), ("one full, one coming", dict(b=(2, 1))),
                        ("reading back, a free buffer", dict(rd=1, b=(0, 3)))):
            with self.subTest(name):
                self.assertIsNone(self.ends(**x, seconds=55))

    def test_a_limit_stays(self):
        self.assertAlmostEqual(self.ends(b=(2, 2)), 60, delta=0.2)          # a task that never runs again
        self.assertAlmostEqual(self.ends(rd=1, b=(0, 0)), 60, delta=0.2)

    def test_while_the_drive_writes(self):
        self.assertIsNone(self.ends(b=(2, 2), writing=1))                   # the buffers are the +Drive's until it is done

    def test_the_counter_wraps(self):
        self.assertAlmostEqual(self.ends(b=(1, 0), at=0xFFFFFF00), 10, delta=0.2)
        self.assertIsNone(self.ends(b=(2, 2), at=0xFFFFFF00, seconds=55))


if __name__ == "__main__":
    unittest.main()
