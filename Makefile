# Проверка и сборка (Python + Node)
PY ?= python3
NODE_MODULES ?= /tmp/js/node_modules

.PHONY: test test-py test-js test-browser lint demo report clean

test: test-py test-js

test-py:
	$(PY) -m unittest discover -s tests -v

test-js:
	NODE_PATH=$(NODE_MODULES) node tests/js/harness.js
	NODE_PATH=$(NODE_MODULES) node tests/js/legacy_compare.js

# настоящий Chromium (puppeteer-core): запись, реплей, реконнект, пауза/seek
test-browser:
	NODE_PATH=$(NODE_MODULES) node tests/browser/run.js

lint:
	node --check Recorder.js
	$(PY) -m compileall -q sbrec tests

demo:
	$(PY) -m sbrec demo -o demo.sbrec --seconds 60 --v1
	$(PY) -m sbrec validate demo.sbrec || true
	$(PY) -m sbrec analyze demo.sbrec --html demo_report.html
	$(PY) -m sbrec playback demo.sbrec

report:
	$(PY) -m sbrec report demo.sbrec -o demo_report.html

clean:
	rm -rf __pycache__ sbrec/__pycache__ tests/__pycache__ demo.sbrec \
	    demo_v1.json demo_report.html clips
	rm -rf $${SBREC_OUT_DIR:-/tmp/sbrec-e2e}
