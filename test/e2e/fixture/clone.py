"""Reads story.txt with your own voice. Usage: python clone.py story.txt out.wav"""
import re
import sys
from pathlib import Path

import torch
import torchaudio
from TTS.api import TTS

VOICE = sorted(Path("voice").glob("*.wav"))  # three clips, 8 to 12 s, 24 kHz mono
RATE = 24_000


def sentences(text, limit=240):
    chunk = ""
    for part in re.split(r"(?<=[.!?…])\s+", " ".join(text.split())):
        if chunk and len(chunk) + len(part) > limit:
            yield chunk
            chunk = ""
        chunk = f"{chunk} {part}".strip()
    if chunk:
        yield chunk


def main(source, target, language="de"):
    if not VOICE:
        sys.exit("Put your reference clips into ./voice first (see prepare.sh).")
    device = "cuda" if torch.cuda.is_available() else "cpu"
    tts = TTS("tts_models/multilingual/multi-dataset/xtts_v2").to(device)
    pause = torch.zeros(int(RATE * 0.12))
    audio = []
    for s in sentences(Path(source).read_text(encoding="utf-8")):
        wav = tts.tts(text=s, speaker_wav=[str(v) for v in VOICE], language=language, temperature=0.65, repetition_penalty=5.0)
        audio += [torch.tensor(wav), pause]
    torchaudio.save(target, torch.cat(audio).unsqueeze(0), RATE)


if __name__ == "__main__":
    main(*sys.argv[1:4])
