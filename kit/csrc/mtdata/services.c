/* Multitone's services chunk (services.h): its table, first in the chunk. scripts/gen_multitone_code.py links it at
 * MT_SV_AT with lookup3_dt2.c, sidecar.c, ids.c and what they call (slotchk.c's slot helpers, stamp.c's mt_crc32),
 * refuses any data or BSS, then writes len and crc into the linked bytes. */
#include "services.h"

#ifndef MT_SV_RELEASE
#error "stage 1's release (s1.h MT1_RELEASE): scripts/gen_multitone_code.py"
#endif

#include "../multitone/s1.h"                     /* (csrc/multitone) MT1_IMG_MAX, MT1_V2_ROOM, MT1_CONT_MAX */

#define E(f) {(const void *)(f), 1u}
#define LIM_IMG   MT1_IMG_MAX
#define LIM_V2    MT1_V2_ROOM
#define LIM_V1    (MT1_CONT_MAX - 512u)
#define LIM_VER   (MT_SV_LIM_MAJOR << 16 | MT_SV_LIM_MINOR)
#define LIM_SIZE  (4u * MT_SV_LIM_WORDS)

/* the table, then the limits' record (MT_SV_LIMITS), one object in .text.entry: the chunk's first bytes, before its
 * code (gen_multitone_code.py: the ColdFire check scans from the record's end) */
struct mt_sv_front {
    struct mt_sv_head h;
    struct mt_sv_limits lim;
};

const struct mt_sv_front mt_sv_head __attribute__((section(".text.entry"), used)) = {
    {MT_SV_MAGIC, MT_SV_MAJOR << 16 | MT_SV_MINOR, MT_SV_COUNT, 0u, 0u, MT_SV_RELEASE,
     {E(mt_l3), E(mt_sid_begin), E(mt_sid_feed), E(mt_sid_feed_le), E(mt_sid_end), E(mt_sp_head_put),
      E(mt_sp_entry_put), E(mt_sp_store), E(mt_sp_state), E(mt_sp_bytes), E(mt_sp_lists), E(mt_sp_cmd), E(mt_ids_poll),
      E(mt_ids_lib_put), E(mt_ids_uin_start), E(mt_ids_uin_slot), E(&mt_sv_head.lim)}},
    {MT_SV_LIM_MAGIC, LIM_VER, LIM_SIZE, LIM_IMG, LIM_V2, LIM_V1, {0},
     ~(MT_SV_LIM_MAGIC ^ LIM_VER ^ LIM_SIZE ^ LIM_IMG ^ LIM_V2 ^ LIM_V1)},
};
_Static_assert(sizeof(struct mt_sv_head) == MT_SV_BODY + 8u * MT_SV_COUNT, "the table's layout");
_Static_assert(sizeof(struct mt_sv_limits) == 4u * MT_SV_LIM_WORDS && MT_SV_LIMITS == MT1_SV_LIMITS
               && MT_SV_AT == MT1_SV_AT && MT_SV_LIM_MAGIC == MT1_LIM_MAGIC && MT_SV_LIM_WORDS == MT1_LIM_WORDS
               && MT_SV_LIM_MAJOR == MT1_LIM_MAJOR && MT_SV_MAJOR == MT1_SV_MAJOR,
               "the limits' record as s1.h mt1_lim_get reads it");
