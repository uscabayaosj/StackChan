#pragma once
#include <cstdlib>
#define MALLOC_CAP_SPIRAM 1
#define MALLOC_CAP_8BIT 2
inline int alloc_count = 0, free_count = 0;
inline void *heap_caps_aligned_alloc(size_t alignment, size_t size, int)
{
    void *p = nullptr;
    if (posix_memalign(&p, alignment, size))
        return nullptr;
    ++alloc_count;
    return p;
}
inline void heap_caps_free(void *p)
{
    ++free_count;
    free(p);
}
