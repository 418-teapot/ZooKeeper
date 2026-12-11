TS_STAMP := node_modules/.stamp

.PHONY: ts-deps ts-format ts-check ts-test

$(TS_STAMP): bun.lock package.json
	bun install && touch $(TS_STAMP)

ts-deps: $(TS_STAMP)

ts-format: $(TS_STAMP)
	bunx biome check --error-on-warnings --write src/ tests/

ts-check: $(TS_STAMP)
	bunx biome check --error-on-warnings src/ tests/
	bunx tsc --noEmit

ts-test: $(TS_STAMP) rust
	./scripts/ts/test.sh
