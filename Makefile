.PHONY: up down migrate test lint typecheck chaos worker check deploy destroy infra-check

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

# --- AWS: costs real money while it exists. Read docs/DEPLOY.md first. -------------
TF ?= terraform
REGION ?= us-east-1
TAG ?= $(shell git rev-parse --short HEAD)
WORKER_REPO = $(shell cd infra && $(TF) output -raw worker_repository_url 2>/dev/null)
DASHBOARD_REPO = $(shell cd infra && $(TF) output -raw dashboard_repository_url 2>/dev/null)
TFVARS = -var image_tag=$(TAG) -var dashboard_allowed_cidr=$(DASHBOARD_CIDR)

infra-check:
	cd infra && $(TF) fmt -check -recursive && $(TF) init -backend=false -input=false && $(TF) validate

# Two applies: the image repositories must exist before images can be pushed to them.
deploy:
	@test -n "$(DASHBOARD_CIDR)" || (echo "set DASHBOARD_CIDR=<your-ip>/32" && exit 1)
	cd infra && $(TF) init -input=false
	cd infra && $(TF) apply -input=false -auto-approve $(TFVARS) -target=aws_ecr_repository.worker -target=aws_ecr_repository.dashboard
	$(MAKE) push TAG=$(TAG)
	cd infra && $(TF) apply -input=false -auto-approve $(TFVARS)
	@echo "Store the model API key: aws secretsmanager put-secret-value --secret-id tether/model-api-key --secret-string <key>"

push:
	aws ecr get-login-password --region $(REGION) | docker login --username AWS --password-stdin $(firstword $(subst /, ,$(WORKER_REPO)))
	docker buildx build --platform linux/arm64 -t $(WORKER_REPO):$(TAG) --push .
	docker buildx build --platform linux/arm64 -f dashboard/Dockerfile -t $(DASHBOARD_REPO):$(TAG) --push .

destroy:
	cd infra && $(TF) destroy -input=false -auto-approve -var dashboard_allowed_cidr=127.0.0.1/32
