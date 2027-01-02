/* REMOTE CONTROL, one setting for every firmware in Multitone's slots (spec/remote-control.md; the User, 2027-01-02): one sector of
 * Multitone's own. Only the switch in USB CONFIG and a FACTORY RESET write it; a start only reads it. It counts for a firmware
 * the kernel booted from a slot; one flashed as the OS keeps to its own setting, whatever the sector says.
 *
 *   sector   0 'MTRC' | 4 u32 version 1 | 8 u32 REMOTE CONTROL: 0 never set, 1 ON, 2 OFF | 12 zeros, for later settings
 *            (version 1 keeps what it finds there) | 508 CRC-32 of 0..507, in every version
 *
 * A firmware does three things (every BUF: 512 bytes of its own, word-aligned, that stock's driver may fill by DMA):
 *   1  where it reads its own settings, the +Drive ready:   on = mt_remote_load(buf, own)
 *   2  the row, for a turn and for YES:                     what = mt_remote_turn(new, shown)
 *   3  in its UI loop: if (mt_remote_poll(buf)) its own setting is the one to save
 * and, where it puts its own settings back after a FACTORY RESET, mt_remote_reset(). */
#ifndef MT_REMOTE_H
#define MT_REMOTE_H

#include <stdint.h>

#define MT_RC_SECTOR  0x4D80D0u                  /* part 0's free gap, below MTHL (0x4D80E0) and MTER (0x4D80F0) */
#define MT_RC_MAGIC   0x4D545243u                /* 'MTRC' */
#define MT_RC_VERSION 1u
#define MT_RC_CRC_AT  508u
enum { MT_RC_NEVER = 0, MT_RC_ON = 1, MT_RC_OFF = 2 };                  /* the sector's word at 8 */
enum { MT_RC_NOTHING = 0, MT_RC_SHARED = 1, MT_RC_OWN = 2 };            /* a turn: nothing to do; kept here; the firmware's own */

/* the sector's value, and nothing else done: MT_RC_NEVER when it cannot be read, does not check or is of a later version */
uint32_t mt_remote_get(void *buf);
/* VALUE into the sector -> 0 it is there (written only when it was not); -1 refused: it cannot be read or written, or is of
 * a later version, which is never written over */
int mt_remote_put(uint32_t value, void *buf);

/* -> 1 ON, 0 OFF: the shared value, or OWN (never set, or not booted from a slot); a turn of the
 * row before this call wins. Writes nothing */
uint32_t mt_remote_load(void *buf, uint32_t own);
/* the row in USB CONFIG, SHOWN the value it shows: a turn to ON (1) or OFF (0), which is stored also when it shows that already
 * but was never set (YES asks for the other value than SHOWN). MT_RC_NOTHING; MT_RC_SHARED: show the new value, mt_remote_poll writes it; MT_RC_OWN: show
 * the new value and save it as the firmware's own (not booted from a slot) */
uint32_t mt_remote_turn(uint32_t on, uint32_t shown);
/* after a FACTORY RESET, booted from a slot: never set again (mt_remote_poll writes it) */
void mt_remote_reset(void);
/* every UI pass: writes what is asked -> 0; 1 the shared sector refused it: the firmware saves its own setting instead */
uint32_t mt_remote_poll(void *buf);

extern uint32_t mt_remote_state, mt_remote_want;     /* the value last read or asked; what poll has to write (0: nothing) */

#endif
