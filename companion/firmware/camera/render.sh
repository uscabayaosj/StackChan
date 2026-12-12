#!/bin/bash
set -eu
here=$(cd "$(dirname "$0")" && pwd)
src="$here/../plush-motion"
export FW=$(cd "$1" && pwd)
mkdir -p "$2"
cd "$2"
mkdir -p stackchan/utils frames
cp -R "$src/host" .
cp "$src/CMakeLists.txt" "$here/test.inc" .
cp -R "$FW/main/stackchan/avatar" stackchan/
cp "$FW/main/stackchan/utils/object_pool.h" stackchan/utils/
sed '/check(a.playPhotoShutter()/,/PASS shutter/c\
#include "test.inc"
' "$src/main.cpp" > main.cpp
sed -e 's/^#define LV_COLOR_DEPTH 32/#define LV_COLOR_DEPTH 16/' -e '/^#define LV_COLOR_DEPTH /a\
#define LV_DEF_REFR_PERIOD 33
' "$FW/tools/ui_sim/lv_conf.h" >lv_conf.h
cat >embedded.S <<ASM
.section __TEXT,__const
.p2align 4
.global _binary_saoirse_plush_bin_start
_binary_saoirse_plush_bin_start:
.incbin "$FW/main/assets/saoirse_plush.bin"
.global _binary_saoirse_plush_bin_end
_binary_saoirse_plush_bin_end:
.global _binary_saoirse_giggle_ogg_start
_binary_saoirse_giggle_ogg_start:
.incbin "$FW/main/assets/sfx/saoirse_giggle.ogg"
.global _binary_saoirse_giggle_ogg_end
_binary_saoirse_giggle_ogg_end:
ASM
cmake -G Ninja -S . -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build --target capture --parallel 6
./build/capture frames
