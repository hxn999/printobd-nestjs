# Environment configuration — AWS Parameter Store

Every environment value for every stack lives in AWS Systems Manager Parameter
Store. Nobody edits a file on the EC2 instance.

```
/printobd/dev/<KEY>     → /home/ubuntu/printobd/.env.dev
/printobd/prod/<KEY>    → /home/ubuntu/printobd/.env.prod
/printobd/obs/<KEY>     → /home/ubuntu/printobd/.env.obs
```

One parameter per key, so each has its own version history in the console and
can be inspected or rolled back individually.

## Changing a value

1. AWS console → **Systems Manager → Parameter Store** → the parameter → **Edit**.
2. GitHub → **Actions → Apply env** → Run workflow:
   - **stack**: `dev` / `prod` / `obs`
   - **mode**: `diff-only`
   - **reason**: why
3. Read the step log. It prints which **keys** changed — never their values — and
   runs `src/config/env.validation.ts` over the new set. Nothing has been written
   and nothing restarted at this point.
4. Run it again with **mode: `apply`**. For `prod` this waits on the usual
   reviewer approval.

`apply` renders the file, recreates the stack at the tag it is already serving,
and polls `https://<API_HOST>/health`. If health does not go green it restores
`.env.<stack>.bak`, recreates again, verifies, and fails the run — so a bad value
costs a few minutes of a rolling restart, not an outage.

A deploy applies the current parameters too: `roll.sh` calls `render-env.sh`
before it touches a container. The host and the console cannot silently diverge,
and a rebuilt instance needs no hand-placed env file.

## Why the values are read on the host

SSM command parameters and their output are readable in the AWS console, the CLI
history and CloudTrail for 30 days. That is the constraint stated at the top of
`.github/actions/ssm-exec/action.yml`, and it is why `.env.*` was never shipped
by the pipeline in the first place.

So the split is:

| Identity | Can read `/printobd/*` |
|---|---|
| **EC2 instance role** | yes — it does the `GetParametersByPath` and the KMS decrypt |
| **GitHub deploy role** (OIDC) | **no**, deliberately. It can only say "render your env" |
| **Your IAM user** | yes, plus write |

The runner never holds a value; the SSM payload never contains one; the Actions
log shows key names only.

## Value rules

- **Store values unquoted.** `SMTP_FROM` is `Printo <noreply@printobd.com>`, not
  `"Printo <noreply@printobd.com>"`. compose v2 strips surrounding quotes from
  `env_file` values, so stored quotes arrive as literal characters — that is the
  bug commit `df168bb` fixed.
- **No newlines.** `render-env.sh` rejects them: `env_file` is line-based and a
  newline silently truncates the variable.
- **No empty values.** Parameter Store rejects them, and `env.validation.ts`
  treats an empty required key as missing. Leave the key out instead.

### SecureString vs String

`SecureString` (default `aws/ssm` KMS key) for anything granting access to money,
data or identity:

```
DATABASE_URL  JWT_SECRET  CSRF_SECRET  REDIS_PASSWORD
R2_ACCESS_KEY_ID  R2_SECRET_ACCESS_KEY
AAMARPAY_STORE_ID  AAMARPAY_SIGNATURE_KEY
SMTP_USER  SMTP_PASS  GF_SECURITY_ADMIN_PASSWORD
```

`String` for everything else, so it is readable at a glance in the console.
`scripts/seed-parameters.ps1` holds the same list.

## First-time setup

Do this once. Every command is copy-paste; run them from the repo root in
PowerShell. Steps 1–4 are IAM, step 5 is the actual upload.

### 0. Prerequisites

AWS CLI v2, authenticated as an identity that can edit IAM:

```powershell
aws --version                  # aws-cli/2.x
aws sts get-caller-identity    # must succeed
```

Set the values the rest of the steps reuse:

```powershell
$Region     = 'ap-southeast-1'          # your vars.AWS_REGION
$InstanceId = 'i-0123456789abcdef0'     # your vars.EC2_INSTANCE_ID
```

### 1. Find the EC2 instance's IAM role

The host does the reading, so this is the role that needs access.

```powershell
$ProfileArn = aws ec2 describe-instances --region $Region --instance-ids $InstanceId `
  --query "Reservations[].Instances[].IamInstanceProfile.Arn" --output text
$ProfileArn
```

**If that printed a `arn:aws:iam::…:instance-profile/NAME`** — get the role
inside it and skip to step 3:

```powershell
$ProfileName = $ProfileArn.Split('/')[-1]
$RoleName = aws iam get-instance-profile --instance-profile-name $ProfileName `
  --query "InstanceProfile.Roles[].RoleName" --output text
$RoleName
```

**If it printed `None` or nothing**, the instance has no role — but it must
already have one, because SSM Run Command works today. Re-check the instance id.
If you genuinely need to create one, do step 2; otherwise skip it.

### 2. Only if the instance has no role at all

```powershell
$RoleName = 'printobd-ec2'
aws iam create-role --role-name $RoleName --assume-role-policy-document '{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Principal\":{\"Service\":\"ec2.amazonaws.com\"},\"Action\":\"sts:AssumeRole\"}]}'
aws iam attach-role-policy --role-name $RoleName --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
aws iam create-instance-profile --instance-profile-name $RoleName
aws iam add-role-to-instance-profile --instance-profile-name $RoleName --role-name $RoleName
Start-Sleep -Seconds 10   # instance profiles take a moment to propagate
aws ec2 associate-iam-instance-profile --region $Region --instance-id $InstanceId --iam-instance-profile Name=$RoleName
```

### 3. Give the instance role read access

The policy is in the repo — no placeholders to fill in. It is scoped to
`parameter/printobd/*` and to KMS decrypts that go *through* SSM, so this role
cannot read any other parameter or use the key for anything else.

```powershell
aws iam put-role-policy --role-name $RoleName `
  --policy-name printobd-parameter-store `
  --policy-document file://deploy/iam/instance-parameter-store.json

# confirm
aws iam get-role-policy --role-name $RoleName --policy-name printobd-parameter-store
```

### 4. Give yourself write access

```powershell
$Me = (aws sts get-caller-identity --query Arn --output text).Split('/')[-1]

# If you sign in as an IAM user:
aws iam put-user-policy --user-name $Me `
  --policy-name printobd-parameter-store-operator `
  --policy-document file://deploy/iam/operator-parameter-store.json

# If you sign in through SSO/a role instead, attach the same document to that
# role with put-role-policy, or paste it into the console as an inline policy.
```

This also grants the `ssm:StartSession` needed by
[`scripts/logs-tunnel.ps1`](../scripts/logs-tunnel.ps1).

**The GitHub deploy role is unchanged. Do not add Parameter Store read to it** —
that separation is the whole point (see *Why the values are read on the host*).

### 5. Upload your local `.env` files

This is the actual migration. Get the current, working files onto your machine
first — the safest source is the host itself, since those are the values
currently serving traffic:

```powershell
# Pull the live files down through SSM (no SSH needed). Values are printed to
# your terminal only; nothing is stored in AWS logs beyond the SSM output.
foreach ($s in 'dev','prod') {
  $cid = aws ssm send-command --region $Region --instance-ids $InstanceId `
    --document-name AWS-RunShellScript `
    --parameters "commands=[`"cat /home/ubuntu/printobd/.env.$s`"]" `
    --query Command.CommandId --output text
  Start-Sleep -Seconds 4
  aws ssm get-command-invocation --region $Region --command-id $cid --instance-id $InstanceId `
    --query StandardOutputContent --output text | Set-Content -Encoding utf8 ".\.env.$s"
  "wrote .env.$s"
}
```

> If you already keep filled-in `.env.dev` / `.env.prod` locally, just use those.
> `.env*` is gitignored — check with `git status` before continuing.

Now upload. **Dry run first** — `-WhatIf` prints every parameter name and type it
would create and writes nothing:

```powershell
./scripts/seed-parameters.ps1 -Stack dev  -EnvFile .\.env.dev  -Region $Region -WhatIf
./scripts/seed-parameters.ps1 -Stack prod -EnvFile .\.env.prod -Region $Region -WhatIf
```

Read the output: confirm every key you expect is listed, and that the secrets
listed above show `SecureString`. Then run it for real:

```powershell
./scripts/seed-parameters.ps1 -Stack dev  -EnvFile .\.env.dev  -Region $Region
./scripts/seed-parameters.ps1 -Stack prod -EnvFile .\.env.prod -Region $Region
```

Re-running is safe but will not overwrite an existing parameter unless you pass
`-Overwrite` — so a second run cannot silently clobber a value someone corrected
in the console.

The script strips surrounding quotes (`SMTP_FROM`), skips empty values, and
never prints a value.

Then seed the Grafana credentials for the observability stack:

```powershell
aws ssm put-parameter --region $Region --type String `
  --name /printobd/obs/GF_SECURITY_ADMIN_USER --value admin
aws ssm put-parameter --region $Region --type SecureString `
  --name /printobd/obs/GF_SECURITY_ADMIN_PASSWORD --value ([guid]::NewGuid().ToString('N'))
```

**Never run any of this from CI.** This is the one moment values are handled
outside the instance, and an Actions log is the wrong place for it.

### 6. Verify

Count what landed, without printing any value:

```powershell
aws ssm get-parameters-by-path --region $Region --path /printobd/dev/ `
  --query "length(Parameters)" --output text
aws ssm get-parameters-by-path --region $Region --path /printobd/dev/ `
  --query "Parameters[].[Name,Type]" --output table
```

Then prove the *host* can read them, which is what actually matters:

GitHub → **Actions → Apply env** → stack `dev`, mode `diff-only`, reason
`verify seed`. **It should report no changes.** That means the file on the host
and Parameter Store already agree — the migration is complete for that stack and
nothing needs to restart.

Repeat for `prod`. Then delete the local copies:

```powershell
Remove-Item .\.env.dev, .\.env.prod
```

From here on, `roll.sh` re-renders the env on every deploy, so the two can never
drift.

## Troubleshooting

**`could not read /printobd/<stack>/`** — the instance role is missing
`ssm:GetParametersByPath` or `kms:Decrypt`.

**`no parameters found under /printobd/<stack>/`** — nothing seeded yet, or the
region is wrong. `render-env.sh` resolves the region from IMDS.

**`the rendered env fails src/config/env.validation.ts`** — the error names the
offending keys. `.env.<stack>` was not replaced and nothing restarted; fix the
parameter and re-run.

**Health went red after an apply** — the workflow already restored
`.env.<stack>.bak` and the stack is serving again, but **the parameters are still
changed**. Fix them in the console before the next deploy, or `roll.sh` will
render them right back in.
