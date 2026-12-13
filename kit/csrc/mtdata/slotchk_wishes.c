/* Wishes' side of slotchk112.c: its identity is its MTFW descriptor (csrc/wishes/stampw.c's wish_self). */
#include "mtdata.h"

extern int wish_self(struct mt_self *s);

int mt_me(struct mt_self *s)
{
    return wish_self(s);
}
