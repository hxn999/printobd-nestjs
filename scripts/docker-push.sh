#!/bin/bash

# Docker Push Script for Docker Hub
# Usage: ./scripts/docker-push.sh [version]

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
echo "Pushing Docker Image to Docker Hub"
echo "=========================================="
echo "Image: ${FULL_IMAGE_NAME}"
echo ""

# Check if user is logged in to Docker Hub
if ! docker info | grep -q "Username"; then
    echo "Warning: You may not be logged in to Docker Hub."
    echo "Please login first with: docker login"
    echo ""
    read -p "Do you want to login now? (y/n) " -n 1 -r
    echo
    if [[ $REPLY =~ ^[Yy]$ ]]; then
        docker login
    else
        echo "Exiting. Please login and try again."
        exit 1
    fi
fi

# Push the image
echo "Pushing image..."
docker push ${FULL_IMAGE_NAME}

# Also push latest tag if version is not latest
if [ "$VERSION" != "latest" ]; then
    docker tag ${FULL_IMAGE_NAME} ${DOCKERHUB_USERNAME}/${IMAGE_NAME}:latest
    docker push ${DOCKERHUB_USERNAME}/${IMAGE_NAME}:latest
    echo "Pushed latest tag"
fi

echo ""
echo "=========================================="
echo "Push completed successfully!"
echo "=========================================="
echo "Image available at: https://hub.docker.com/r/${DOCKERHUB_USERNAME}/${IMAGE_NAME}"
echo ""


