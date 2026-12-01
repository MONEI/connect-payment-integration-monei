.PHONY: test build lint e2e-start e2e e2e-stop

test build lint:
	npm --prefix processor run $@
	npm --prefix enabler run $@
	npm --prefix events run $@

e2e-start:
	bash e2e/scripts/start.sh

e2e:
	npm --prefix e2e ci
	npm --prefix e2e exec -- playwright install chromium
	npm --prefix e2e test

e2e-stop:
	bash e2e/scripts/stop.sh
