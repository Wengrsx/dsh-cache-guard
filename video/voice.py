"""Build the voice track for the promo video.

Narration is synthesised per scene so each clip can be timed against that
scene's length, then assembled into one audio track with gaps that follow the
same scene boundaries the video uses.

Windows only: System.Speech is the only offline Chinese voice available here.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

# Scene durations must match video/render.py.
SCENES = [5.4, 6.6, 6.4, 6.6, 6.0, 5.0]

# One line per scene. Kept short on purpose: a voice that runs to the very end of
# a cut sounds rushed, and Chinese TTS reads slower than it looks on paper.
NARRATION = [
    "缓存命中率上不去，钱花在哪了？",
    "工具 schema 改几百字符，命中率掉到百分之九。",
    "能复用的、被打破的、本来就没缓存的，是三回事。",
    "每条请求一行日志，浪费多少 token 一目了然。",
    "它只观察，不改写。出错就退化成透传。",
    "开源地址在简介。别再猜钱花在哪儿了。",
]

# Speech rate per scene, tuned so the clip fits inside its scene.
RATES = [0, 1, 1, 1, 1, 1]

OUT_DIR = Path(__file__).parent / "audio"


def ffprobe_duration(path: Path) -> float:
    out = subprocess.run(
        [
            "ffprobe", "-v", "error",
            "-show_entries", "format=duration",
            "-of", "csv=p=0", str(path),
        ],
        capture_output=True, text=True, check=True,
    )
    return float(out.stdout.strip())


def synth(text: str, rate: int, out: Path) -> float:
    """Synthesise one line to a WAV file and return its duration."""
    ps = f"""
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$s.SelectVoice('Microsoft Kangkang')
$s.Rate = {rate}
$s.Volume = 100
$s.SetOutputToWaveFile('{out.as_posix()}')
$s.Speak('{text}')
$s.Dispose()
"""
    subprocess.run(
        ["powershell", "-NoProfile", "-Command", ps],
        check=True, capture_output=True,
    )
    return ffprobe_duration(out)


def main() -> None:
    OUT_DIR.mkdir(exist_ok=True)
    print(f"场景数 {len(SCENES)}, 总时长 {sum(SCENES)}s")

    clips: list[tuple[Path, float]] = []
    for index, (text, rate, scene) in enumerate(zip(NARRATION, RATES, SCENES)):
        out = OUT_DIR / f"line{index}.wav"
        duration = synth(text, rate, out)
        status = "超长" if duration > scene - 0.4 else "ok"
        print(f"  场景 {index + 1}: {duration:.2f}s / {scene}s  [{status}]  {text[:20]}…")
        clips.append((out, duration))

    # Concatenate with silence so the voice starts a little after each cut.
    silent_lead = 0.35
    parts = []
    for index, (path, duration) in enumerate(clips):
        parts.append(path)
        # Pad the tail of this scene with silence out to the scene boundary.
        gap = SCENES[index] - silent_lead - duration
        if gap < 0.1:
            gap = 0.1
        silence = OUT_DIR / f"sil{index}.wav"
        subprocess.run(
            [
                "ffmpeg", "-y", "-loglevel", "error",
                "-f", "lavfi",
                "-i", f"anullsrc=r=22050:cl=mono:d={gap:.3f}",
                str(silence),
            ],
            check=True,
        )
        parts.append(silence)

    listing = OUT_DIR / "concat.txt"
    listing.write_text(
        "\n".join(f"file '{p.name}'" for p in parts),
        encoding="utf-8",
    )
    voice = OUT_DIR / "voice.wav"
    subprocess.run(
        [
            "ffmpeg", "-y", "-loglevel", "error",
            "-f", "concat", "-safe", "0", "-i", str(listing),
            "-c", "copy", str(voice),
        ],
        cwd=OUT_DIR,
        check=True,
    )
    print(f"配音轨: {voice}  {ffprobe_duration(voice):.2f}s")


if __name__ == "__main__":
    sys.exit(main())
