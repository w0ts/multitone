/* A multi-sample in one piece: a map of zones (which keys and velocities play which sound) in front, its 16-bit mono sounds
 * behind it. The format is Digiwerk's, by its author (dn2-cfw, notes MSM1 and SMP16); spec/multi-samples.md describes it. This
 * file reads one: code of its own, written from that description. No stock address, no data of its own, no float computed.
 *
 *     u8 *t;  the first MT_MULTI_TABLE bytes of the entry (or all of it when it is shorter)
 *     n = mt_multi_check(t, have, 2 * frames of the entry);        0: not one, or one that makes no sense: do not play it
 *     z = mt_multi_pick(t, key, velocity, turn, random);
 *     mt_multi_zone(t, z, &zone);                                  every offset in it lies inside the piece */
#ifndef MTLIB_MULTI_H
#define MTLIB_MULTI_H
#include "../mtdata/mtdata.h"

#define MT_MULTI_MAGIC  0x314D5744u             /* 'DWM1', its first letter in the low byte */
#define MT_MULTI_ZONES  512u
#define MT_MULTI_TABLE  (64u + 32u * MT_MULTI_ZONES)        /* 33 sectors hold it */
#define MT_MULTI_TRIES  64u                     /* the zones looked at for one note, from the first that holds its key */

struct mt_multi_zone {
    mt_u8 key_lo, key_hi, vel_lo, vel_hi;       /* 0..127, both included */
    mt_u8 loops;                                /* 1: from its last frame but one back to LOOP; the last is a copy of LOOP's */
    mt_u8 turn, turns;                          /* round robin: its number from 1, of how many (0 or 1: always) */
    mt_u8 rnd_lo, rnd_hi;                       /* it plays while rnd_lo <= random < rnd_hi (both 0: always); random 0..254 */
    mt_u32 at, frames;                          /* its first byte in the piece, its frames of 2 bytes (2 or more) */
    mt_u32 loop;                                /* a frame, frames - 2 at most */
    mt_u32 rate, level, track;                  /* float32 bits: frames a 48 kHz frame at key 60; the gain; semitones a key */
};

/* TABLE's HAVE bytes of a piece of BYTES -> its zones, 1..512, or 0 */
mt_u32 mt_multi_check(const mt_u8 *table, mt_u32 have, mt_u32 bytes);
/* the rest: only with a table that passed */
void mt_multi_zone(const mt_u8 *table, mt_u32 i, struct mt_multi_zone *z);
/* the zone KEY and VELOCITY (0..127) play, or -1. TURN counts this key's notes (*ROUND, when not 0: 1 if a zone looked at takes
 * turns, so count on); RANDOM 0..254. None whose turn or chance it is: the first that holds both */
int mt_multi_pick(const mt_u8 *table, mt_u32 key, mt_u32 velocity, mt_u32 turn, mt_u32 random, int *round);
#endif
