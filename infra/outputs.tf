output "dashboard_url" {
  value = "http://${aws_lb.dashboard.dns_name}"
}

output "enqueue_queue_url" {
  value = aws_sqs_queue.enqueue.url
}

output "worker_repository_url" {
  value = aws_ecr_repository.worker.repository_url
}

output "dashboard_repository_url" {
  value = aws_ecr_repository.dashboard.repository_url
}

output "artifacts_bucket" {
  value = aws_s3_bucket.artifacts.bucket
}

output "model_api_key_secret" {
  value = aws_secretsmanager_secret.model_api_key.name
}
