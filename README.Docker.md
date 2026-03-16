# Docker Setup Guide

This guide explains how to run the Misk BD Backend application using Docker.

## Prerequisites

- Docker Engine 20.10 or later
- Docker Compose 2.0 or later
- MongoDB database (hosted separately - not included in docker-compose)

## Quick Start

### 1. Setup Environment Variables

```bash
# Copy the environment template
cp .env.template .env

# Edit .env file with your configuration
nano .env  # or use your preferred editor
```

**Important**: Make sure to set `MONGODB_URI` to your external MongoDB connection string.

### 2. Production Mode

```bash
# Build and start all services
docker-compose up -d

# View logs
docker-compose logs -f backend

# Stop services
docker-compose down

# Stop and remove volumes (⚠️ deletes database data)
docker-compose down -v
```

### 3. Development Mode

```bash
# Start in development mode with hot reload
docker-compose -f docker-compose.dev.yml up

# Or run in detached mode
docker-compose -f docker-compose.dev.yml up -d

# View logs
docker-compose -f docker-compose.dev.yml logs -f backend
```

## Services

### Backend API
- **Port**: 3005 (configurable via `BACKEND_PORT` in `.env`)
- **Health Check**: `http://localhost:3005`
- **Debug Port** (dev only): 9229

### MongoDB
- **Not included** - MongoDB must be hosted separately
- Set `MONGODB_URI` in `.env` file to your MongoDB connection string

## Environment Variables

All environment variables are loaded from `.env` file. Key variables (see `.env.template` for full list):

### Required
- `JWT_SECRET` - Secret key for JWT tokens (generate a secure one!)
- `MONGODB_URI` - MongoDB connection string (your external MongoDB)

### Important
- `BACKEND_PORT` - Backend API port (default: 3005)
- `CORS_ORIGINS` - Allowed CORS origins (comma-separated)
- `PATHAO_*` - Pathao API credentials (if using Pathao)
- `STORE_ID`, `STORE_PASSWD` - SSLCommerz credentials (if using SSLCommerz)

## Useful Commands

### View running containers
```bash
docker-compose ps
```

### Execute commands in container
```bash
# Access backend container shell
docker-compose exec backend sh
```

### View logs
```bash
# All services
docker-compose logs -f

# Specific service
docker-compose logs -f backend
```

### Rebuild after code changes
```bash
# Production
docker-compose build --no-cache backend
docker-compose up -d

# Development (auto-reloads, but rebuild if needed)
docker-compose -f docker-compose.dev.yml build --no-cache backend
```

### Database Backup
Since MongoDB is hosted separately, use your MongoDB provider's backup tools or connect directly to your MongoDB instance.

## Production Deployment

### Security Checklist

1. **Set secure MongoDB connection** in `.env`:
   ```env
   MONGODB_URI=mongodb://username:password@your-mongodb-host:27017/miskbd?authSource=admin
   ```
   Use strong credentials and ensure MongoDB is accessible from your Docker container.

2. **Generate secure JWT secret**:
   ```bash
   node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"
   ```

3. **Set proper CORS origins**:
   ```env
   CORS_ORIGINS=https://yourdomain.com,https://www.yourdomain.com
   ```

4. **Set NODE_ENV to production**:
   ```env
   NODE_ENV=production
   ```

### Docker Compose Production Override

Create `docker-compose.prod.yml` for production-specific overrides:

```yaml
version: '3.8'

services:
  backend:
    restart: always
    environment:
      NODE_ENV: production
    logging:
      driver: "json-file"
      options:
        max-size: "10m"
        max-file: "3"
```

Run with:
```bash
docker-compose -f docker-compose.yml -f docker-compose.prod.yml up -d
```

## Troubleshooting

### Port already in use
```bash
# Change port in .env
BACKEND_PORT=3006
```

### MongoDB connection issues
```bash
# Verify connection string format
docker-compose exec backend env | grep MONGODB_URI

# Test MongoDB connection from container
docker-compose exec backend sh -c "node -e \"require('mongoose').connect(process.env.MONGODB_URI).then(() => console.log('Connected')).catch(e => console.error(e))\""

# Check if MongoDB host is reachable
docker-compose exec backend ping -c 3 your-mongodb-host
```

### Container won't start
```bash
# Check logs
docker-compose logs backend

# Rebuild without cache
docker-compose build --no-cache backend

# Remove and recreate
docker-compose down
docker-compose up -d --force-recreate
```

### Permission issues with volumes
```bash
# Fix uploads directory permissions
sudo chown -R $USER:$USER uploads
sudo chmod -R 755 uploads
```

## Health Checks

The backend service includes health checks:

- **Backend**: HTTP GET to `/` endpoint

Check health status:
```bash
docker-compose ps
```

## Network

The backend service uses Docker network `misk-bd-network`:
- External access via published ports
- MongoDB connection uses the `MONGODB_URI` from `.env` file (can be external host)

