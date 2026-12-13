"""Build a light sound-effects track for the promo video.

No music bed and no narration: the video explains itself with subtitles. What is
left is a soft cue at each scene cut, plus one rising tone under the closing
scene, so the result does not feel like a silent GIF.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

# Must match the scene boundaries in render.py.
SCENES = [5.4, 6.6, 6.4, 6.6, 6.0, 5.0]
TOTAL = sum(SCENES)
SR = 44100

OUT = Path(__file__).parent / "audio"


def run(args: list[str]) -> None:
    subprocess.run(args, check=True, capture_output=True)


def chime(path: Path, base: float = 880.0) -> None:
    """A two-note bell: a pure root with a quiet fifth above it."""
    run([
        "ffmpeg", "-y", "-loglevel", "error",
        "-f", "lavfi", "-i", f"sine=frequency={base}:duration=0.9",
        "-f", "lavfi", "-i", f"sine=frequency={base * 1.5}:duration=0.9",
        "-filter_complex",
        "[0:a]volume=0.42[a0];[1:a]volume=0.18[a1];"
        "[a0][a1]amix=inputs=2:normalize=0,"
        "afade=t=in:st=0:d=0.01,afade=t=out:st=0.05:d=0.85:curve=exp",
        "-ar", str(SR), "-ac", "1", str(path),
    ])


def riser(path: Path) -> None:
    """A slow swell for the closing card."""
    run([
        "ffmpeg", "-y", "-loglevel", "error",
        "-f", "lavfi", "-i", f"sine=frequency=220:duration=2.6",
        "-filter_complex",
        "volume=0.26,afade=t=in:st=0:d=1.4:curve=exp,afade=t=out:st=2.0:d=0.6",
        "-ar", str(SR), "-ac", "1", str(path),
    ])


def main() -> int:
    OUT.mkdir(exist_ok=True)
    cue = OUT / "cue.wav"
    swell = OUT / "swell.wav"
    chime(cue)
    riser(swell)

    # Place one cue at every scene boundary except the very first frame, and the
    # swell under the last scene.
    inputs: list[str] = ["-f", "lavfi", "-i", f"anullsrc=r={SR}:cl=mono:d={TOTAL:.2f}"]
    filters = ["[0:a]anull[base]"]
    labels = ["[base]"]
    idx = 1

    starts = []
    acc = 0.0
    for dur in SCENES:
        starts.append(acc)
        acc += dur

    for start in starts[1:]:
        inputs += ["-i", str(cue)]
        delay = int(start * 1000)
        filters.append(f"[{idx}:a]adelay={delay}|{delay}[c{idx}]")
        labels.append(f"[c{idx}]")
        idx += 1

    # Swell starts just before the final scene.
    inputs += ["-i", str(swell)]
    delay = int(starts[-1] * 1000)
    filters.append(f"[{idx}:a]adelay={delay}|{delay}[c{idx}]")
    labels.append(f"[c{idx}]")

    filters.append(
        "".join(labels) + f"amix=inputs={len(labels)}:normalize=0:dropout_transition=0,"
        f"alimiter=limit=0.9,apad=whole_dur={TOTAL:.2f}[out]"
    )

    out = OUT / "sfx.wav"
    run([
        "ffmpeg", "-y", "-loglevel", "error",
        *inputs,
        "-filter_complex", ";".join(filters),
        "-map", "[out]",
        "-ar", str(SR), "-ac", "1", "-t", f"{TOTAL:.2f}",
        str(out),
    ])
    print(f"音效轨: {out}  {TOTAL:.2f}s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
