#!/bin/bash
# Render two prepared firmware trees on a Mac with one LVGL configuration.
set -euo pipefail
if (( $# < 2 || $# > 3 )); then
  echo "Usage: $0 /path/to/1.6.34/firmware /path/to/1.6.35/firmware [firmware-with-managed-components]" >&2
  exit 2
fi
here=$(cd "$(dirname "$0")" && pwd)
base=$(cd "$1" && pwd)
latest=$(cd "$2" && pwd)
export FW=$(cd "${3:-$1}" && pwd)
skin=main/stackchan/avatar/skins/saoirse
test -f "$base/$skin/plush_frames.h"
test -f "$latest/$skin/plush_motion.h"
test -f "$FW/managed_components/lvgl__lvgl/CMakeLists.txt"
test -f "$FW/components/smooth_ui_toolkit/CMakeLists.txt"
work=$(mktemp -d "${TMPDIR:-/private/tmp}/saoirse-lvgl.XXXXXXXX")
echo "Rendering under $work"
cd "$work"
export TMPDIR="$work" CLANG_MODULE_CACHE_PATH="$work/clang-cache"
cp "$here"/{CMakeLists.txt,compare.py,main.cpp} .
cp -R "$here/host" .
mkdir -p stackchan/utils
cp -R "$base/main/stackchan/avatar" stackchan/
cp "$base/main/stackchan/utils/object_pool.h" stackchan/utils/
cp "$base/main/assets/sfx/saoirse_giggle.ogg" .
cmp "$latest/$skin/saoirse.h" "$base/$skin/saoirse.h"
cmp "$latest/main/assets/sfx/saoirse_giggle.ogg" saoirse_giggle.ogg
cmp "$latest/main/assets/saoirse_plush.bin" "$base/main/assets/saoirse_plush.bin"
sed -e 's/^#define LV_COLOR_DEPTH 32/#define LV_COLOR_DEPTH 16/' -e '/^#define LV_COLOR_DEPTH /a\
#define LV_DEF_REFR_PERIOD 33
' "$base/tools/ui_sim/lv_conf.h" >lv_conf.h

render_version() {
  local tag=$1 source=$2
  mkdir -p "$tag"/{full,repeat}
  cp "$source/$skin"/{saoirse.cpp,plush_frames.h} "$tag/"
  cp "$source/main/assets/saoirse_plush.bin" "$tag/"
  cp "$tag"/{saoirse.cpp,plush_frames.h} stackchan/avatar/skins/saoirse/
  if [[ "$tag" = candidate ]]; then
    cp "$source/$skin/plush_motion.h" stackchan/avatar/skins/saoirse/
  fi
  cat >embedded.S <<EOT
.section __TEXT,__const
.p2align 4
.global _binary_saoirse_plush_bin_start
_binary_saoirse_plush_bin_start:
.incbin "$work/$tag/saoirse_plush.bin"
.global _binary_saoirse_plush_bin_end
_binary_saoirse_plush_bin_end:
.global _binary_saoirse_giggle_ogg_start
_binary_saoirse_giggle_ogg_start:
.incbin "$work/saoirse_giggle.ogg"
.global _binary_saoirse_giggle_ogg_end
_binary_saoirse_giggle_ogg_end:
EOT
  {
    cmake -G Ninja -S . -B build -DCMAKE_BUILD_TYPE=Release &&
    cmake --build build --target capture --parallel 6
  } >"$tag/build.log" 2>&1 || { tail -40 "$tag/build.log"; return 1; }
  ./build/capture "$tag" 2>"$tag/events.log" | tee "$tag/report.log"
  ./build/capture "$tag/full" force >"$tag/full/report.log" 2>"$tag/full/events.log"
  ./build/capture "$tag/repeat" repeat >"$tag/repeat/report.log" 2>"$tag/repeat/events.log"
}
render_version baseline "$base"
render_version candidate "$latest"
python3 -B compare.py | tee comparison.log
echo "Captures and measurements under $work"
