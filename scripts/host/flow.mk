.PHONY: host-test

host-test: ts-deps
	bun tests/host/pi/run.ts
	bun tests/host/opencode/run.ts
	bun tests/host/antigravity/run.ts
