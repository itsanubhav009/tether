.PHONY: up down migrate test lint typecheck chaos worker check

up:
	docker compose up -d postgres
down:
	docker compose down -v
migrate:
	pnpm migrate
test:
	pnpm test
lint:
	pnpm lint
typecheck:
	pnpm typecheck
check: typecheck lint test
worker:
	pnpm worker
chaos:
	pnpm chaos
