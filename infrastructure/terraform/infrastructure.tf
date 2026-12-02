# =================
# Network Resources
# =================

resource "aws_vpc" "main" {
  cidr_block           = var.vpc_cidr
  enable_dns_hostnames = true
  enable_dns_support   = true

  tags = {
    Name = "${local.env_prefix}-cloud-vpc"
  }
}

# Internet Gateway
resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id

  tags = {
    Name = "${local.env_prefix}-cloud-igw"
  }
}

# Public Subnets
resource "aws_subnet" "public1" {
  vpc_id                  = aws_vpc.main.id
  cidr_block              = cidrsubnet(var.vpc_cidr, 4, 0)
  availability_zone       = "${var.aws_region}a"
  map_public_ip_on_launch = true

  tags = {
    Name = "${local.env_prefix}-cloud-subnet-public1-${var.aws_region}a"
  }
}

resource "aws_subnet" "public2" {
  vpc_id                  = aws_vpc.main.id
  cidr_block              = cidrsubnet(var.vpc_cidr, 4, 1)
  availability_zone       = "${var.aws_region}c"
  map_public_ip_on_launch = true

  tags = {
    Name = "${local.env_prefix}-cloud-subnet-public2-${var.aws_region}c"
  }
}

# Private Subnets
resource "aws_subnet" "private1" {
  vpc_id            = aws_vpc.main.id
  cidr_block        = cidrsubnet(var.vpc_cidr, 4, 8)
  availability_zone = "${var.aws_region}a"

  tags = {
    Name = "${local.env_prefix}-cloud-subnet-private1-${var.aws_region}a"
  }
}

resource "aws_subnet" "private2" {
  vpc_id            = aws_vpc.main.id
  cidr_block        = cidrsubnet(var.vpc_cidr, 4, 9)
  availability_zone = "${var.aws_region}c"

  tags = {
    Name = "${local.env_prefix}-cloud-subnet-private2-${var.aws_region}c"
  }
}

# ============
# NAT Instance
# ============
locals {
  nat_user_data = <<-EOF
    #!/bin/bash
    # t3.nano has 0.5 GB of memory: loading dnf's repository metadata can
    # exhaust it, and the OOM killer ends the install. A swap file for the
    # install gets it through; removed at the end
    dd if=/dev/zero of=/swapfile bs=1M count=1024
    chmod 600 /swapfile
    mkswap /swapfile
    swapon /swapfile

    # The iptables binary is not preinstalled on the AL2023 base AMI. Retried:
    # without it the NAT never forwards
    for attempt in 1 2 3; do
      yum install -y iptables-nft && break
      sleep 10
    done

    # Authoritative drop-in so a pre-existing sysctl.conf entry cannot win
    echo 'net.ipv4.ip_forward = 1' > /etc/sysctl.d/99-nat.conf
    sysctl --system

    # Detect the egress interface at boot — AL2023 uses predictable
    # interface names (ens5/enX0 on Nitro), so eth0 cannot be assumed.
    cat > /usr/local/sbin/configure-nat.sh << 'SCRIPT'
    #!/bin/bash
    set -euo pipefail
    IFACE=$(ip -o -4 route show to default | awk '{print $5; exit}')
    if [ -z "$IFACE" ]; then
      echo "configure-nat: no default-route interface found" >&2
      exit 1
    fi
    iptables -P FORWARD ACCEPT
    iptables -t nat -C POSTROUTING -o "$IFACE" -j MASQUERADE 2>/dev/null \
      || iptables -t nat -A POSTROUTING -o "$IFACE" -j MASQUERADE
    SCRIPT
    chmod +x /usr/local/sbin/configure-nat.sh

    # Run via a systemd service on every boot, not just first boot —
    # iptables rules can be lost after stop/start cycles.
    cat > /etc/systemd/system/nat-iptables.service << 'UNIT'
    [Unit]
    Description=Configure NAT iptables rules
    Wants=network-online.target
    After=network-online.target

    [Service]
    Type=oneshot
    RemainAfterExit=yes
    ExecStart=/usr/local/sbin/configure-nat.sh

    [Install]
    WantedBy=multi-user.target
    UNIT

    systemctl daemon-reload
    systemctl enable nat-iptables.service
    systemctl start nat-iptables.service

    swapoff /swapfile
    rm -f /swapfile
  EOF
}

resource "aws_instance" "nat" {
  ami                    = data.aws_ami.nat_pinned.id
  instance_type          = "t3.nano"
  subnet_id              = aws_subnet.public1.id
  vpc_security_group_ids = [aws_security_group.nat_instance.id]
  source_dest_check      = false

  iam_instance_profile = aws_iam_instance_profile.nat_instance.name

  root_block_device {
    volume_size = 8
    volume_type = "gp3"
  }

  user_data = local.nat_user_data

  # The AMI changes only when the pin is bumped, and a bump is applied with a
  # full apply, never a targeted one (MAINTENANCE_PROCEDURES.md, NAT Instance
  # AMI Refresh).
  # - create_before_destroy: a failed create leaves the old NAT forwarding, and
  #   egress pauses only from the Elastic IP moving until the new instance's
  #   user_data has set up forwarding
  # - user_data is ignored: a change stops and starts the instance in place,
  #   and runs only on first boot; it takes effect at the next replacement
  lifecycle {
    create_before_destroy = true
    ignore_changes        = [user_data]
  }

  tags = {
    Name = "${local.env_prefix}-nat-instance"
  }
}

# Second NAT Instance in AZ 1c (optional, for HA)
resource "aws_instance" "nat2" {
  count                  = var.enable_second_nat ? 1 : 0
  ami                    = data.aws_ami.nat_pinned.id
  instance_type          = "t3.nano"
  subnet_id              = aws_subnet.public2.id
  vpc_security_group_ids = [aws_security_group.nat_instance.id]
  source_dest_check      = false

  iam_instance_profile = aws_iam_instance_profile.nat_instance.name

  root_block_device {
    volume_size = 8
    volume_type = "gp3"
  }

  user_data = local.nat_user_data

  # Same as aws_instance.nat. A bump replaces both NAT instances in the same
  # apply, so both AZs pause together
  lifecycle {
    create_before_destroy = true
    ignore_changes        = [user_data]
  }

  tags = {
    Name = "${local.env_prefix}-nat-instance-2"
  }
}

# Elastic IP for NAT Instance 1
resource "aws_eip" "nat_instance" {
  domain   = "vpc"
  instance = aws_instance.nat.id

  tags = {
    Name = "${local.env_prefix}-nat-instance-eip"
  }
}

# Elastic IP for NAT Instance 2 (optional)
resource "aws_eip" "nat_instance2" {
  count    = var.enable_second_nat ? 1 : 0
  domain   = "vpc"
  instance = aws_instance.nat2[0].id

  tags = {
    Name = "${local.env_prefix}-nat-instance-2-eip"
  }
}

# NAT Instance AMI pin: one SSM parameter per environment, so every apply reads
# the same value whichever branch or tfvars copy it runs from. Created at
# rollout with the image the NAT instances run, then bumped with put-parameter,
# never by Terraform (MAINTENANCE_PROCEDURES.md, NAT Instance AMI Refresh).
# insecure_value: a String parameter, and value would show the AMI as
# (sensitive value) in plans.
data "aws_ssm_parameter" "nat_ami_id" {
  name = "/${var.environment}/optinist/nat-ami-id"
}

# Resolving the pin fails the plan, before anything is destroyed, on an id that
# does not exist in this region, is not Amazon's, or is not x86_64 (t3.nano).
# include_deprecated: Amazon deprecates AL2023 images about 90 days after
# creation.
data "aws_ami" "nat_pinned" {
  owners             = ["amazon"]
  include_deprecated = true

  filter {
    name   = "image-id"
    values = [data.aws_ssm_parameter.nat_ami_id.insecure_value]
  }

  filter {
    name   = "architecture"
    values = ["x86_64"]
  }
}

# The latest AL2023 image on the default kernel line, for nat_ami_freshness.
# Read at the top level, not inside the check: a check block's own data source
# is printed in every plan, and these calls are the ones resolving the pin
# already needs, so they add no new way for a plan to fail.
data "aws_ssm_parameter" "nat_ami_latest" {
  name = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64"
}

data "aws_ami" "nat_ami_latest" {
  owners = ["amazon"]

  filter {
    name   = "image-id"
    values = [data.aws_ssm_parameter.nat_ami_latest.insecure_value]
  }
}

# Warns when the pinned image is over 30 days older than the latest one; a
# failed assertion is a warning, never an error. Compared with the latest
# image, not today's date, so a quiet month upstream does not fire it.
# Evaluated in full plans and applies only: -target skips check blocks.
check "nat_ami_freshness" {
  assert {
    condition = timecmp(
      timeadd(data.aws_ami.nat_pinned.creation_date, "720h"),
      data.aws_ami.nat_ami_latest.creation_date
    ) >= 0
    error_message = "NAT AMI ${data.aws_ami.nat_pinned.id} is over 30 days behind ${data.aws_ami.nat_ami_latest.id}. Bump /${var.environment}/optinist/nat-ami-id on development, full-apply, then promote to production (MAINTENANCE_PROCEDURES.md, NAT Instance AMI Refresh)."
  }
}

data "aws_network_interface" "nat" {
  depends_on = [aws_instance.nat]

  filter {
    name   = "attachment.instance-id"
    values = [aws_instance.nat.id]
  }

  filter {
    name   = "attachment.device-index"
    values = ["0"]
  }
}

data "aws_network_interface" "nat2" {
  count      = var.enable_second_nat ? 1 : 0
  depends_on = [aws_instance.nat2]

  filter {
    name   = "attachment.instance-id"
    values = [aws_instance.nat2[0].id]
  }

  filter {
    name   = "attachment.device-index"
    values = ["0"]
  }
}

# ============
# Route Tables
# ============
resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.main.id
  }

  tags = {
    Name = "${local.env_prefix}-cloud-rtb-public"
  }
}

resource "aws_route_table" "private1" {
  vpc_id = aws_vpc.main.id

  route {
    cidr_block           = "0.0.0.0/0"
    network_interface_id = data.aws_network_interface.nat.id
  }

  tags = {
    Name = "${local.env_prefix}-cloud-rtb-private1-${var.aws_region}a"
  }
}

resource "aws_route_table" "private2" {
  vpc_id = aws_vpc.main.id

  route {
    cidr_block           = "0.0.0.0/0"
    network_interface_id = var.enable_second_nat ? data.aws_network_interface.nat2[0].id : data.aws_network_interface.nat.id
  }

  tags = {
    Name = "${local.env_prefix}-cloud-rtb-private2-${var.aws_region}c"
  }
}

# Route Table Associations
resource "aws_route_table_association" "public1" {
  subnet_id      = aws_subnet.public1.id
  route_table_id = aws_route_table.public.id
}

resource "aws_route_table_association" "public2" {
  subnet_id      = aws_subnet.public2.id
  route_table_id = aws_route_table.public.id
}

resource "aws_route_table_association" "private1" {
  subnet_id      = aws_subnet.private1.id
  route_table_id = aws_route_table.private1.id
}

resource "aws_route_table_association" "private2" {
  subnet_id      = aws_subnet.private2.id
  route_table_id = aws_route_table.private2.id
}

resource "aws_vpc_endpoint_route_table_association" "private1_s3" {
  route_table_id  = aws_route_table.private1.id
  vpc_endpoint_id = aws_vpc_endpoint.s3.id
}

resource "aws_vpc_endpoint_route_table_association" "private2_s3" {
  route_table_id  = aws_route_table.private2.id
  vpc_endpoint_id = aws_vpc_endpoint.s3.id
}

# S3 VPC Endpoint
resource "aws_vpc_endpoint" "s3" {
  vpc_id       = aws_vpc.main.id
  service_name = "com.amazonaws.${var.aws_region}.s3"

  tags = {
    Name = "${local.env_prefix}-cloud-vpce-s3"
  }
}


# ECR API endpoint
resource "aws_vpc_endpoint" "ecr_api" {
  vpc_id             = aws_vpc.main.id
  service_name       = "com.amazonaws.${var.aws_region}.ecr.api"
  vpc_endpoint_type  = "Interface"
  subnet_ids         = [aws_subnet.private1.id, aws_subnet.private2.id]
  security_group_ids = [aws_security_group.vpc_endpoints.id]

  tags = {
    Name = "${local.env_prefix}-ecr-api-endpoint"
  }
}

# ECR Docker endpoint
resource "aws_vpc_endpoint" "ecr_dkr" {
  vpc_id             = aws_vpc.main.id
  service_name       = "com.amazonaws.${var.aws_region}.ecr.dkr"
  vpc_endpoint_type  = "Interface"
  subnet_ids         = [aws_subnet.private1.id, aws_subnet.private2.id]
  security_group_ids = [aws_security_group.vpc_endpoints.id]

  tags = {
    Name = "${local.env_prefix}-ecr-dkr-endpoint"
  }
}

# CloudWatch Logs endpoint
resource "aws_vpc_endpoint" "logs" {
  vpc_id             = aws_vpc.main.id
  service_name       = "com.amazonaws.${var.aws_region}.logs"
  vpc_endpoint_type  = "Interface"
  subnet_ids         = [aws_subnet.private1.id, aws_subnet.private2.id]
  security_group_ids = [aws_security_group.vpc_endpoints.id]

  tags = {
    Name = "${local.env_prefix}-logs-endpoint"
  }
}

# Secrets Manager VPC Endpoint (required for RDS Proxy)
resource "aws_vpc_endpoint" "secretsmanager" {
  vpc_id             = aws_vpc.main.id
  service_name       = "com.amazonaws.${var.aws_region}.secretsmanager"
  vpc_endpoint_type  = "Interface"
  subnet_ids         = [aws_subnet.private1.id, aws_subnet.private2.id]
  security_group_ids = [aws_security_group.vpc_endpoints.id]

  tags = {
    Name = "${local.env_prefix}-secretsmanager-endpoint"
  }
}


# =================================
# S3 bucket for application storage
# =================================

resource "aws_s3_bucket" "app_storage" {
  bucket        = "${local.env_prefix}-app-storage"
  force_destroy = true

  tags = {
    Name = "${local.env_prefix} Application Storage"
  }
}



resource "aws_s3_bucket_versioning" "app_storage" {
  bucket = aws_s3_bucket.app_storage.id
  versioning_configuration {
    status = "Enabled"
  }
}

# Lifecycle rules for ALB access logs
resource "aws_s3_bucket_lifecycle_configuration" "app_storage" {
  bucket = aws_s3_bucket.app_storage.id

  rule {
    id     = "expire-alb-logs"
    status = "Enabled"

    filter {
      prefix = "alb-logs/"
    }

    expiration {
      days = 30
    }

    noncurrent_version_expiration {
      noncurrent_days = 7
    }
  }

  rule {
    id     = "expire-image-builder-logs"
    status = "Enabled"

    filter {
      prefix = "image-builder-logs/"
    }

    expiration {
      days = 30
    }

    noncurrent_version_expiration {
      noncurrent_days = 7
    }
  }
}

# Block all public access to S3
resource "aws_s3_bucket_public_access_block" "app_storage" {
  bucket                  = aws_s3_bucket.app_storage.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}


# ===============
# EFS File System
# ===============
resource "aws_efs_file_system" "snmk" {
  creation_token = "${local.env_prefix}-cloud-snmk-volume"

  performance_mode = "generalPurpose"
  throughput_mode  = "bursting"

  tags = {
    Name = "${local.env_prefix}-cloud-snmk-volume"
  }
}

# EFS Mount Targets
resource "aws_efs_mount_target" "private1" {
  file_system_id  = aws_efs_file_system.snmk.id
  subnet_id       = aws_subnet.private1.id
  security_groups = [aws_security_group.efs.id]
}

resource "aws_efs_mount_target" "private2" {
  file_system_id  = aws_efs_file_system.snmk.id
  subnet_id       = aws_subnet.private2.id
  security_groups = [aws_security_group.efs.id]
}

# EFS Access Point
resource "aws_efs_access_point" "snmk" {
  file_system_id = aws_efs_file_system.snmk.id

  root_directory {
    path = "/"
    creation_info {
      owner_gid   = 1000
      owner_uid   = 1000
      permissions = "755"
    }
  }

  tags = {
    Name = "${local.env_prefix}-cloud-efs-ap"
  }
}

# Persistent cache for published experiments served by the public tier.
# Kept separate from snmk (workflow scratch) so each can be deleted alone.
resource "aws_efs_file_system" "published_data" {
  creation_token   = "${local.env_prefix}-public-published-data"
  performance_mode = "generalPurpose"
  throughput_mode  = "bursting"
  encrypted        = true

  lifecycle_policy {
    transition_to_ia = "AFTER_7_DAYS"
  }

  tags = {
    Name = "${local.env_prefix}-public-published-data"
  }
}

resource "aws_efs_mount_target" "published_data_private1" {
  file_system_id  = aws_efs_file_system.published_data.id
  subnet_id       = aws_subnet.private1.id
  security_groups = [aws_security_group.efs.id]
}

resource "aws_efs_mount_target" "published_data_private2" {
  file_system_id  = aws_efs_file_system.published_data.id
  subnet_id       = aws_subnet.private2.id
  security_groups = [aws_security_group.efs.id]
}

resource "aws_efs_access_point" "published_data" {
  file_system_id = aws_efs_file_system.published_data.id

  root_directory {
    path = "/"
    creation_info {
      owner_gid   = 1000
      owner_uid   = 1000
      permissions = "755"
    }
  }

  tags = {
    Name = "${local.env_prefix}-public-published-data-ap"
  }
}

# Separate subtree for the on-demand-synced raw input cache, kept off the lean
# root EBS and isolated from the output cache so it can be swept independently.
resource "aws_efs_access_point" "published_data_input" {
  file_system_id = aws_efs_file_system.published_data.id

  # Pin all access through this point to uid/gid 1000 so the container's writes
  # and the cleanup Lambda's deletes share one owner.
  posix_user {
    uid = 1000
    gid = 1000
  }

  root_directory {
    path = "/input-cache"
    creation_info {
      owner_gid   = 1000
      owner_uid   = 1000
      permissions = "755"
    }
  }

  tags = {
    Name = "${local.env_prefix}-public-published-data-input-ap"
  }
}

# =========
# Databases
# =========

# DynamoDB Table for Terraform State Locking
# This table must be created first before enabling locking in the backend config above
resource "aws_dynamodb_table" "terraform_state_lock" {
  name         = "${var.environment}-terraform-state-lock"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "LockID"

  attribute {
    name = "LockID"
    type = "S"
  }

  tags = {
    Name        = "Terraform State Lock Table"
    Description = "Prevents concurrent terraform operations"
  }
}

# ===
# RDS
# ===
resource "aws_db_subnet_group" "main" {
  name = "${local.env_prefix}-rds-subnet-group"
  subnet_ids = [
    aws_subnet.private1.id,
    aws_subnet.private2.id
  ]

  tags = {
    Name = "${local.env_prefix}-rds-subnet-group"
  }
}

# RDS Parameter Group (Custom)
resource "aws_db_parameter_group" "main" {
  family = "mysql8.4"

  # name_prefix, not name: create_before_destroy builds the replacement before
  # destroying the original, and two groups cannot share one name.
  name_prefix = "${local.env_prefix}-ssl-"

  parameter {
    name  = "require_secure_transport"
    value = "1"
  }

  parameter {
    name  = "time_zone"
    value = "UTC"
  }

  # Pinned to the values 8.0 ran, so the upgrade changes the engine version only.
  # Neither family sets these, so a family diff does not show them; the engine's own
  # defaults do differ:
  #   buffer pool, redo log : halve
  #   io capacity, max      : x50, x10
  # Not upgrade scaffolding. These stay after the two version attributes come out.
  parameter {
    name         = "innodb_dedicated_server"
    value        = "0"
    apply_method = "pending-reboot"
  }

  # The mysql8.0 family's own expression, so it still scales with instance class.
  # Coupled to innodb_buffer_pool_instances: the pool must be a multiple of
  # innodb_buffer_pool_chunk_size x instances.
  parameter {
    name         = "innodb_buffer_pool_size"
    value        = "{DBInstanceClassMemory*3/4}"
    apply_method = "pending-reboot"
  }

  # Does not follow the pool size. Its own default changed, so it needs its own pin.
  parameter {
    name         = "innodb_buffer_pool_instances"
    value        = "8"
    apply_method = "pending-reboot"
  }

  parameter {
    name         = "innodb_redo_log_capacity"
    value        = "2147483648"
    apply_method = "pending-reboot"
  }

  # 8.4 defaults to 10000: IO headroom the provisioned volume does not have.
  parameter {
    name         = "innodb_io_capacity"
    value        = "200"
    apply_method = "pending-reboot"
  }

  parameter {
    name         = "innodb_io_capacity_max"
    value        = "2000"
    apply_method = "pending-reboot"
  }

  lifecycle {
    create_before_destroy = true
  }

  tags = {
    Name = "${local.env_prefix}-ssl"
  }
}

resource "aws_db_instance" "main" {
  # deletion_protection below guards the CLI, which two settings here do not:
  #   skip_final_snapshot    - governs terraform destroy only
  #   DeleteAutomatedBackups - the API parameter defaults to true, so a CLI delete takes
  #                            the point-in-time recovery window with the instance
  # Production only: the scheduler deletes and restores development on each running day.
  # Not ForceNew, and it blocks DeleteDBInstance only - modify operations are unaffected,
  # so engine upgrades and parameter group changes still work.
  identifier                      = "${local.env_prefix}-cloud-rds"
  allocated_storage               = 20
  storage_type                    = "gp3"
  engine                          = "mysql"
  engine_version                  = "8.4"
  instance_class                  = "db.t4g.small"
  parameter_group_name            = aws_db_parameter_group.main.name
  db_name                         = var.mysql_database
  username                        = var.mysql_user
  password                        = var.mysql_password
  deletion_protection             = var.environment == local.production_env_prefix
  skip_final_snapshot             = false
  final_snapshot_identifier       = "${var.mysql_database}-final-snapshot"
  backup_retention_period         = 35
  monitoring_interval             = 0
  publicly_accessible             = false
  enabled_cloudwatch_logs_exports = ["error", "general", "slowquery"]
  network_type                    = "IPV4"
  port                            = 3306
  vpc_security_group_ids          = [aws_security_group.rds.id]
  db_subnet_group_name            = aws_db_subnet_group.main.name
  multi_az                        = false
  storage_encrypted               = true

  tags = {
    Name = "${local.env_prefix}-cloud-rds"
  }
}

# CloudWatch Log Group for RDS Proxy
resource "aws_cloudwatch_log_group" "rds_proxy_logs" {
  name              = "/aws/rds/proxy/${local.env_prefix}-rds-proxy"
  retention_in_days = 30

  tags = {
    Name = "RDS Proxy Logs"
  }
}

# CloudWatch Log Group for RDS Error Logs
resource "aws_cloudwatch_log_group" "rds_error_logs" {
  name              = "/aws/rds/instance/${local.env_prefix}-cloud-rds/error"
  retention_in_days = 90

  tags = {
    Name = "RDS Error Logs"
  }
}

resource "aws_db_proxy" "main" {
  name          = "${local.env_prefix}-rds-proxy"
  engine_family = "MYSQL"
  auth {
    auth_scheme               = "SECRETS"
    secret_arn                = aws_secretsmanager_secret.rds_credentials.arn
    client_password_auth_type = "MYSQL_NATIVE_PASSWORD"
    iam_auth                  = "DISABLED"
  }
  role_arn               = aws_iam_role.rds_proxy.arn
  vpc_subnet_ids         = [aws_subnet.private1.id, aws_subnet.private2.id]
  vpc_security_group_ids = [aws_security_group.rds.id]
  require_tls            = true

  tags = {
    Name = "${local.env_prefix}-rds-proxy"
  }
}

resource "aws_db_proxy_default_target_group" "main" {
  db_proxy_name = aws_db_proxy.main.name

  connection_pool_config {
    max_connections_percent      = 100
    max_idle_connections_percent = 50
    connection_borrow_timeout    = 120
  }
}

resource "aws_db_proxy_target" "main" {
  db_proxy_name          = aws_db_proxy.main.name
  target_group_name      = aws_db_proxy_default_target_group.main.name
  db_instance_identifier = aws_db_instance.main.identifier
}

# IAM role for RDS Proxy
resource "aws_iam_role" "rds_proxy" {
  name = "${var.environment}-rds-proxy-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action = "sts:AssumeRole"
      Effect = "Allow"
      Principal = {
        Service = "rds.amazonaws.com"
      }
    }]
  })
}

resource "aws_iam_role_policy" "rds_proxy_secrets" {
  role = aws_iam_role.rds_proxy.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = [
        "secretsmanager:GetSecretValue"
      ]
      Resource = aws_secretsmanager_secret.rds_credentials.arn
    }]
  })
}
