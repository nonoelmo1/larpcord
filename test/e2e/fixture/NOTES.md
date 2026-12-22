# Local voice clone, notes

Goal: narrate short story videos with my own voice, offline, no API costs.

- Model: XTTS-v2 through the `coqui-tts` package (the maintained fork, the old `TTS` package breaks on Python 3.12), Python 3.11, 8 GB VRAM is enough.
- First tries sounded like a fridge. Reason 1: the reference clip was an MP3 from my phone, 16 kHz with room echo. Reason 2: one single 60 second clip.
- What fixed it: three clean clips of 8 to 12 seconds, WAV, 24 kHz, mono, recorded under a blanket, silence trimmed, loudness normalized to -20 LUFS (`prepare.sh`).
- temperature 0.65 and repetition_penalty 5.0. At 0.85 it starts to mumble at the end of sentences.
- Text longer than about 250 characters gets cut off or repeated. Split into sentences, join with 120 ms silence.
- German: write out numbers as words, otherwise it reads them in English.
- Speeding up with `speed=1.1` in the model sounded metallic. ffmpeg `atempo=1.08` afterwards is clean.
