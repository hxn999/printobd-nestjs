#!/bin/bash

# ============================================
# EC2 Initial Setup Script for Blue-Green Deployment
# ============================================
# Run this script once on your EC2 instance to
# set up the environment for blue-green deployments
# ============================================

set -e

# Colors for output
GREEN='\033[0;32m'
BLUE='\033[0;34m'
NC='\033[0m'

log_info() {
    echo -e "${BLUE}[INFO]${NC} $1"
}

log_success() {
    echo -e "${GREEN}[SUCCESS]${NC} $1"
}

# Update system
log_info "Updating system packages..."
sudo apt-get update
sudo apt-get upgrade -y

# Install Docker
log_info "Installing Docker..."
if ! command -v docker &> /dev/null; then
    curl -fsSL https://get.docker.com -o get-docker.sh
    sudo sh get-docker.sh
    sudo usermod -aG docker $USER
    rm get-docker.sh
    log_success "Docker installed!"
else
    log_info "Docker already installed"
fi

# Install Nginx
log_info "Installing Nginx..."
if ! command -v nginx &> /dev/null; then
    sudo apt-get install -y nginx
    log_success "Nginx installed!"
else
    log_info "Nginx already installed"
fi

# Create app directory
log_info "Creating application directories..."
mkdir -p ~/app/uploads
chmod 755 ~/app/uploads

# Create sample .env file
if [ ! -f ~/app/.env ]; then
    log_info "Creating sample .env file..."
    cat > ~/app/.env << 'EOF'
# Application Configuration
NODE_ENV=production
PORT=3005

# Database Configuration
MONGODB_URI=mongodb://localhost:27017/misk-bd

# JWT Configuration
JWT_SECRET=your-super-secret-jwt-key-change-this
JWT_EXPIRES_IN=7d

# Add more environment variables as needed
EOF
    log_info "Created sample .env file at ~/app/.env"
    log_info "Please update it with your actual configuration!"
fi

# Create nginx upstream configuration
log_info "Setting up Nginx configuration..."
sudo tee /etc/nginx/conf.d/upstream.conf > /dev/null << 'EOF'
upstream misk_backend {
    server localhost:3005;
}
EOF

# Create nginx site configuration
sudo tee /etc/nginx/sites-available/misk-backend > /dev/null << 'EOF'
server {
    listen 80;
    server_name _;

    # Client body size limit for file uploads
    client_max_body_size 50M;

    location / {
        proxy_pass http://misk_backend;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
        
        # Timeouts
        proxy_connect_timeout 60s;
        proxy_send_timeout 60s;
        proxy_read_timeout 60s;
    }

    # Health check endpoint
    location /nginx-health {
        access_log off;
        return 200 "healthy\n";
        add_header Content-Type text/plain;
    }

    listen 443 ssl; # managed by Certbot
    ssl_certificate /etc/letsencrypt/live/api.miskbd.com/fullchain.pem; # managed by Certbot
    ssl_certificate_key /etc/letsencrypt/live/api.miskbd.com/privkey.pem; # managed by Certbot
    include /etc/letsencrypt/options-ssl-nginx.conf; # managed by Certbot
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem; # managed by Certbot

}
server {
    if ($host = api.miskbd.com) {
        return 301 https://$host$request_uri;
    } # managed by Certbot


    listen 80;
    server_name api.miskbd.com;
    return 404; # managed by Certbot


}

EOF

# Enable site
sudo ln -sf /etc/nginx/sites-available/misk-backend /etc/nginx/sites-enabled/
sudo rm -f /etc/nginx/sites-enabled/default

# Test and reload nginx
sudo nginx -t
sudo systemctl reload nginx
sudo systemctl enable nginx

log_success "=========================================="
log_success "EC2 Setup Complete!"
log_success "=========================================="
echo ""
log_info "Next steps:"
echo "1. Update ~/app/.env with your actual configuration"
echo "2. Configure GitHub repository secrets:"
echo "   - DOCKERHUB_USERNAME: Your Docker Hub username"
echo "   - DOCKERHUB_TOKEN: Your Docker Hub access token"
echo "   - EC2_SSH_KEY: Your EC2 private SSH key"
echo "   - EC2_DEV_HOST: Your development EC2 public IP/hostname"
echo "   - EC2_PROD_HOST: Your production EC2 public IP/hostname"
echo "   - EC2_USER: Your EC2 username (e.g., ubuntu)"
echo "   - DEV_URL: Your development URL (optional)"
echo "   - PROD_URL: Your production URL (optional)"
echo ""
log_info "Note: You may need to log out and back in for Docker permissions to take effect."
