/* The DSP's SPI reply as our readers see it (2026-12-02, claude/reply2x; docs/design/system/reply-double-buffer.md).
 *
 * Stock copies each frame's reply from eDMA 28's buffer 0x80001a20 into 0x800053a4 (2,748 B) at the link call and
 * every reader reads that copy. With DN2_REPLY2X (csrc/stocklink section 10) the copy is not made: the two buffers
 * swap roles at that moment, and skl_rpub names the one holding what stock's copy would hold. REPLY_AT(off) is the
 * address of the reply's byte OFF as stock's copy has it, read at the moment it is used.
 *
 * Inside the audio interrupt the pointer is steady (only the interrupt flips it). A task reading several words takes
 * REPLY_AT once, reads, and reads again if the pointer moved meanwhile (the next push fills the other buffer): see
 * smp_status (csrc/sampler/link.c). */
#ifndef DN2_REPLY_H
#define DN2_REPLY_H

#if DN2_REPLY2X
extern volatile unsigned int skl_rpub;         /* csrc/stocklink/hooks.S: the published buffer */
#define REPLY_AT(off) ((unsigned int)skl_rpub + (unsigned int)(off))
#else
#define REPLY_AT(off) (0x800053A4u + (unsigned int)(off))
#endif

#endif
