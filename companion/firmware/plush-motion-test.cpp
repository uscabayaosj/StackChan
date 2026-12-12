// SPDX-License-Identifier: MIT
#include "hal/speaker_bearing.h"
#include "stackchan/avatar/skins/saoirse/plush_motion.h"
#include <cassert>
#include <cstdio>
#include <limits>

int main()
{
    using namespace stackchan::avatar::plush;
    using speaker_tracking::screenGaze;
    assert(screenGaze({0, true}, 0) == 0);
    assert(screenGaze({2.5f, false}, 40) == 0);
    assert(screenGaze({speaker_tracking::kFrontalLag, true}, 300) == 0);
    assert(screenGaze({-speaker_tracking::kFrontalLag, true}, 300) == 0);
    assert(screenGaze({-2.5f, true}, 329) == -1);
    assert(screenGaze({2.5f, true}, 329) == 1);
    assert(screenGaze({2.5f, true}, 330) == 0);
    assert(screenGaze({std::numeric_limits<float>::quiet_NaN(), true}, 30) == 0);

    SpeechOpening mouth;
    for (int level : {0, 6, 11}) assert(mouth.sample(level) == 0);
    for (int level : {12, 10, 13, 9, 8, 51}) assert(mouth.sample(level) == 1);
    for (int level : {52, 49, 55, 44, 42}) assert(mouth.sample(level) == 2);
    assert(mouth.sample(41) == 1);
    assert(mouth.sample(7) == 0);
    assert(mouth.sample(95) == 2);
    assert(mouth.sample(0) == 1);
    assert(mouth.sample(0) == 0);
    assert(mouth.sample(98) == 2);
    mouth = {};
    assert(mouth.sample(10) == 0);

    using Lid = BlinkSequence::Lid;
    BlinkSequence lids;
    assert(lids.sample(100, true, true) == Lid::Closed);
    assert(lids.sample(200, false, true) == Lid::Soft);
    assert(lids.sample(266, false, true) == Lid::Open);
    assert(lids.sample(7000, true, true) == Lid::Closed);
    assert(lids.sample(7100, false, true) == Lid::Soft);
    assert(lids.sample(7200, false, true) == Lid::Open);
    assert(lids.sample(7300, false, true) == Lid::Closed);
    assert(lids.sample(7310, false, false) == Lid::Open);
    assert(lids.sample(7320, false, true) == Lid::Open);
    assert(lids.sample(8000, true, false) == Lid::Closed);
    assert(lids.sample(8100, false, false) == Lid::Open);

    Glance glance;
    const uint32_t start = UINT32_MAX - 250;
    assert(glance.sample(start, 1) == 1);
    assert(glance.sample(start + 719, 1) == 1);
    assert(glance.sample(start + 720, 1) == 0);
    assert(glance.sample(start + 900, -1) == -1);
    assert(glance.sample(start + 920, 0) == 0);
    assert(glance.sample(start + 930, 2) == 2);
    assert(glance.sample(start + 1700, 2) == 0);

    int changes = 0;
    for (uint32_t ms = 1; ms <= 15000; ++ms) {
        const int drop = shoulderDrop(ms);
        assert(drop >= 0 && drop <= 2);
        const int delta = drop - shoulderDrop(ms - 1);
        assert(delta >= -1 && delta <= 1);
        if (delta) ++changes;
    }
    assert(changes == 12 && shoulderDrop(15000) == 0);
    assert(!thinkingPause(0) && thinkingPause(1300) && !thinkingPause(1840));
    assert(thinkingPause(3250 + 1300));
    std::puts("Passed speaker direction, jaw thresholds, blink interruption, gaze wraparound, breath and thinking");
}
