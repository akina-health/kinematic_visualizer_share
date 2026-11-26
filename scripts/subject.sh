#!/bin/sh
# Build the Constant-score dashboard for one subject from a folder of Akina Labs
# exports (<stem>.json + <stem>.landmarks.json + <stem>.mp4|webm per recording, in the
# folder or any subfolder) as one self-contained HTML. Paths may contain spaces.
#
#   scripts/subject.sh <data-dir> [out-dir] [extra kinviz-report args...]
#
# Env: UV (default uv), NO_TRANSCODE=1 to embed the original videos.
set -eu

data=${1:?usage: subject.sh <data-dir> [out-dir] [report args...]}
out=${2:-$data/out}
[ $# -ge 2 ] && shift 2 || shift 1
UV=${UV:-uv}

root=$(cd "$(dirname "$0")/.." && pwd)

# Never create output folders inside a data folder that has no recordings (e.g. a cloud
# drive that is not mounted right now): mkdir -p would leave a phantom directory tree behind.
if [ ! -d "$data" ] || [ -z "$(find "$data" -name '*.landmarks.json' -not -path '*/out/*' -not -path '*/output/*' -print -quit 2>/dev/null)" ]; then
  echo "subject.sh: no .landmarks.json recordings in $data (folder missing, empty or not synced) — nothing to do" >&2
  exit 1
fi
mkdir -p "$out"

transcode="--transcode-video"
[ "${NO_TRANSCODE:-0}" = 1 ] && transcode=""
"$UV" run --quiet --project "$root/report" kinviz-report \
  --subject-dir "$data" $transcode --out-dir "$out" "$@"
