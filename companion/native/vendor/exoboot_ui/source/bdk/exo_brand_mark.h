/* SPDX-License-Identifier: GPL-2.0-only */
#ifndef EXO_BRAND_MARK_H
#define EXO_BRAND_MARK_H

/* Existing boot logo in its original 134 x 100 design coordinates.
 * Both chevrons face right. Do not replace with a font glyph or generic icon. */
#define EXO_MARK_WIDTH 134u
#define EXO_MARK_HEIGHT 100u
#define EXO_MARK_STROKE 34u
#define EXO_MARK_PITCH 50u

static inline unsigned exo_mark_offset(unsigned row)
{
    return row < EXO_MARK_HEIGHT / 2 ? row : EXO_MARK_HEIGHT - 1 - row;
}

/* Scale the original mark using sample centers; no floating point. */
static inline unsigned exo_mark_contains(unsigned x, unsigned y,
                                         unsigned width, unsigned height)
{
    if (!width || !height || x >= width || y >= height ||
        width > 4096u || height > 4096u)
        return 0;
    unsigned row = ((2u * y + 1u) * EXO_MARK_HEIGHT) / (2u * height);
    unsigned col = ((2u * x + 1u) * EXO_MARK_WIDTH) / (2u * width);
    unsigned offset = exo_mark_offset(row);
    return (col >= offset && col < offset + EXO_MARK_STROKE) ||
           (col >= offset + EXO_MARK_PITCH &&
            col < offset + EXO_MARK_PITCH + EXO_MARK_STROKE);
}
#endif
