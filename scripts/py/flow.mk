PY_RUFF ?= uv run ruff
PY_PYTEST ?= uv run pytest
PY_PATHS := install.py installer tests/installer

.PHONY: py-format py-check py-test

py-format:
	$(PY_RUFF) check --fix $(PY_PATHS)
	$(PY_RUFF) format $(PY_PATHS)

py-check:
	$(PY_RUFF) check $(PY_PATHS)
	$(PY_RUFF) format --check $(PY_PATHS)

py-test:
	$(PY_PYTEST) tests/installer/ -v
