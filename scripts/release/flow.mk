.PHONY: release-package release-clean

release-package:
	./scripts/release/package.sh

release-clean:
	rm -rf build/release
