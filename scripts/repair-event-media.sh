#!/usr/bin/env bash
# Dari — One-shot repair of archived camera events (same rules as src/clip.rs for new events):
#   1. re-encode clips whose resolution changes mid-stream (Google Nest previews Chrome cannot decode)
#      to constant 1280x720 H.264;
#   2. rebuild flat grey thumbnails from the clip's most detailed frame.
# Originals are copied to <events dir>/_orig/ before any change.
# Usage:
#   ./scripts/repair-event-media.sh ~/.config/maison-telemetry/events/bulle

set -euo pipefail

DIR="${1:-}"
if [ -z "$DIR" ] || [ ! -d "$DIR" ]; then
  echo "usage: $0 <events/home dir>" >&2
  exit 1
fi
ORIG="$DIR/_orig"
mkdir -p "$ORIG"

resolutions() {
  ffprobe -v error -select_streams v:0 -show_entries frame=width,height -of csv=p=0 "$1" 2>/dev/null \
    | grep -oE '^[0-9]+,[0-9]+' | sort -u | wc -l
}

is_flat() {
  local verdict
  verdict=$(ffmpeg -hide_banner -nostats -i "$1" -vf "signalstats,metadata=print:file=-" -f null - 2>/dev/null \
    | awk -F= '/YLOW/{lo=$2} /YHIGH/{hi=$2} END{print (hi-lo<12) ? "flat" : "ok"}')
  [ "$verdict" = "flat" ]
}

clips=0
thumbs=0
for mp4 in "$DIR"/*.mp4; do
  [ -e "$mp4" ] || continue
  base="$(basename "$mp4" .mp4)"
  if [ "$(resolutions "$mp4")" -gt 1 ]; then
    cp -p "$mp4" "$ORIG/$base.mp4"
    if ffmpeg -y -hide_banner -loglevel quiet -err_detect ignore_err -i "$mp4" -map '0:v:0' -map '0:a?' \
        -vf "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1" \
        -c:v libx264 -preset veryfast -crf 23 -pix_fmt yuv420p -c:a aac -b:a 96k -movflags +faststart \
        "$DIR/$base.norm.mp4"; then
      mv "$DIR/$base.norm.mp4" "$mp4"
      clips=$((clips + 1))
      echo "re-encoded $base.mp4"
    else
      rm -f "$DIR/$base.norm.mp4"
      echo "FAILED to re-encode $base.mp4 (original kept)" >&2
    fi
  fi
  jpg="$DIR/$base.jpg"
  if [ -s "$jpg" ] && is_flat "$jpg"; then
    cp -p "$jpg" "$ORIG/$base.jpg"
    tmp="$DIR/$base.thumb.jpg"
    for filter in \
      "entropy,metadata=mode=select:key=lavfi.entropy.normalized_entropy.normal.Y:value=0.62:function=greater,thumbnail=30,scale=1280:-2" \
      "thumbnail=60,scale=1280:-2"; do
      rm -f "$tmp"
      ffmpeg -y -hide_banner -loglevel quiet -i "$mp4" -vf "$filter" -frames:v 1 -q:v 3 "$tmp" || true
      [ -s "$tmp" ] && break
    done
    if [ -s "$tmp" ]; then
      mv "$tmp" "$jpg"
      thumbs=$((thumbs + 1))
      echo "rebuilt thumbnail $base.jpg"
    fi
  fi
done
echo "done: $clips clip(s) re-encoded, $thumbs thumbnail(s) rebuilt, originals in $ORIG"
