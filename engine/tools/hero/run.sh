#!/bin/sh
# Hero tree, part 6: one view of a hero scene through tools/run_view.cjs (settle, 8 s at rest, 300 frames, screenshot).
# usage (from engine/, through the GPU lane): sh tools/hero/run.sh <tag> <scene: hero|hero200|hero_empty> <view> <port> [extra query]
# HERO_STORE=<folder of out/> names the store of another tree or build (default store_hero).
# RES=7680x4320 in the environment sets another picture size (the supersampled reference).
# Writes out/report/hero/runs/<tag>/<view>.{png,json,rgba}. The store and the hero index are served from out/site and out.
E="$(cd "$(dirname "$0")/../.." && pwd -W)"
export SITE_ROOTS="$E/out/site;$E/out"
exec node "$E/tools/run_view.cjs" "$3" "${RES:-1920x1080}" "$E/out/report/hero/runs/$1" "$4" "scene=${HERO_STORE:-store_hero}/$2.scene.json&geocards=1${5:+&$5}"
