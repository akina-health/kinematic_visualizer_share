#!/bin/sh
# Rebuilds the vendored browser bundles shipped inside the HTML template.
# Run from anywhere: `sh report/vendor/build.sh`. Requires node + npm.
set -eu
cd "$(dirname "$0")"
OUT=../src/kinviz_report/template/vendor
mkdir -p "$OUT"
npm install --no-audit --no-fund --loglevel=error
npx esbuild three-entry.js --bundle --minify --format=iife --global-name=THREE \
  --target=es2020 --legal-comments=none --outfile="$OUT/three.bundle.js"
cp node_modules/uplot/dist/uPlot.iife.min.js node_modules/uplot/dist/uPlot.min.css "$OUT/"
node -e '
const fs=require("fs");
const v=(p)=>JSON.parse(fs.readFileSync("node_modules/"+p+"/package.json","utf8")).version;
console.log(`three ${v("three")}\nuplot ${v("uplot")}\nesbuild ${v("esbuild")}\nbuilt ${new Date().toISOString().slice(0,10)}`)
' > "$OUT/VERSIONS"
ls -la "$OUT"
