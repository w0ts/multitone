/* Stock's grid label font (FONT 0x44508ED8, TEXT 0x4011573C): the width of each character, shared by live control's
 * MESSAGE (csrc/livectl/msg.c, lc_char_adv) and stage 1's install box (csrc/multitone/s1ipbox.c), which centre their
 * lines by it. Included once, where u8 is defined. */
/* the width of each character 0x21..0x7e in the font, in pixels ([M]: each drawn alone); the next starts one column
 * after it, a space is 2 columns */
static const u8 GLYPH_W[94] = {
    1, 3, 5, 5, 3, 3, 1, 2, 2, 3, 3, 2, 3, 1, 3,             /* ! " # $ % & ' ( ) * + , - . / */
    3, 3, 3, 3, 3, 3, 3, 3, 3, 3,                            /* 0..9 */
    1, 2, 3, 3, 3, 3, 5,                                     /* : ; < = > ? @ */
    3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3,   /* A..Z */
    2, 3, 2, 3, 3, 2,                                        /* [ \ ] ^ _ ` */
    3, 3, 3, 3, 3, 2, 3, 3, 1, 2, 3, 1, 3, 3, 3, 3, 3, 3, 3, 2, 3, 3, 3, 3, 3, 3,   /* a..z */
    3, 1, 3, 4,                                              /* { | } ~ */
};
