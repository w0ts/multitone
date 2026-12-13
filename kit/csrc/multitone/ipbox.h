/* The install's box: its phases, timings and line, shared by Wishes' install pause (csrc/sampler/pause.c, the line under
 * TRANSFER: ENGINE PAUSED) and stage 1's install box (csrc/multitone/s1ipbox.c, the line alone; the User, 2026-12-05:
 * "this EXISTS IN WISHES. im asking you to back port it to multitone"). docs/design/multitone/install-pause.md.
 *
 * The receiver (guestrx.c: Wishes calls these from mt_rx itself; stage 1's kernel has no room, so s1ipbox.c calls them
 * around the kernel's mt_rx, in the same task and at the same points) tells the phase (ip_set): 1 installing (a BEGIN
 * taken), 2 checking (END reading the slot back), 3 installed, 4 failed (END's status not 0, a WRITE that failed, the
 * install closed by a hold); each of the install's messages (BEGIN, WRITE, END) stamps ip_last (ip_msg). Nothing
 * latches: ip_active reads the phase every UI pass: (phase 1) while its install is open and its last message came
 * within IP_QUIET (10 s), (phase 2) while END runs, at most IP_END_MAX (the host's own END time-out), (phase 3, 4)
 * IP_SHOW (2 s) after END.
 *
 * Included once, by a file that defines first: u8 / u32, FRAMES (stock's frame counter, 1,500 a second), the
 * variables ip_phase, ip_last, ip_slot (volatile u32), ip_starts, ip_ends (u32), char ip_text[24], and a function
 * u32 mt_rx_progress(u32 *next, u32 *len): 1 while an install is open, *NEXT its next offset, *LEN its length. Its
 * text here is pause.c's own, unchanged (Wishes' C chunk byte for byte, scripts/gen_waverider_code.py --check). */

#define IP_QUIET (1500u * 10u)                              /* an install silent this long: the pause released */
#define IP_END_MAX (1500u * 120u)                           /* END's read-back, at most (the hosts' END time-out) */
#define IP_SHOW (1500u * 2u)                                /* INSTALLED / INSTALL FAILED shown */
/* the one-line box (Wishes' transfer pause alone, stage 1's install line): the canvas counts y up from the bottom (row
 * 63 the top); stock's title bar is y 54..63 */
#define BOX_X0 2
#define BOX_X1 125
#define BOX_Y0 22
#define BOX_Y1 38
#define TEXT_Y 28

/* guestrx.c (the MIDI task): one of the install's messages (BEGIN, WRITE, END) */
void ip_msg(void)
{
    ip_last = FRAMES | 1u;
}

/* guestrx.c (the MIDI task): the install's phase (SLOT 0: the one already set); the stamp first, then the phase */
void ip_set(u32 phase, u32 slot)
{
    ip_last = FRAMES | 1u;
    if (slot)
        ip_slot = slot;
    if (phase == 1u)
        ip_starts++;
    else if (phase >= 3u)
        ip_ends++;
    ip_phase = phase;
}

/* the install's phase while it holds the pause, else 0 (signed ages: a stamp is FRAMES | 1, see ps_poll) */
static u32 ip_active(u32 *pct)
{
    extern u32 mt_rx_progress(u32 *next, u32 *len);         /* (guestrx.c) the install open, its next offset, length */
    u32 ph = ip_phase, at = ip_last, next = 0, len = 0;
    if (!ph || !at)
        return 0;
    int age = (int)(FRAMES - at);
    if (ph == 1u) {
        if (!mt_rx_progress(&next, &len) || age >= (int)IP_QUIET)
            return 0;
        *pct = len ? next / (len / 100u + 1u) : 0u;          /* (no overflow; 99 at most until END) */
        if (*pct > 99u)
            *pct = 99u;
        return 1;
    }
    if (ph == 2u)
        return age < (int)IP_END_MAX ? 2u : 0u;
    return age < (int)IP_SHOW ? ph : 0u;
}

static char *put_str(char *d, const char *s)
{
    while (*s)
        *d++ = *s++;
    return d;
}

static char *put_num(char *d, u32 v)
{
    char t[10];
    int n = 0;
    do {
        t[n++] = (char)('0' + v % 10u);
        v /= 10u;
    } while (v && n < 10);
    while (n)
        *d++ = t[--n];
    return d;
}

/* the install's line for PHASE (and PCT) into ip_text */
static void ip_line(u32 phase, u32 pct)
{
    static const char *const WHAT[] = {"", "INSTALLING SLOT ", "CHECKING SLOT ", "INSTALLED SLOT ", "INSTALL FAILED"};
    char *d = put_str(ip_text, WHAT[phase]);
    if (phase != 4u)
        d = put_num(d, ip_slot);
    if (phase == 1u) {
        d = put_str(d, "  ");
        d = put_num(d, pct);
        *d++ = '%';
    }
    *d = 0;
}
