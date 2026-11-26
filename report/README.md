# kinviz-report

Assembles one self-contained HTML report from an Akina Labs export (`.json` + `.landmarks.json`) and an `.mp4`.

```sh
uv run kinviz-report --json T.json --video T.mp4 --out T.html   # T.landmarks.json next to T.json
uv run --group dev pytest            # Python unit tests
node --test tests/js/metrics.test.mjs
node tests/e2e/run_chrome.mjs T.html shot.png
```

## Structure

* `src/kinviz_report/labs.py` — reads an Akina Labs export into the base dataset the template uses.
* `build.py` — converts each clip, probes the video (ffprobe), runs checks, base64-embeds the
  videos, substitutes the template.
* `assemble.py` — single-pass `{{PLACEHOLDER}}` substitution with `</script>`/`<` escaping.
* `video.py`, `checks.py` — metadata and pass/warn/fail rules.
* `template/index.html`, `style.css` — page skeleton and theme tokens (light + dark).
* `template/app.js` — playback clock, three.js viewer, 2-D overlay, uPlot charts, status. Generic.
* `template/helpers.js` — helper library for metrics (stable API).
* `template/metrics.js` — **the output layer**; edit this to change what is shown.
* `template/vendor/` — committed three.js (+GLTFLoader, OrbitControls) IIFE bundle and uPlot,
  rebuilt with `sh vendor/build.sh` (pins in `vendor/package.json`).

## Output-layer API

```js
computeMetrics(data, H) -> { panels, summary, events }
Panel   = { id, title, unit, kind?: 'line'|'trajectory', group?, description?, yRange?,
            series: [{ name, values: Float64Array(N), side?: 'left'|'right' }], events? }
Summary = { label, value, unit?, side?, frame?, digits? }
Event   = { name, frame, time_s, side? }
```

Series colours: right = orange, left = aqua, unsided series follow a fixed categorical order.
Clicking a chart, a summary row, an event chip or the timeline seeks video, 3-D view and cursors.
