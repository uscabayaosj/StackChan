// Compile with -std=c++17 -I/path/to/patched/firmware/main
#include "hal/companion_poll.h"

#include <cassert>
#include <iostream>
#include <string>

int main()
{
    using companion_poll::emptyDelayMs;
    using companion_poll::retrySeconds;

    assert(retrySeconds("6") == 6);
    assert(retrySeconds("10") == 10);
    assert(retrySeconds(" \t006 \t") == 6);
    assert(retrySeconds("120") == 10);
    assert(retrySeconds(std::string(4096, '9').c_str()) == 10);
    assert(retrySeconds(nullptr) == 0);
    for (const char* invalid : {"", "0", " \t", "-3", "1.5", "6 s", "10\r\n", "1 0", "990z"}) {
        assert(retrySeconds(invalid) == 0);
    }

    // Explicit delays start when a response arrives. Missing hints take the
    // time already spent in the poll into account, including a full long poll.
    assert(emptyDelayMs(retrySeconds("6"), false, 150'000) == 6000);
    assert(emptyDelayMs(retrySeconds("60"), false, 150'000) == 10000);
    assert(emptyDelayMs(0, false, 0) == 6000);
    assert(emptyDelayMs(0, false, 250'000) == 5750);
    assert(emptyDelayMs(0, false, 5'999'999) == 1);
    assert(emptyDelayMs(0, false, 6'000'000) == 0);
    assert(emptyDelayMs(0, false, 7'500'000) == 0);
    for (int seconds : {0, 1, 6, 10}) {
        assert(emptyDelayMs(seconds, true, 150'000) == 180);
    }

    std::cout << "Companion polling regression checks passed.\n";
}
