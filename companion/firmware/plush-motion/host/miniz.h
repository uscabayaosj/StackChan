#pragma once
#include <zlib.h>
struct tinfl_decompressor
{
};
inline void tinfl_init(tinfl_decompressor *)
{
}
enum
{
    TINFL_STATUS_DONE = Z_OK,
    TINFL_FLAG_PARSE_ZLIB_HEADER = 1,
    TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF = 2
};
inline int tinfl_decompress(tinfl_decompressor *, const unsigned char *in, size_t *n, unsigned char *base,
                            unsigned char *out, size_t *len, int flags)
{
    if (base != out || flags != 3)
        return Z_STREAM_ERROR;
    return uncompress(out, len, in, *n);
}
