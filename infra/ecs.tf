resource "aws_ecs_cluster" "main" {
  name = var.project
}

locals {
  db_secret = aws_db_instance.main.master_user_secret[0].secret_arn
  # The pg driver reads PG* variables when DATABASE_URL is not set. The password comes from
  # the RDS-managed secret's JSON "password" key, injected by ECS at container start.
  db_env = [
    { name = "PGHOST", value = aws_db_instance.main.address },
    { name = "PGPORT", value = tostring(aws_db_instance.main.port) },
    { name = "PGDATABASE", value = "tether" },
    { name = "PGUSER", value = "tether" },
    # RDS for Postgres 16 forces TLS; the image trusts the RDS CA bundle (NODE_EXTRA_CA_CERTS).
    { name = "PGSSLMODE", value = "verify-full" },
  ]
  db_secrets = [{ name = "PGPASSWORD", valueFrom = "${local.db_secret}:password::" }]
  log_config = {
    logDriver = "awslogs"
    options = {
      awslogs-group         = aws_cloudwatch_log_group.main.name
      awslogs-region        = var.region
      awslogs-stream-prefix = "ecs"
    }
  }
  worker_image    = "${aws_ecr_repository.worker.repository_url}:${var.image_tag}"
  dashboard_image = "${aws_ecr_repository.dashboard.repository_url}:${var.image_tag}"
  public_network = {
    subnets          = aws_subnet.public[*].id
    assign_public_ip = true
  }
}

resource "aws_ecs_task_definition" "worker" {
  family                   = "${var.project}-worker"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  runtime_platform {
    cpu_architecture        = "ARM64"
    operating_system_family = "LINUX"
  }
  execution_role_arn = aws_iam_role.execution.arn
  task_role_arn      = aws_iam_role.worker_task.arn
  container_definitions = jsonencode([{
    name      = "worker"
    image     = local.worker_image
    essential = true
    # ECS sends SIGTERM, waits stopTimeout, then SIGKILL. The worker's own deadline is shorter.
    stopTimeout = 30
    environment = concat(local.db_env, [
      { name = "PROVIDER", value = var.model_provider },
      { name = "ARTIFACT_STORE", value = "s3" },
      { name = "S3_BUCKET", value = aws_s3_bucket.artifacts.bucket },
      { name = "SHUTDOWN_DEADLINE_MS", value = "25000" },
    ])
    secrets = concat(local.db_secrets, [
      { name = var.model_provider == "gemini" ? "GEMINI_API_KEY" : "ANTHROPIC_API_KEY", valueFrom = aws_secretsmanager_secret.model_api_key.arn },
      { name = "WEBHOOK_SIGNING_SECRET", valueFrom = aws_secretsmanager_secret.webhook.arn },
    ])
    logConfiguration = local.log_config
  }])
}

resource "aws_ecs_service" "worker" {
  name            = "${var.project}-worker"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.worker.arn
  desired_count   = var.worker_count
  launch_type     = "FARGATE"
  network_configuration {
    subnets          = local.public_network.subnets
    assign_public_ip = local.public_network.assign_public_ip
    security_groups  = [aws_security_group.worker.id]
  }
}

resource "aws_ecs_task_definition" "ingest" {
  family                   = "${var.project}-ingest"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  runtime_platform {
    cpu_architecture        = "ARM64"
    operating_system_family = "LINUX"
  }
  execution_role_arn = aws_iam_role.execution.arn
  task_role_arn      = aws_iam_role.ingest_task.arn
  container_definitions = jsonencode([{
    name             = "ingest"
    image            = local.worker_image
    essential        = true
    command          = ["node", "--import", "tsx", "src/ingest/main.ts"]
    environment      = concat(local.db_env, [{ name = "SQS_QUEUE_URL", value = aws_sqs_queue.enqueue.url }])
    secrets          = local.db_secrets
    logConfiguration = local.log_config
  }])
}

resource "aws_ecs_service" "ingest" {
  name            = "${var.project}-ingest"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.ingest.arn
  desired_count   = 1
  launch_type     = "FARGATE"
  network_configuration {
    subnets          = local.public_network.subnets
    assign_public_ip = local.public_network.assign_public_ip
    security_groups  = [aws_security_group.worker.id]
  }
}

resource "aws_lb" "dashboard" {
  name               = "${var.project}-dashboard"
  load_balancer_type = "application"
  subnets            = aws_subnet.public[*].id
  security_groups    = [aws_security_group.alb.id]
}

resource "aws_lb_target_group" "dashboard" {
  name        = "${var.project}-dashboard"
  port        = 3100
  protocol    = "HTTP"
  target_type = "ip"
  vpc_id      = aws_vpc.main.id
  health_check {
    path    = "/"
    matcher = "200"
  }
}

# HTTP only: HTTPS needs a domain and an ACM certificate, which this project does not own.
resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.dashboard.arn
  port              = 80
  protocol          = "HTTP"
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.dashboard.arn
  }
}

resource "aws_ecs_task_definition" "dashboard" {
  family                   = "${var.project}-dashboard"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  runtime_platform {
    cpu_architecture        = "ARM64"
    operating_system_family = "LINUX"
  }
  execution_role_arn = aws_iam_role.execution.arn
  task_role_arn      = aws_iam_role.dashboard_task.arn
  container_definitions = jsonencode([{
    name             = "dashboard"
    image            = local.dashboard_image
    essential        = true
    portMappings     = [{ containerPort = 3100, protocol = "tcp" }]
    environment      = local.db_env
    secrets          = local.db_secrets
    logConfiguration = local.log_config
  }])
}

resource "aws_ecs_service" "dashboard" {
  name            = "${var.project}-dashboard"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.dashboard.arn
  desired_count   = 1
  launch_type     = "FARGATE"
  network_configuration {
    subnets          = local.public_network.subnets
    assign_public_ip = local.public_network.assign_public_ip
    security_groups  = [aws_security_group.dashboard.id]
  }
  load_balancer {
    target_group_arn = aws_lb_target_group.dashboard.arn
    container_name   = "dashboard"
    container_port   = 3100
  }
  depends_on = [aws_lb_listener.http]
}
