# Проверка и прогоны (только Node + браузер)

NODE_MODULES ?= /tmp/js/node_modules
SBREC_OUT_DIR ?= /tmp/sbrec-e2e

.PHONY: test test-js test-format test-browser lint clean

# всё, что не требует браузера
test: test-js test-format

test-js:
	NODE_PATH=$(NODE_MODULES) node tests/js/harness.js
	NODE_PATH=$(NODE_MODULES) node tests/js/legacy_compare.js

# формат .sbrec на эталонной записи (gzip, порядок, приватность)
test-format:
	node tests/js/format.js

# настоящий Chromium: запись, реплей, реконнект, пауза/seek (61 проверка)
test-browser:
	NODE_PATH=$(NODE_MODULES) node tests/browser/run.js

lint:
	node --check Recorder.js
	node --check "Recorder(disabled).js"
	node --check tests/lib/rec_check.js
	node --check tests/js/format.js
	node --check tests/js/harness.js
	node --check tests/js/legacy_compare.js
	node --check tests/browser/rig.js
	node --check tests/browser/run.js
	node --check tests/browser/ws_server.js
	node --check tests/browser/site_client.js

clean:
	rm -rf $(SBREC_OUT_DIR)
