#!/bin/bash

# Docker Build and Push Script for Docker Hub
# Usage: ./scripts/docker-build.sh [version]

set -e

# Load configuration
if [ -f .dockerhub ]; then
    source .dockerhub
else
    echo "Error: .dockerhub file not found. Please create it with your Docker Hub username."
    exit 1
fi

# Get version tag (default: latest)
VERSION=${1:-latest}
FULL_IMAGE_NAME="${DOCKERHUB_USERNAME}/${IMAGE_NAME}:${VERSION}"

echo "=========================================="
echo "Building Docker Image"
echo "=========================================="
echo "Image: ${FULL_IMAGE_NAME}"
echo ""

# Build the image
echo "Building image..."
docker build -t ${FULL_IMAGE_NAME} -f Dockerfile .

# Also tag as latest if version is not latest
if [ "$VERSION" != "latest" ]; then
    docker tag ${FULL_IMAGE_NAME} ${DOCKERHUB_USERNAME}/${IMAGE_NAME}:latest
    echo "Tagged as latest"
fi

echo ""
echo "=========================================="
echo "Build completed successfully!"
echo "=========================================="
echo "Image: ${FULL_IMAGE_NAME}"
echo ""
echo "To push to Docker Hub, run:"
echo "  docker push ${FULL_IMAGE_NAME}"
if [ "$VERSION" != "latest" ]; then
    echo "  docker push ${DOCKERHUB_USERNAME}/${IMAGE_NAME}:latest"
fi


