#include "stackchan/avatar/skins/saoirse/saoirse.h"
#include "stackchan/avatar/skins/saoirse/plush_frames.h"
#include <hal/board/hal_bridge.h>
#include <esp_heap_caps.h>
#include <hal/face_centering.h>
#include <array>
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <fstream>
#include <iostream>
#include <chrono>
#include <map>

using namespace stackchan::avatar;
using Activity = ConversationActivity;
using Clock = std::chrono::steady_clock;
constexpr int W = 320, H = 240;
constexpr int frameMs = 66, frameCount = 379;
static_assert(plush::kFrameMs == frameMs);
using Frame = std::array<uint16_t, W * H>;
static Frame fb;
static bool forceRedraw = false;
alignas(64) static std::array<uint16_t, W * 20> draw;
static lv_display_t *disp;
static int pixels = 0, flushes = 0;
static void check(bool ok, const char *msg)
{
    if (!ok)
    {
        std::fprintf(stderr, "FAIL t=%u: %s\n", lv_tick_get(), msg);
        std::exit(2);
    }
}
static void flush(lv_display_t *d, const lv_area_t *a, uint8_t *p)
{
    const int width = a->x2 - a->x1 + 1, height = a->y2 - a->y1 + 1;
    check(a->x1 >= 0 && a->x2 < W && a->y1 >= 0 && a->y2 < H && width > 0 && height > 0,
          "invalid LVGL flush rectangle");
    const int stride = lv_display_get_buf_active(d)->header.stride;
    check(stride >= width * 2 && stride * height <= sizeof(draw), "draw buffer stride out of bounds");
    for (int y = 0; y < height; ++y)
        std::memcpy(fb.data() + (a->y1 + y) * W + a->x1, p + y * stride, width * 2);
    pixels += width * height;
    ++flushes;
    lv_display_flush_ready(d);
}
static void init()
{
    lv_init();
    lv_tick_inc(1);
    disp = lv_display_create(W, H);
    lv_display_set_default(disp);
    lv_display_set_color_format(disp, LV_COLOR_FORMAT_RGB565);
    lv_display_set_buffers(disp, draw.data(), nullptr, sizeof(draw), LV_DISPLAY_RENDER_MODE_PARTIAL);
    lv_display_set_flush_cb(disp, flush);
    auto *screen = lv_screen_active();
    lv_obj_remove_style_all(screen);
    lv_obj_set_style_bg_color(screen, lv_color_black(), 0);
    lv_obj_set_style_bg_opa(screen, LV_OPA_COVER, 0);
    lv_obj_remove_flag(screen, LV_OBJ_FLAG_SCROLLABLE);
}
static void show()
{
    lv_timer_handler();
    lv_refr_now(disp); // consume only pending invalidations at the end of the host tick
}
static void tick()
{
    lv_tick_inc(33);
    show();
    lv_tick_inc(33);
    show();
}
static int diff(const Frame &a, const Frame &b, int x = 0, int y = 0, int w = W, int h = H)
{
    int count = 0;
    for (int j = y; j < y + h; ++j)
        for (int i = x; i < x + w; ++i)
            count += a[j * W + i] != b[j * W + i];
    return count;
}
static lv_obj_t *visible(lv_obj_t *p, const char *name)
{
    if (lv_obj_has_flag(p, LV_OBJ_FLAG_HIDDEN))
        return nullptr;
    if (lv_obj_check_type(p, &lv_label_class) && std::strcmp(lv_label_get_text(p), name) == 0 &&
        lv_obj_is_visible(p))
        return p;
    for (uint32_t i = 0; i < lv_obj_get_child_count(p); ++i)
        if (auto *child = visible(lv_obj_get_child(p, i), name))
            return child;
    return nullptr;
}
static void set(SaoirseAvatar &a, Activity activity)
{
    a.setConversationActivity(activity);
    hal_bridge::idle = activity == Activity::Idle;
}
static const char *label(Activity ac)
{
    switch (ac)
    {
    case Activity::Idle:
        return "Standby";
    case Activity::Listening:
        return "Listening";
    case Activity::Thinking:
        return "Thinking";
    case Activity::Talking:
        return "Speaking";
    }
    return "";
}
struct Stats
{
    int frames = 0, dirty = 0, pixels = 0, flushes = 0, changed = 0, maxPx = 0;
    long long nanos = 0;
};
static void capture(const std::string &dir)
{
    auto raw = std::ofstream(dir + "/frames.rgb565", std::ios::binary);
    auto csv = std::ofstream(dir + "/frames.csv");
    check(raw && csv, "cannot write output");
    csv << "frame,ms,state,status,weight,blink,flushes,flushed_pixels,changed_pixels,host_us\n";
    std::map<std::string, Stats> stats;
    SaoirseAvatar a;
    set(a, Activity::Idle);
    a.init(lv_screen_active());
    const int audio = hal_bridge::calls;
    const auto start = lv_tick_get();
    Frame prev{}, first{};
    for (int f = 0; f < frameCount; f++)
    {
        pixels = flushes = 0;
        auto t0 = Clock::now();
        if (f)
        {
            lv_tick_inc(33);
            show();
            lv_tick_inc(33);
        }
        auto activity = f < 255   ? Activity::Idle
                        : f < 283 ? Activity::Listening
                        : f < 310 ? Activity::Thinking
                        : f < 350 ? Activity::Talking
                                  : Activity::Idle;
        set(a, activity);
        face_centering::gaze = (f >= 255 && f < 260) ? -1 : 0;
        bool blink = (f == 46 || f == 47 || f == 172 || f == 173 || f == 269 || f == 270 || f == 328 || f == 329);
        a.leftEye().setWeight(blink ? 25 : 100);
        a.rightEye().setWeight(blink ? 25 : 100);
        const int gaze = f >= 63 && f <= 76 ? -15 : f >= 92 && f <= 108 ? 15 : 0;
        const int up = (f >= 144 && f <= 154) ? -10 : 0;
        a.leftEye().setPosition({gaze, up});
        a.rightEye().setPosition({gaze, up});
        constexpr int speech[40] = {0,  25, 74, 60, 55, 49, 53, 51, 54, 50, 55, 49, 78, 37, 20, 0,  0,  0, 0, 21,
                                    14, 10, 13, 11, 14, 9,  13, 11, 26, 0,  0,  0,  29, 76, 53, 61, 30, 0, 0, 0};
        int weight = activity == Activity::Talking ? speech[f - 310] : 0;
        a.mouth().setWeight(weight);
        if (f == 354)
            check(a.playPetReaction(), "did not load plush renderer");
        a.update();
        if (forceRedraw)
            lv_obj_invalidate(lv_screen_active());
        show();
        auto nanos = std::chrono::duration_cast<std::chrono::nanoseconds>(Clock::now() - t0).count();
        check(lv_tick_get() - start == f * 66, "tick drift");
        check(visible(a.getPanel()->get(), label(activity)), "missing expected status");
        const char *state = f == 0    ? "initial"
                            : f < 228 ? "standby"
                            : f < 255 ? "snore"
                            : f < 283 ? "listening"
                            : f < 310 ? "thinking"
                            : f < 350 ? "speaking"
                            : f < 354 ? "idle"
                                      : "pet";
        if (f == 0)
        {
            first = fb;
            check(pixels == W * H, "incomplete initial render");
        }
        if (f == 242)
            check(diff(first, fb, 110, 120, 74, 25) > 0, "snore did not affect the mouth");
        if (f == 254)
            check(hal_bridge::calls == audio, "snore triggered sound");
        if (f == 354)
            check(hal_bridge::calls == audio + 1 && hal_bridge::sound_ms == plush::kGiggleAudioMs,
                  "no idle giggle");
        int changed = diff(fb, prev);
        prev = fb;
        auto &s = stats[state];
        s.frames++;
        s.dirty += pixels > 0;
        s.pixels += pixels;
        s.flushes += flushes;
        s.changed += changed;
        s.maxPx = std::max(s.maxPx, pixels);
        s.nanos += nanos;
        raw.write(reinterpret_cast<char *>(fb.data()), sizeof(fb));
        csv << f << "," << f * 66 << "," << state << "," << label(activity) << "," << weight << "," << blink << ","
            << flushes << "," << pixels << "," << changed << "," << nanos / 1000.0 << "\n";
    }
    raw.close();
    csv.close();
    check(raw && csv, "capture failed");
    std::ofstream summary(dir + "/summary.csv");
    summary << "state,frames,dirty_frames,flushes,flushed_pixels,changed_pixels,max_flushed_pixels,mean_host_us\n";
    for (auto &[state, s] : stats)
    {
        summary << state << "," << s.frames << "," << s.dirty << "," << s.flushes << "," << s.pixels << ","
                << s.changed << "," << s.maxPx << "," << s.nanos / (1000.0 * s.frames) << "\n";
    }
    std::cout << "Captured " << frameCount << " RGB565 frames at " << frameMs
              << " ms. Status visible throughout. Idle giggle requested once.\n";
}
static void lifecycle(const std::string &dir);
int main(int argc, char **argv)
{
    if (argc < 2)
        return 1;
    forceRedraw = argc > 2 && std::strcmp(argv[2], "force") == 0;
    init();
    capture(argv[1]);
    tick();
    check(alloc_count == free_count, "leaked sprite pack");
    if (argc < 3)
        lifecycle(argv[1]);
    tick();
    check(alloc_count == free_count, "sprite pack not freed after lifecycle tests");
    lv_deinit();
}

static void waitframes(int n)
{
    for (int i = 0; i < n; ++i)
        tick();
}
static lv_area_t badge(SaoirseAvatar &a, const char *name)
{
    auto o = visible(a.getPanel()->get(), name);
    check(o, "missing status badge");
    lv_area_t box;
    lv_obj_get_coords(o, &box);
    return box;
}
static int timers()
{
    int count = 0;
    for (auto t = lv_timer_get_next(nullptr); t; t = lv_timer_get_next(t))
        ++count;
    return count;
}
static void lifecycle(const std::string &dir)
{
    int beforeTimers = timers();
    int beforeAllocs = alloc_count;
    int beforeSounds = hal_bridge::calls;
    {
        SaoirseAvatar a;
        set(a, Activity::Idle);
        a.init(lv_screen_active());
        show();
        auto first = fb;
        auto home = badge(a, "Standby");
        check(home.x1 == 11 && home.y1 == 11, "unexpected initial badge");
        waitframes(228);
        auto snore = badge(a, "Standby");
        check(snore.x1 != home.x1 || snore.y1 != home.y1, "no first snore offset");
        waitframes(14);
        auto snoring = fb;
        check(diff(first, snoring, 110, 120, 74, 25) > 0, "snore mouth stationary");
        waitframes(228 - 14);
        auto second = badge(a, "Standby");
        check(snore.x1 != second.x1 || snore.y1 != second.y1, "missing recurring snore");
        check(hal_bridge::calls == beforeSounds, "snore must be silent");
        set(a, Activity::Listening);
        face_centering::gaze = -1;
        tick();
        auto awake = badge(a, "Listening");
        check(awake.x1 == home.x1 && awake.y1 == home.y1, "standby offset persisted on wake");
        check(diff(snoring, fb) > 1000, "wake did not update expression");
        std::cout << "PASS recurring snore, silent motion, wake reset\n";
        face_centering::gaze = 0;
        set(a, Activity::Thinking);
        tick();
        badge(a, "Thinking");
        set(a, Activity::Talking);
        a.mouth().setWeight(80);
        tick();
        badge(a, "Speaking");
        auto noCaption = fb;
        a.setSpeech("Hello there.");
        tick();
        check(visible(a.getPanel()->get(), "Hello there."), "missing caption");
        check(diff(noCaption, fb, 45, 194, 270, 46) > 300, "caption did not draw in bottom band");
        a.clearSpeech();
        tick();
        check(!visible(a.getPanel()->get(), "Hello there."), "stale caption");
        auto noPet = fb;
        check(a.playPetReaction(), "quiet pet rejected");
        tick();
        check(hal_bridge::calls == beforeSounds, "quiet pet started sound");
        check(diff(noPet, fb, 260, 20, 60, 84) > 50, "quiet pet heart missing");
        badge(a, "Speaking");
        waitframes(38);
        std::cout << "PASS caption show/clear, quiet pet during speech\n";
        set(a, Activity::Idle);
        a.mouth().setWeight(0);
        tick();
        waitframes(238);
        auto beforePet = fb;
        check(a.playPetReaction(), "idle pet rejected");
        tick();
        check(hal_bridge::calls == beforeSounds + 1, "pet did not request giggle exactly once");
        check(diff(beforePet, fb, 260, 20, 60, 84) > 50, "idle pet heart missing");
        check(badge(a, "Standby").x1 == home.x1, "pet did not interrupt standby offset");
        a.playPetReaction();
        waitframes(8);
        check(hal_bridge::calls == beforeSounds + 1, "pet cooldown failed");
        waitframes(34);
        a.setModifyLock(true);
        a.playPetReaction();
        tick();
        check(hal_bridge::calls == beforeSounds + 1, "modify lock allowed pet reaction");
        a.setModifyLock(false);
        std::cout << "PASS idle pet interrupts snore, giggle request, cooldown, modify lock\n";
        waitframes(239);
        check(a.playPhotoShutter() == 520, "unexpected shutter timing");
        tick();
        check(fb[100 * W + 160] == 0 && fb[0] == 0, "shutter not covering image");
        check(fb[112 * W + 99 + 34] != 0, "shutter lens absent");
        auto lens = fb;
        waitframes(3);
        check(diff(lens, fb) > 300, "shutter failed to animate");
        waitframes(5);
        check(badge(a, "Standby").x1 == home.x1 && diff(lens, fb) > 10000, "shutter failed to restore face");
        std::cout << "PASS shutter interrupts snore, closes and restores face\n";
        {
            SaoirseAvatar end;
            end.init(lv_screen_active());
            show();
            check(alloc_count == beforeAllocs + 1, "shutdown overlay did not reuse sprite pack");
            using Pose = SaoirseAvatar::FarewellPose;
            end.setFarewellPose(Pose::Smile, 0, 0);
            tick();
            auto smile = fb;
            check(!visible(end.getPanel()->get(), "Standby"), "farewell showed badge");
            end.setFarewellPose(Pose::Speaking, 2, 220);
            tick();
            auto speaking = fb;
            check(diff(smile, speaking, 100, 100, 110, 54) > 50, "farewell speech inactive");
            check(diff(smile, speaking, 24, 73, 69, 97) > 50, "farewell glow absent");
            end.setFarewellPose(Pose::SoftSmile, 0, 40);
            tick();
            auto soft = fb;
            end.setFarewellPose(Pose::EyesClosed, 0, 0);
            tick();
            check(diff(soft, fb, 96, 84, 128, 46) > 20, "farewell eyes did not close");
            auto closed = fb;
            waitframes(6);
            check(fb == closed, "farewell overridden by timer");
        }
        tick();
        check(free_count == beforeAllocs && alloc_count == beforeAllocs + 1, "release while active");
        badge(a, "Standby");
        std::cout << "PASS shutdown poses, paused timer, shared sprite ownership\n";
    }
    tick();
    check(lv_obj_get_child_count(lv_screen_active()) == 0, "leaked panel");
    check(timers() == beforeTimers, "timer leak after avatar destruction");
    check(free_count == beforeAllocs + 1, "missing final release");
    std::cout << "PASS avatar destruction, timers and sprite release\n";
}
