resource "aws_db_subnet_group" "main" {
  name       = var.project
  subnet_ids = aws_subnet.private[*].id
}

resource "aws_db_instance" "main" {
  identifier     = var.project
  engine         = "postgres"
  engine_version = "16"
  instance_class = "db.t4g.micro"
  db_name        = "tether"
  username       = "tether"
  # RDS generates the password and keeps it in Secrets Manager; it never appears in state.
  manage_master_user_password = true
  allocated_storage           = 20
  storage_type                = "gp3"
  storage_encrypted           = true
  db_subnet_group_name        = aws_db_subnet_group.main.name
  vpc_security_group_ids      = [aws_security_group.db.id]
  publicly_accessible         = false
  multi_az                    = false
  backup_retention_period     = 1
  skip_final_snapshot         = true
  deletion_protection         = false
  apply_immediately           = true
}

resource "random_id" "suffix" {
  byte_length = 4
}

resource "aws_s3_bucket" "artifacts" {
  bucket        = "${var.project}-artifacts-${random_id.suffix.hex}"
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "artifacts" {
  bucket                  = aws_s3_bucket.artifacts.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_sqs_queue" "dlq" {
  name                      = "${var.project}-enqueue-dlq"
  message_retention_seconds = 1209600
}

# The enqueue path: producers send {"goal", "budgetUsd", "maxSteps"}; the ingester turns each
# message into a run. A message that fails 3 times moves to the dead-letter queue.
resource "aws_sqs_queue" "enqueue" {
  name                       = "${var.project}-enqueue"
  visibility_timeout_seconds = 60
  receive_wait_time_seconds  = 20
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.dlq.arn
    maxReceiveCount     = 3
  })
}

resource "aws_secretsmanager_secret" "model_api_key" {
  name                    = "${var.project}/model-api-key"
  description             = "Set after apply: aws secretsmanager put-secret-value --secret-id tether/model-api-key --secret-string <key>"
  recovery_window_in_days = 0
}

resource "random_password" "webhook" {
  length  = 48
  special = false
}

resource "aws_secretsmanager_secret" "webhook" {
  name                    = "${var.project}/webhook-signing-secret"
  recovery_window_in_days = 0
}

resource "aws_secretsmanager_secret_version" "webhook" {
  secret_id     = aws_secretsmanager_secret.webhook.id
  secret_string = random_password.webhook.result
}

resource "aws_cloudwatch_log_group" "main" {
  name              = "/ecs/${var.project}"
  retention_in_days = 7
}

resource "aws_ecr_repository" "worker" {
  name         = "${var.project}-worker"
  force_delete = true
}

resource "aws_ecr_repository" "dashboard" {
  name         = "${var.project}-dashboard"
  force_delete = true
}

resource "aws_ecr_lifecycle_policy" "keep_recent" {
  for_each   = { worker = aws_ecr_repository.worker.name, dashboard = aws_ecr_repository.dashboard.name }
  repository = each.value
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "keep the last 5 images"
      selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 5 }
      action       = { type = "expire" }
    }]
  })
}
