# Docker Hub Deployment Guide

This guide explains how to build and push the Misk BD Backend Docker image to Docker Hub.

## Prerequisites

1. **Docker Hub Account**: Create an account at [hub.docker.com](https://hub.docker.com)
2. **Docker Installed**: Make sure Docker is installed and running
3. **Logged in to Docker Hub**: Run `docker login` in your terminal

## Quick Start

### 1. Configure Docker Hub Username

Create a `.dockerhub` file in the root directory:

```bash
DOCKERHUB_USERNAME=your-dockerhub-username
IMAGE_NAME=misk-bd-backend
IMAGE_TAG=latest
```

Replace `your-dockerhub-username` with your actual Docker Hub username.

### 2. Build the Image

```bash
# Make scripts executable (Linux/Mac)
chmod +x scripts/*.sh

# Build the image
./scripts/docker-build.sh

# Or build with a specific version
./scripts/docker-build.sh v1.0.0
```

### 3. Push to Docker Hub

```bash
# Push the image
./scripts/docker-push.sh

# Or push with a specific version
./scripts/docker-push.sh v1.0.0
```

### 4. Build and Push in One Command

```bash
./scripts/docker-build-push.sh

# Or with version
./scripts/docker-build-push.sh v1.0.0
```

## Manual Commands

If you prefer to run commands manually:

### Build

```bash
# Build with your Docker Hub username
docker build -t your-dockerhub-username/misk-bd-backend:latest -f Dockerfile .

# Build with version tag
docker build -t your-dockerhub-username/misk-bd-backend:v1.0.0 -f Dockerfile .
docker tag your-dockerhub-username/misk-bd-backend:v1.0.0 your-dockerhub-username/misk-bd-backend:latest
```

### Push

```bash
# Login to Docker Hub (if not already logged in)
docker login

# Push latest
docker push your-dockerhub-username/misk-bd-backend:latest

# Push version tag
docker push your-dockerhub-username/misk-bd-backend:v1.0.0
```

## Using the Docker Hub Image

### Option 1: Update docker-compose.prod.yml

Edit `docker-compose.prod.yml` and set your Docker Hub username:

```yaml
services:
  backend:
    image: your-dockerhub-username/misk-bd-backend:latest
```

Then run:
```bash
docker-compose -f docker-compose.prod.yml up -d
```

### Option 2: Pull and Run Directly

```bash
# Pull the image
docker pull your-dockerhub-username/misk-bd-backend:latest

# Run the container
docker run -d \
  --name misk-bd-backend \
  -p 3005:3005 \
  -e MONGODB_URI=mongodb://admin:admin123@mongodb:27017/miskbd \
  -e JWT_SECRET=your-secret-key \
  your-dockerhub-username/misk-bd-backend:latest
```

## Versioning Strategy

### Semantic Versioning

Use semantic versioning for tags:

```bash
# Major version
./scripts/docker-build-push.sh v1.0.0

# Minor version
./scripts/docker-build-push.sh v1.1.0

# Patch version
./scripts/docker-build-push.sh v1.0.1
```

### Tagging Strategy

- `latest` - Always points to the most recent stable release
- `v1.0.0` - Specific version tags
- `v1.0` - Major.minor version (points to latest patch)
- `v1` - Major version (points to latest minor)

## GitHub Actions CI/CD

The repository includes a GitHub Actions workflow (`.github/workflows/docker-build-push.yml`) that automatically builds and pushes images on:

- Push to `main` or `master` branch
- Tagged releases (e.g., `v1.0.0`)
- Manual workflow dispatch

### Setup GitHub Actions

1. Go to your GitHub repository settings
2. Navigate to Secrets and variables → Actions
3. Add the following secrets:
   - `DOCKERHUB_USERNAME`: Your Docker Hub username
   - `DOCKERHUB_TOKEN`: Your Docker Hub access token

   To create a Docker Hub token:
   - Go to Docker Hub → Account Settings → Security
   - Click "New Access Token"
   - Copy the token and add it to GitHub secrets

4. Push to main/master branch or create a tag to trigger the workflow

### Manual Workflow Dispatch

You can manually trigger the workflow from GitHub Actions tab:

1. Go to Actions tab in your repository
2. Select "Build and Push Docker Image" workflow
3. Click "Run workflow"
4. Optionally specify a version tag
5. Click "Run workflow"

## Verifying the Image

### Check Image on Docker Hub

Visit: `https://hub.docker.com/r/your-dockerhub-username/misk-bd-backend`

### Test Locally

```bash
# Pull and test
docker pull your-dockerhub-username/misk-bd-backend:latest
docker run --rm -p 3005:3005 \
  -e MONGODB_URI=mongodb://admin:admin123@host.docker.internal:27017/miskbd \
  -e JWT_SECRET=test-secret \
  your-dockerhub-username/misk-bd-backend:latest
```

## Best Practices

### 1. Security

- Never commit `.dockerhub` file with real credentials
- Use Docker Hub access tokens instead of passwords
- Regularly update base images for security patches

### 2. Versioning

- Always tag releases with semantic versions
- Keep `latest` tag updated
- Don't overwrite existing version tags

### 3. Image Size

- The multi-stage build already optimizes image size
- Regularly check image size: `docker images your-dockerhub-username/misk-bd-backend`

### 4. Testing

- Test the image locally before pushing
- Use staging tags for testing (e.g., `v1.0.0-rc1`)

## Troubleshooting

### Authentication Issues

```bash
# Re-login to Docker Hub
docker logout
docker login
```

### Build Failures

```bash
# Build without cache
docker build --no-cache -t your-dockerhub-username/misk-bd-backend:latest -f Dockerfile .
```

### Push Failures

- Check if you're logged in: `docker info | grep Username`
- Verify image name matches your Docker Hub username
- Check Docker Hub repository exists or is set to public

### Permission Denied

```bash
# Make scripts executable (Linux/Mac)
chmod +x scripts/*.sh
```

## Example Workflow

```bash
# 1. Configure
echo "DOCKERHUB_USERNAME=myusername" > .dockerhub
echo "IMAGE_NAME=misk-bd-backend" >> .dockerhub
echo "IMAGE_TAG=latest" >> .dockerhub

# 2. Login
docker login

# 3. Build and push
./scripts/docker-build-push.sh v1.0.0

# 4. Verify
docker pull myusername/misk-bd-backend:v1.0.0
```

## Next Steps

After pushing to Docker Hub:

1. Update your production deployment to use the Docker Hub image
2. Set up automated deployments using the GitHub Actions workflow
3. Configure monitoring and logging for production
4. Set up image scanning for security vulnerabilities


