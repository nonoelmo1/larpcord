#!/bin/sh
# Turns any recording into a usable reference clip: ./prepare.sh raw.m4a voice/01.wav
set -e
ffmpeg -y -i "$1" -af "silenceremove=1:0:-45dB,areverse,silenceremove=1:0:-45dB,areverse,loudnorm=I=-20:TP=-2" -t 12 -ar 24000 -ac 1 "$2"
