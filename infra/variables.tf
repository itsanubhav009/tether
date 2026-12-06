variable "region" {
  type    = string
  default = "us-east-1"
}

variable "project" {
  type    = string
  default = "tether"
}

variable "image_tag" {
  description = "Tag of the worker and dashboard images pushed to ECR by `make deploy`."
  type        = string
  default     = "latest"
}

variable "worker_count" {
  type    = number
  default = 2
}

variable "dashboard_allowed_cidr" {
  description = "The dashboard has no login, so only this CIDR (your IP, e.g. 203.0.113.7/32) may reach the load balancer."
  type        = string
  validation {
    condition     = can(cidrnetmask(var.dashboard_allowed_cidr)) && var.dashboard_allowed_cidr != "0.0.0.0/0"
    error_message = "Set a specific CIDR such as your own IP /32; the dashboard must not be open to the internet."
  }
}

variable "model_provider" {
  description = "fake, anthropic or gemini. The API key goes into the Secrets Manager secret after apply, never into Terraform."
  type        = string
  default     = "anthropic"
}
