# Pico face detector

The C runtime and frontal-face cascade come from the [upstream pico repository](https://github.com/nenadmarkus/pico/tree/7d550c78b2c31a4e1dfc5bcdfe9da013297b5cc8/rnt) at commit `7d550c78b2c31a4e1dfc5bcdfe9da013297b5cc8`. The accompanying MIT license covers this distribution. The two cascade threshold locals are initialized for the ESP compiler’s empty-forest check. The ESP-IDF component embeds the cascade in read-only flash. Saoirse uses the upright classifier and groups detections in the firmware.
