.PHONY: host-test

host-test: $(TS_STAMP)
	bun tests/host/pi/run.ts
	bun tests/host/opencode/run.ts
	bun tests/host/antigravity/run.ts
