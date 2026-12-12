#pragma once
#include <cstdint>
#include <string_view>
namespace hal_bridge
{
inline bool idle = true;
inline int calls = 0;
inline uint32_t sound_ms = 0;
inline bool is_xiaozhi_idle()
{
    return idle;
}
inline void app_play_idle_sound(std::string_view s, uint32_t ms)
{
    if (s.size() && s.substr(0, 4) == "OggS")
    {
        calls++;
        sound_ms = ms;
    }
}
} // namespace hal_bridge
