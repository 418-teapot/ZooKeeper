RUST_CARGO ?= cargo
RUST_MANIFEST := tools/Cargo.toml
LLVM_COV ?= $(shell command -v llvm-cov 2>/dev/null)
LLVM_PROFDATA ?= $(shell command -v llvm-profdata 2>/dev/null)
RUST_LLVM_ENV := $(if $(and $(strip $(LLVM_COV)),$(strip $(LLVM_PROFDATA))),LLVM_COV="$(LLVM_COV)" LLVM_PROFDATA="$(LLVM_PROFDATA)")

.PHONY: rust rust-format rust-check rust-test rust-clean

rust:
	RUST_CARGO="$(RUST_CARGO)" ./scripts/rust/build.sh

rust-format:
	$(RUST_CARGO) fmt --manifest-path $(RUST_MANIFEST) --all

rust-check:
	$(RUST_CARGO) fmt --manifest-path $(RUST_MANIFEST) --all -- --check
	status=0; grep -rnE '#!?\[(allow|expect)\b' tools/ --include='*.rs' --exclude-dir=target || status=$$?; [ "$$status" -eq 1 ]
	$(RUST_CARGO) clippy --manifest-path $(RUST_MANIFEST) --workspace --all-targets --all-features -- -D warnings

rust-test:
	$(RUST_LLVM_ENV) $(RUST_CARGO) llvm-cov --manifest-path $(RUST_MANIFEST) --workspace --all-features --summary-only --fail-under-lines 90 -- --test-threads=1

rust-clean:
	$(RUST_CARGO) clean --manifest-path $(RUST_MANIFEST)
	rm -rf tools/bin tools/zweb/zweb.node
