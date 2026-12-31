/* what RESTART's store answers (guestrx.c MT_RX_STORE, wstore.c): 0 done, MT_RX_LATER not now, ask again at a later pass; any
 * other value: refused, the request is dropped */
#ifndef MT_WSTORE_H
#define MT_WSTORE_H

#define MT_RX_LATER 0x4C415445                           /* 'LATE' */

int mt_ws_store(unsigned char *b);

#endif
