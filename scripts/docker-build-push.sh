#!/bin/bash

# Complete Docker Build and Push Script
# Usage: ./scripts/docker-build-push.sh [version]

set -e

VERSION=${1:-latest}

echo "=========================================="
echo "Docker Build and Push Script"
echo "=========================================="
echo ""

# Build
./scripts/docker-build.sh ${VERSION}

# Push
./scripts/docker-push.sh ${VERSION}

echo ""
echo "=========================================="
echo "All done! Image is now on Docker Hub"
echo "=========================================="


