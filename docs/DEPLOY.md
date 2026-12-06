# Deploying to AWS

> **Not yet deployed.** CI runs `terraform fmt -check` and `terraform validate` on every
> push. The stack has not been applied to a real account. The cost figures below are
> estimates from published prices, not a bill.

## What gets created

`infra/` creates:
- a VPC: 2 public subnets and 2 private subnets, with no NAT gateway
- RDS Postgres 16 on `db.t4g.micro`, in the private subnets
- ECS Fargate services on ARM64, 0.25 vCPU / 0.5 GB each: 2 workers, 1 SQS ingester and the dashboard
- an Application Load Balancer that admits only `dashboard_allowed_cidr`
- an SQS queue with a dead-letter queue
- an S3 bucket for artifacts
- Secrets Manager secrets for the model API key and webhook secret (the database password is managed by RDS)
- a CloudWatch log group, with 7-day retention

## Steps

Prerequisites: an AWS account with the CLI configured, Terraform ≥ 1.9, and Docker with buildx.

```bash
make deploy DASHBOARD_CIDR=$(curl -s https://checkip.amazonaws.com)/32
aws secretsmanager put-secret-value --secret-id tether/model-api-key --secret-string "$ANTHROPIC_API_KEY"
aws ecs update-service --cluster tether --service tether-worker --force-new-deployment
terraform -chdir=infra output dashboard_url

# send work through the queue
aws sqs send-message --queue-url "$(terraform -chdir=infra output -raw enqueue_queue_url)" \
  --message-body '{"goal":"Write report.md summarising agent_run_stats","budgetUsd":0.25}'

make destroy        # the same day
```

## Estimated cost of one day

These are us-east-1 on-demand list prices as I understand them, not measured. **Check the
AWS Pricing Calculator before you apply**, because prices change and free-tier eligibility
depends on your account's age and plan.

| Resource | Basis | ≈ per day |
|---|---|---|
| 4 Fargate tasks (2 workers, ingester, dashboard), ARM64, 0.25 vCPU + 0.5 GB | ~$0.0099/hour each | $0.95 |
| RDS db.t4g.micro + 20 GB gp3 | ~$0.016/hour + storage | $0.45 |
| Application Load Balancer | ~$0.0225/hour + minimal LCU | $0.60 |
| Public IPv4 addresses (4 tasks + 2 ALB) | ~$0.005/hour each | $0.72 |
| Secrets Manager (3 secrets), SQS, S3, CloudWatch at demo volume | | < $0.05 |
| **Total, excluding model API calls** | | **≈ $2.75/day** |

**Where this is not free tier.** RDS micro instances and some ALB hours are free-tier
eligible on qualifying accounts. Fargate, public IPv4 addresses and Secrets Manager are not.
**The biggest cost avoided:** a NAT gateway (~$1.08/day plus data processing), which is
why tasks run in public subnets with no inbound rules instead.

To keep it cheaper for a demo, set `worker_count = 1` and run `make destroy` when you
are done. Leaving the stack up for a month costs about 30 times the daily figure.
