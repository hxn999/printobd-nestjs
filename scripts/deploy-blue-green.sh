#!/bin/bash

# ============================================
# Blue-Green Deployment Script
# ============================================
# This script performs a blue-green deployment
# for zero-downtime updates
# ============================================

set -e

# Configuration (Override these with environment variables)
DOCKER_IMAGE="${DOCKER_IMAGE:-}"
CONTAINER_NAME="${CONTAINER_NAME:-misk-backend}"
BLUE_PORT="${BLUE_PORT:-3005}"
GREEN_PORT="${GREEN_PORT:-3006}"
INTERNAL_PORT="${INTERNAL_PORT:-3005}"
HEALTH_CHECK_RETRIES="${HEALTH_CHECK_RETRIES:-30}"
HEALTH_CHECK_INTERVAL="${HEALTH_CHECK_INTERVAL:-10}"
ENV_FILE="${ENV_FILE:-/home/ubuntu/app/.env}"
UPLOADS_DIR="${UPLOADS_DIR:-/home/ubuntu/app/uploads}"
NGINX_UPSTREAM="${NGINX_UPSTREAM:-/etc/nginx/conf.d/upstream.conf}"

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

# Logging functions
log_info() {
    echo -e "${BLUE}[INFO]${NC} $1"
}

log_success() {
    echo -e "${GREEN}[SUCCESS]${NC} $1"
}

log_warning() {
    echo -e "${YELLOW}[WARNING]${NC} $1"
}

log_error() {
    echo -e "${RED}[ERROR]${NC} $1"
}

# Validate required variables
validate_config() {
    if [ -z "$DOCKER_IMAGE" ]; then
        log_error "DOCKER_IMAGE is required!"
        exit 1
    fi

    if [ ! -f "$ENV_FILE" ]; then
        log_warning "Environment file not found at $ENV_FILE"
    fi
}

# Determine current active environment
get_current_env() {
    if docker ps --format '{{.Names}}' | grep -q "${CONTAINER_NAME}-blue"; then
        if docker ps --format '{{.Names}}' | grep -q "${CONTAINER_NAME}-green"; then
            # Both running, check which is newest
            log_warning "Both blue and green containers are running!"
        fi
        echo "blue"
    elif docker ps --format '{{.Names}}' | grep -q "${CONTAINER_NAME}-green"; then
        echo "green"
    else
        # No container running, default to starting blue
        echo "none"
    fi
}

# Health check function
health_check() {
    local port=$1
    local retries=$HEALTH_CHECK_RETRIES
    local interval=$HEALTH_CHECK_INTERVAL
    
    log_info "Running health checks on port $port..."
    
    for i in $(seq 1 $retries); do
        log_info "Health check attempt $i/$retries..."
        
        # Try health endpoint first, then root endpoint
        if curl -sf "http://localhost:${port}/health" > /dev/null 2>&1; then
            log_success "Container is healthy (health endpoint responded)!"
            return 0
        elif curl -sf "http://localhost:${port}" > /dev/null 2>&1; then
            log_success "Container is healthy (root endpoint responded)!"
            return 0
        fi
        
        sleep $interval
    done
    
    log_error "Container failed health checks after $retries attempts!"
    return 1
}

# Update nginx upstream configuration
update_nginx() {
    local new_port=$1
    
    if [ -f "$NGINX_UPSTREAM" ]; then
        log_info "Updating nginx upstream to port $new_port..."
        sudo sed -i "s/localhost:[0-9]*/localhost:${new_port}/g" "$NGINX_UPSTREAM"
        
        if sudo nginx -t; then
            sudo systemctl reload nginx
            log_success "Nginx configuration updated and reloaded!"
        else
            log_error "Nginx configuration test failed!"
            return 1
        fi
    else
        log_warning "Nginx upstream config not found at $NGINX_UPSTREAM"
        log_info "Skipping nginx update. You may need to configure your reverse proxy manually."
    fi
}

# Rollback function
rollback() {
    local failed_env=$1
    local rollback_env=$2
    local rollback_port=$3
    
    log_warning "Rolling back deployment..."
    
    # Stop failed container
    if docker ps --format '{{.Names}}' | grep -q "${CONTAINER_NAME}-${failed_env}"; then
        docker stop "${CONTAINER_NAME}-${failed_env}" 2>/dev/null || true
        docker rm "${CONTAINER_NAME}-${failed_env}" 2>/dev/null || true
    fi
    
    # If there was a previous environment, restore nginx to it
    if [ "$rollback_env" != "none" ] && [ -n "$rollback_port" ]; then
        update_nginx "$rollback_port"
    fi
    
    log_error "Deployment failed and rolled back!"
    exit 1
}

# Main deployment function
deploy() {
    log_info "=========================================="
    log_info "Starting Blue-Green Deployment"
    log_info "=========================================="
    
    validate_config
    
    log_info "Docker Image: $DOCKER_IMAGE"
    
    # Pull new image
    log_info "Pulling new Docker image..."
    docker pull "$DOCKER_IMAGE"
    
    # Determine current and new environments
    CURRENT_ENV=$(get_current_env)
    
    if [ "$CURRENT_ENV" == "blue" ]; then
        NEW_ENV="green"
        CURRENT_PORT=$BLUE_PORT
        NEW_PORT=$GREEN_PORT
    elif [ "$CURRENT_ENV" == "green" ]; then
        NEW_ENV="blue"
        CURRENT_PORT=$GREEN_PORT
        NEW_PORT=$BLUE_PORT
    else
        # No current container, start with blue
        NEW_ENV="blue"
        CURRENT_PORT=""
        NEW_PORT=$BLUE_PORT
    fi
    
    log_info "Current environment: $CURRENT_ENV"
    log_info "New environment: $NEW_ENV (port $NEW_PORT)"
    
    # Remove old "new" container if it exists
    if docker ps -a --format '{{.Names}}' | grep -q "${CONTAINER_NAME}-${NEW_ENV}"; then
        log_info "Removing existing ${NEW_ENV} container..."
        docker stop "${CONTAINER_NAME}-${NEW_ENV}" 2>/dev/null || true
        docker rm "${CONTAINER_NAME}-${NEW_ENV}" 2>/dev/null || true
    fi
    
    # Build docker run command
    DOCKER_RUN_CMD="docker run -d \
        --name ${CONTAINER_NAME}-${NEW_ENV} \
        --restart unless-stopped \
        -p ${NEW_PORT}:${INTERNAL_PORT}"
    
    # Add env file if it exists
    if [ -f "$ENV_FILE" ]; then
        DOCKER_RUN_CMD="$DOCKER_RUN_CMD --env-file $ENV_FILE"
    fi
    
    # Add uploads volume if directory exists
    if [ -d "$UPLOADS_DIR" ]; then
        DOCKER_RUN_CMD="$DOCKER_RUN_CMD -v ${UPLOADS_DIR}:/app/uploads"
    fi
    
    DOCKER_RUN_CMD="$DOCKER_RUN_CMD $DOCKER_IMAGE"
    
    # Start new container
    log_info "Starting new container..."
    eval $DOCKER_RUN_CMD
    
    # Wait for container to initialize
    log_info "Waiting for container to initialize..."
    sleep 5
    
    # Health check
    if ! health_check "$NEW_PORT"; then
        log_error "Health check failed!"
        docker logs "${CONTAINER_NAME}-${NEW_ENV}" --tail 100
        rollback "$NEW_ENV" "$CURRENT_ENV" "$CURRENT_PORT"
    fi
    
    # Update nginx to point to new container
    if ! update_nginx "$NEW_PORT"; then
        rollback "$NEW_ENV" "$CURRENT_ENV" "$CURRENT_PORT"
    fi
    
    # Wait for traffic to drain
    log_info "Waiting for traffic to drain from old container..."
    sleep 10
    
    # Stop old container
    if [ "$CURRENT_ENV" != "none" ]; then
        if docker ps --format '{{.Names}}' | grep -q "${CONTAINER_NAME}-${CURRENT_ENV}"; then
            log_info "Stopping old ${CURRENT_ENV} container..."
            docker stop "${CONTAINER_NAME}-${CURRENT_ENV}"
            docker rm "${CONTAINER_NAME}-${CURRENT_ENV}"
        fi
    fi
    
    # Cleanup old images
    log_info "Cleaning up unused images..."
    docker image prune -f
    
    log_success "=========================================="
    log_success "Blue-Green Deployment Complete!"
    log_success "Active environment: ${NEW_ENV} (port ${NEW_PORT})"
    log_success "=========================================="
}

# Script entry point
main() {
    case "${1:-deploy}" in
        deploy)
            deploy
            ;;
        status)
            CURRENT_ENV=$(get_current_env)
            if [ "$CURRENT_ENV" == "none" ]; then
                log_info "No active deployment found"
            else
                log_info "Active environment: $CURRENT_ENV"
                docker ps --filter "name=${CONTAINER_NAME}" --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
            fi
            ;;
        rollback)
            log_info "Manual rollback requested..."
            CURRENT_ENV=$(get_current_env)
            if [ "$CURRENT_ENV" == "blue" ]; then
                ROLLBACK_ENV="green"
                ROLLBACK_PORT=$GREEN_PORT
            else
                ROLLBACK_ENV="blue"
                ROLLBACK_PORT=$BLUE_PORT
            fi
            
            if docker ps -a --format '{{.Names}}' | grep -q "${CONTAINER_NAME}-${ROLLBACK_ENV}"; then
                docker start "${CONTAINER_NAME}-${ROLLBACK_ENV}" || true
                update_nginx "$ROLLBACK_PORT"
                docker stop "${CONTAINER_NAME}-${CURRENT_ENV}" || true
                log_success "Rolled back to ${ROLLBACK_ENV}"
            else
                log_error "No ${ROLLBACK_ENV} container found to rollback to!"
            fi
            ;;
        *)
            echo "Usage: $0 {deploy|status|rollback}"
            exit 1
            ;;
    esac
}

main "$@"
