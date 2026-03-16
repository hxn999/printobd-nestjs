# CI/CD Pipeline with Blue-Green Deployment

This document describes how to set up and use the GitHub Actions CI/CD pipeline with blue-green deployment strategy for zero-downtime deployments.

## Overview

The pipeline provides:
- **Automated builds** on push/PR to `main` and `dev` branches
- **Docker image builds** with automatic tagging
- **Push to Docker Hub** with caching for faster builds
- **Blue-Green deployment** to EC2 for zero-downtime updates
- **Automatic rollback** on failed health checks

## Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│                         GitHub Actions                               │
├─────────────────────────────────────────────────────────────────────┤
│  ┌─────────────┐   ┌─────────────┐   ┌─────────────────────────┐   │
│  │ Build/Test  │──▶│ Docker Push │──▶│ Deploy (Blue-Green)     │   │
│  └─────────────┘   └─────────────┘   └─────────────────────────┘   │
└─────────────────────────────────────────────────────────────────────┘
                                                │
                                                ▼
┌─────────────────────────────────────────────────────────────────────┐
│                           EC2 Instance                               │
├─────────────────────────────────────────────────────────────────────┤
│                                                                      │
│  ┌─────────────┐                                                     │
│  │   Nginx     │◀────── Traffic                                      │
│  │  (Reverse   │                                                     │
│  │   Proxy)    │                                                     │
│  └──────┬──────┘                                                     │
│         │                                                            │
│         ▼  (switches between blue/green)                             │
│  ┌─────────────┐                     ┌─────────────┐                │
│  │    Blue     │◀─── OR ───────────▶│    Green    │                │
│  │  Container  │                     │  Container  │                │
│  │ (port 3005) │                     │ (port 3006) │                │
│  └─────────────┘                     └─────────────┘                │
│                                                                      │
└─────────────────────────────────────────────────────────────────────┘
```

## Prerequisites

1. **Docker Hub Account** - For storing Docker images
2. **EC2 Instance** - Ubuntu recommended (t2.micro or larger)
3. **GitHub Repository** - With the workflow files

## GitHub Secrets Required

Configure these secrets in your GitHub repository:

| Secret | Description |
|--------|-------------|
| `DOCKERHUB_USERNAME` | Your Docker Hub username |
| `DOCKERHUB_TOKEN` | Docker Hub access token (not password) |
| `EC2_SSH_KEY` | Private SSH key for EC2 access (PEM format) |
| `EC2_DEV_HOST` | Development EC2 public IP or hostname |
| `EC2_PROD_HOST` | Production EC2 public IP or hostname |
| `EC2_USER` | EC2 username (usually `ubuntu` or `ec2-user`) |
| `DEV_URL` | Development URL (optional, for verification) |
| `PROD_URL` | Production URL (optional, for verification) |

### How to Create GitHub Secrets

1. Go to your repository on GitHub
2. Navigate to **Settings** → **Secrets and variables** → **Actions**
3. Click **New repository secret**
4. Add each secret listed above

### Creating Docker Hub Access Token

1. Log in to [Docker Hub](https://hub.docker.com)
2. Go to **Account Settings** → **Security** → **New Access Token**
3. Give it a descriptive name (e.g., "GitHub Actions")
4. Copy the token and add it as `DOCKERHUB_TOKEN` secret

## EC2 Setup

### Quick Setup

SSH into your EC2 instance and run:

```bash
# Download and run the setup script
curl -fsSL https://raw.githubusercontent.com/your-repo/main/scripts/ec2-setup.sh | bash

# Or if you have the repo cloned:
chmod +x scripts/ec2-setup.sh
./scripts/ec2-setup.sh
```

### Manual Setup

1. **Install Docker:**
   ```bash
   curl -fsSL https://get.docker.com | sudo sh
   sudo usermod -aG docker $USER
   # Log out and back in
   ```

2. **Install Nginx:**
   ```bash
   sudo apt-get update
   sudo apt-get install -y nginx
   ```

3. **Create directories:**
   ```bash
   mkdir -p ~/app/uploads
   ```

4. **Create environment file:**
   ```bash
   nano ~/app/.env
   # Add your environment variables
   ```

5. **Configure Nginx:**
   ```bash
   # Create upstream config
   sudo nano /etc/nginx/conf.d/upstream.conf
   ```
   
   Add:
   ```nginx
   upstream misk_backend {
       server localhost:3005;
   }
   ```

   Create site config:
   ```bash
   sudo nano /etc/nginx/sites-available/misk-backend
   ```
   
   Add:
   ```nginx
   server {
       listen 80;
       server_name _;
       client_max_body_size 50M;

       location / {
           proxy_pass http://misk_backend;
           proxy_http_version 1.1;
           proxy_set_header Upgrade $http_upgrade;
           proxy_set_header Connection 'upgrade';
           proxy_set_header Host $host;
           proxy_set_header X-Real-IP $remote_addr;
           proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
           proxy_cache_bypass $http_upgrade;
       }
   }
   ```

   Enable and reload:
   ```bash
   sudo ln -s /etc/nginx/sites-available/misk-backend /etc/nginx/sites-enabled/
   sudo rm /etc/nginx/sites-enabled/default
   sudo nginx -t
   sudo systemctl reload nginx
   ```

## Workflow Triggers

| Event | Branches | Actions |
|-------|----------|---------|
| Push | `main` | Build, Push, Deploy to Production |
| Push | `dev` | Build, Push, Deploy to Development |
| Pull Request | `main`, `dev` | Build and Test only |
| Manual | Any | Choose environment, Build, Push, Deploy |

## Blue-Green Deployment Flow

1. **Pull new image** from Docker Hub
2. **Start new container** on the inactive color (blue/green)
3. **Health check** - verify new container is responding
4. **Switch traffic** - update Nginx to point to new container
5. **Drain old container** - wait for existing requests to complete
6. **Stop old container** - remove previous deployment
7. **Cleanup** - remove unused Docker images

### Zero Downtime Guarantee

- New container is fully started and verified before switching traffic
- Nginx performs the switch atomically
- Old container continues serving during the transition
- Automatic rollback if health checks fail

## Manual Deployment

You can also deploy manually using the deployment script:

```bash
# On EC2 instance
export DOCKER_IMAGE="docker.io/username/misk-bd-backend:tag"
./scripts/deploy-blue-green.sh deploy

# Check status
./scripts/deploy-blue-green.sh status

# Manual rollback
./scripts/deploy-blue-green.sh rollback
```

## Environment Configuration

Create `/home/ubuntu/app/.env` on your EC2 instance:

```env
# Application
NODE_ENV=production
PORT=3005

# Database
MONGODB_URI=mongodb://your-mongodb-host:27017/misk-bd

# JWT
JWT_SECRET=your-super-secret-key
JWT_EXPIRES_IN=7d

# Add other environment variables as needed
```

## Monitoring

### View Container Logs

```bash
# View logs for active container
docker logs misk-backend-blue -f
# or
docker logs misk-backend-green -f
```

### Check Container Status

```bash
docker ps --filter "name=misk-backend"
```

### Check Nginx Status

```bash
sudo systemctl status nginx
sudo nginx -t
```

## Troubleshooting

### Deployment Fails at Health Check

1. Check container logs: `docker logs misk-backend-blue/green --tail 100`
2. Verify environment file: `cat ~/app/.env`
3. Check if port is available: `netstat -tlnp | grep 300`

### SSH Connection Fails

1. Verify EC2 security group allows port 22
2. Check SSH key permissions: `chmod 600 ~/.ssh/your-key.pem`
3. Verify EC2 host is correct

### Docker Permission Denied

```bash
sudo usermod -aG docker $USER
# Log out and back in
```

### Nginx Configuration Error

```bash
sudo nginx -t  # Test configuration
sudo journalctl -u nginx --no-pager -n 50  # View logs
```

## GitHub Environments (Optional)

For additional protection, configure GitHub Environments:

1. Go to **Settings** → **Environments**
2. Create `development` and `production` environments
3. Add protection rules:
   - Required reviewers for production
   - Wait timer before deployment
   - Restrict to specific branches

## Security Best Practices

1. **Rotate secrets regularly**
2. **Use read-only Docker Hub tokens when possible**
3. **Configure EC2 security groups** to allow only necessary ports
4. **Use HTTPS** with SSL certificates (Let's Encrypt)
5. **Keep EC2 instance updated** with security patches
