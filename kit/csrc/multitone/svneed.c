/* Wishes and Multitone's services (the User, 2026-12-10: "wishes should understand which version of multitone is
 * installed, to see if it can do what it want, and report an error to the user otherwise"): one check for every
 * service a User's action needs (csrc/mtdata/services.h struct mt_sv_use), told in our message box (csrc/livectl/msg.c,
 * never stock's SAY), at most once a boot for each service, only when the User asks for it (a SAVE that would write a
 * sidecar, USED IN): never at boot. The silent paths (the background hasher, an import's identity, SIDECAR from the
 * computer) use mt_sv() alone. */
#include "../mtdata/services.h"
#include "guest.h"

#define D_ __attribute__((section(".data")))
#define NOTE_100MS 25u

extern void lc_msg_local(const char *text, mt_u32 dur_100ms);

static mt_u32 told D_ = 0;              /* a bit per struct mt_sv_use.once: told this boot */

int mt_sv_need(const struct mt_sv_use *u)
{
    const struct mt_sv_head *h = mt_sv(u->entry);
    if (h && (h->version & 0xFFFFu) >= u->minor)
        return 1;
    if (!(told >> u->once & 1u)) {
        told |= 1u << u->once;
        lc_msg_local(!mt_guest_booted(0) ? u->no_mt : mt_sv_check() == MT_SV_BROKEN ? "MULTITONE DAMAGED" : u->old,
                     NOTE_100MS);
    }
    return 0;
}
