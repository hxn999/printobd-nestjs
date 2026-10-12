# AWS (retired 2026-10-12, VPS migration): this script only talks to AWS and has
# no use while production runs on the VPS. Env values now live in the GitHub
# Environment's ENV_FILE secret, and the observability stack it tunnels to was
# not moved. Kept so the move can be reversed. See docs/vps-deployment.md.

<#
.SYNOPSIS
  Open a tunnel to Grafana on the EC2 instance and browse the logs.

.DESCRIPTION
  Grafana binds 127.0.0.1:3000 on the instance and is not published to the
  internet - there is no logs.printobd.com and no login page facing the world.
  Access goes through AWS Systems Manager instead, so the only thing that grants
  it is an IAM identity, and every session is recorded in CloudTrail.

  Requires:
    - AWS CLI v2, authenticated (`aws sts get-caller-identity` should work)
    - the Session Manager plugin:
      https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html
    - ssm:StartSession on the instance and on AWS-StartPortForwardingSession

  Ctrl-C ends the session.

.EXAMPLE
  ./scripts/logs-tunnel.ps1 -InstanceId i-0123456789abcdef0 -Region ap-southeast-1
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$InstanceId,

    [Parameter(Mandatory = $true)]
    [string]$Region,

    # Change this if something local already owns 3000. Grafana's
    # GF_SERVER_ROOT_URL assumes 3000, so links inside it will still say 3000.
    [int]$LocalPort = 3000,

    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'

foreach ($tool in 'aws', 'session-manager-plugin') {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
        throw "'$tool' is not on PATH. See the notes at the top of this script."
    }
}

$parameters = (@{
    portNumber      = @("3000")
    localPortNumber = @("$LocalPort")
} | ConvertTo-Json -Compress) -replace '"', '\"'

Write-Host "Opening a port-forwarding session to $InstanceId ($Region)..." -ForegroundColor Cyan
Write-Host "Grafana will be at http://localhost:$LocalPort - Ctrl-C here closes it." -ForegroundColor Cyan

if (-not $NoBrowser) {
    # The session blocks, so the browser is opened first; Grafana takes a moment
    # to answer and the tab will just need one refresh.
    Start-Job -ScriptBlock {
        Start-Sleep -Seconds 3
        Start-Process "http://localhost:$using:LocalPort"
    } | Out-Null
}

& aws ssm start-session `
    --target $InstanceId `
    --region $Region `
    --document-name AWS-StartPortForwardingSession `
    --parameters $parameters
