# Kinematic visualizer pipeline: Akina Labs export (angles + 3-D landmarks) -> HTML report (Python).
#
#   make subject      one Constant-score dashboard for the recordings in DATA (DATA/out/<subject>.constant.html)
#   make demo         alias of subject
#   make test         Python + JS unit tests
#   make e2e          build the dashboard and open it in headless Chrome
#   make vendor       rebuild the vendored three.js / uPlot bundles (needs node + npm)

DATA    ?= sample_data
OUT     ?= $(DATA)/out
SUBJECT ?= $(shell ls "$(DATA)"/*.landmarks.json 2>/dev/null | head -n 1 | xargs -n1 basename 2>/dev/null | cut -d_ -f1)
UV      ?= uv
export UV

# subject.sh passes DATA/OUT quoted so that they may contain spaces.
SUBJECT_SH = sh scripts/subject.sh "$(DATA)" "$(OUT)"

.PHONY: all subject demo test test-py test-js e2e vendor clean

all: subject

subject demo:
	@$(SUBJECT_SH)

test: test-py test-js

test-py:
	cd report && $(UV) run --quiet --group dev pytest -q

test-js:
	node --test report/tests/js/metrics.test.mjs
	@for f in report/src/kinviz_report/template/*.js; do node --check $$f; done

e2e: subject
	node report/tests/e2e/run_chrome.mjs "$(OUT)/$(SUBJECT).constant.html" "$(OUT)/$(SUBJECT).constant.png"

vendor:
	sh report/vendor/build.sh

clean:
	rm -rf "$(OUT)"
