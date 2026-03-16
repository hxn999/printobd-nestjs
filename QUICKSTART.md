# Quick Start: Build and Push to Docker Hub

## Step 1: Configure Docker Hub Username

Create a `.dockerhub` file in the root directory:

```bash
DOCKERHUB_USERNAME=your-dockerhub-username
IMAGE_NAME=misk-bd-backend
IMAGE_TAG=latest
```

Replace `your-dockerhub-username` with your actual Docker Hub username.

## Step 2: Login to Docker Hub

```bash
docker login
```

Enter your Docker Hub username and password when prompted.

## Step 3: Build and Push

### Windows:
```cmd
scripts\docker-build-push.bat
```

### Linux/Mac:
```bash
chmod +x scripts/*.sh
./scripts/docker-build-push.sh
```

### Or manually:

```bash
# Build
docker build -t your-dockerhub-username/misk-bd-backend:latest -f Dockerfile .

# Push
docker push your-dockerhub-username/misk-bd-backend:latest
```

## Step 4: Verify

Visit: `https://hub.docker.com/r/your-dockerhub-username/misk-bd-backend`

## Using the Image

Update `docker-compose.prod.yml` with your Docker Hub username, then:

```bash
docker-compose -f docker-compose.prod.yml up -d
```

For detailed instructions, see [DOCKERHUB.md](./DOCKERHUB.md)


