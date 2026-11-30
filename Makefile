.PHONY: test build lint

test build lint:
	npm --prefix processor run $@
	npm --prefix enabler run $@
