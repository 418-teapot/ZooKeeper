FLOWS := py ts rust host release

.DEFAULT_GOAL := all

.PHONY: all format check build test clean release

all: check build test
format: py-format ts-format rust-format
check: py-check ts-check rust-check
build: rust
test: py-test rust-test ts-test host-test
clean: rust-clean release-clean
	rm -rf build
release: release-package

include $(addsuffix /flow.mk,$(addprefix scripts/,$(FLOWS)))
