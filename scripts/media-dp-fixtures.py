#!/usr/bin/env python3
"""生成并记录 D-P 合成夹具 manifest；不读取用户媒体，不修改生产代码。"""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys

if not __debug__:
    raise RuntimeError("禁止 Python -O 跳过验收")


def sha(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def run(command, *, timeout=120):
    return subprocess.run(command, capture_output=True, timeout=timeout)


def video_recipe(duration: float, *, width: int, height: int, fps: int, group: int, extra=None):
    args = ["-nostdin", "-v", "error", "-f", "lavfi", "-i", f"testsrc2=s={width}x{height}:r={fps}:d={duration}",
            "-an", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "28", "-threads", "1",
            "-g", str(group), "-pix_fmt", "yuv420p", "-fflags", "+bitexact", "-flags:v", "+bitexact", "-map_metadata", "-1"]
    if extra:
        args += extra
    return args


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--manifest", type=Path)
    parser.add_argument("--ffmpeg", default=shutil.which("ffmpeg"))
    parser.add_argument("--ffprobe", default=shutil.which("ffprobe"))
    args = parser.parse_args()
    if not args.ffmpeg or not args.ffprobe:
        parser.error("需要可执行的 ffmpeg 和 ffprobe")
    ffmpeg, ffprobe = str(Path(args.ffmpeg).resolve()), str(Path(args.ffprobe).resolve())
    out = args.output_dir.resolve()
    if out.exists():
        if not out.is_dir() or any(out.iterdir()):
            parser.error("输出目录必须不存在或为空")
    else:
        out.mkdir(parents=True)
    manifest_path = (args.manifest or (out / "manifest.json")).resolve()
    if manifest_path.exists():
        parser.error("manifest 已存在；禁止覆盖冻结记录")
    manifest_path.parent.mkdir(parents=True, exist_ok=True)

    def ffmpeg_version(command):
        return run([command, "-version"], timeout=5).stdout.decode("utf-8", "replace").splitlines()[0]

    def generate(name, recipe, timeout=120):
        path = out / name
        result = run([ffmpeg, "-y", *recipe, str(path)], timeout=timeout)
        if result.returncode != 0:
            raise RuntimeError(f"生成 {name} 失败：{result.stderr.decode('utf-8', 'replace')[:200]}")
        return path

    def probe(path):
        result = run([ffprobe, "-v", "error", "-show_entries",
                      "format=duration,size,format_name:stream=index,codec_type,codec_name,width,height,r_frame_rate,nb_frames,avg_frame_rate,sample_aspect_ratio:stream_side_data=rotation",
                      "-of", "json", str(path)], timeout=30)
        return json.loads(result.stdout) if result.returncode == 0 else {"error": result.stderr.decode("utf-8", "replace")[:200]}

    fixtures = []

    def add(identifier, path, kind, recipe):
        entry = {"id": identifier, "file": path.name, "kind": kind, "recipe": recipe,
                 "bytes": path.stat().st_size, "sha256": sha(path)}
        if kind != "damaged":
            entry["probe"] = probe(path)
        fixtures.append(entry)
        print(identifier, entry["bytes"], entry["sha256"][:12])

    add("short", generate("short.mp4", video_recipe(3, width=320, height=180, fps=30, group=30)), "video", video_recipe(3, width=320, height=180, fps=30, group=30))
    add("hfr60", generate("hfr60.mp4", video_recipe(60, width=640, height=360, fps=60, group=120)), "video", video_recipe(60, width=640, height=360, fps=60, group=120))
    add("longgop", generate("longgop.mp4", video_recipe(30, width=640, height=360, fps=30, group=900, extra=["-keyint_min", "900", "-sc_threshold", "0"])), "video",
        video_recipe(30, width=640, height=360, fps=30, group=900, extra=["-keyint_min", "900", "-sc_threshold", "0"]))
    add("five_min", generate("five_min.mp4", video_recipe(300, width=480, height=270, fps=15, group=30)), "video", video_recipe(300, width=480, height=270, fps=15, group=30))
    vfr_recipe = ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=2",
                  "-vf", "select='if(lt(t,0.5),1,not(mod(n,2)))'", "-fps_mode", "vfr", "-an",
                  "-c:v", "libx264", "-preset", "ultrafast", "-crf", "28", "-threads", "1", "-g", "60",
                  "-pix_fmt", "yuv420p", "-fflags", "+bitexact", "-flags:v", "+bitexact", "-map_metadata", "-1"]
    add("vfr", generate("vfr.mp4", vfr_recipe), "video", vfr_recipe)
    rotated_base = generate("rotated-base.mp4", video_recipe(2, width=320, height=180, fps=30, group=30))
    rotated_recipe = ["-nostdin", "-v", "error", "-display_rotation", "90", "-i", str(rotated_base), "-c", "copy",
                      "-fflags", "+bitexact", "-flags:v", "+bitexact", "-map_metadata", "-1"]
    rotated = generate("rotated.mp4", rotated_recipe)
    rotated_base.unlink()
    add("rotated", rotated, "video", ["-display_rotation", "90", "-i", "short-base.mp4", "-c", "copy"])
    add("audio_only", generate("audio_only.wav", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
                                                  "-c:a", "pcm_s16le", "-fflags", "+bitexact", "-flags:a", "+bitexact", "-map_metadata", "-1"]), "audio",
        ["-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:a", "pcm_s16le"])
    short_data = (out / "short.mp4").read_bytes()[:256]
    damaged = out / "damaged.mp4"
    damaged.write_bytes(short_data)
    add("damaged", damaged, "damaged", ["first 256 bytes of short.mp4"])
    image_recipe = ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=1:d=1",
                    "-frames:v", "1", "-c:v", "png", "-fflags", "+bitexact", "-flags:v", "+bitexact", "-map_metadata", "-1"]
    add("image_large", generate("image_large.png", image_recipe), "image", image_recipe)

    manifest = {
        "schemaVersion": 1,
        "recordedAt": datetime.now(timezone.utc).isoformat(),
        "toolchain": {
            "ffmpeg": ffmpeg_version(ffmpeg),
            "ffprobe": ffmpeg_version(ffprobe),
            "python": platform.python_version(),
            "platform": platform.platform(),
            "machine": platform.machine(),
        },
        "policy": {
            "containsUserMedia": False,
            "note": "合成夹具仅用于 D-P 正式测试；生成后记录摘要，不可事后修改配方仍沿用旧 manifest",
        },
        "fixtures": fixtures,
    }
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"manifest": str(manifest_path), "fixtures": len(fixtures)}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
