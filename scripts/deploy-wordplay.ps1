Param(
    [string]$StackName,
    [string]$Region,
    [string]$Environment,
    [string]$AdminEmail,
    [string]$AdminPassword,
    [string]$PlayerEmail,
    [string]$PlayerPassword,
    [switch]$SkipCloudFrontInvalidation,
    [switch]$SkipFrontendUpload,
    [switch]$SkipUserSetup
)

$ErrorActionPreference = "Stop"

function Write-Step {
    param([string]$Message)
    Write-Host "\n==> $Message" -ForegroundColor Cyan
}

function Assert-Command {
    param([string]$Name)
    if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
        if ($Name -eq "sam") {
            throw "Required command 'sam' is not installed or not on PATH. Install AWS SAM CLI and retry (Windows: winget install Amazon.SAMCLI)."
        }
        throw "Required command '$Name' is not installed or not on PATH."
    }
}

function Test-CommandAvailable {
    param([string]$Name)
    return $null -ne (Get-Command $Name -ErrorAction SilentlyContinue)
}

function Try-RegisterCommandAlias {
    param(
        [string]$Name,
        [string[]]$CandidatePaths
    )

    if (Test-CommandAvailable -Name $Name) {
        return
    }

    foreach ($candidate in $CandidatePaths) {
        if (Test-Path -Path $candidate) {
            Set-Alias -Name $Name -Value $candidate -Scope Script
            Write-Host "Using $Name from: $candidate"
            return
        }
    }
}

function Resolve-Setting {
    param(
        [string]$CurrentValue,
        [string]$EnvVarName,
        [string]$FallbackValue,
        [switch]$Required,
        [switch]$MaskInLogs
    )

    $resolved = $CurrentValue
    if ([string]::IsNullOrWhiteSpace($resolved)) {
        $resolved = [Environment]::GetEnvironmentVariable($EnvVarName)
    }
    if ([string]::IsNullOrWhiteSpace($resolved)) {
        $resolved = $FallbackValue
    }

    if ($Required -and [string]::IsNullOrWhiteSpace($resolved)) {
        throw "Missing required setting. Pass parameter or set environment variable '$EnvVarName'."
    }

    $displayValue = if ($MaskInLogs) { "******" } else { $resolved }
    Write-Host "Using $EnvVarName = $displayValue"
    return $resolved
}

function Set-EnvIfMissing {
    param(
        [string]$TargetName,
        [string]$SourceName
    )

    $targetValue = [Environment]::GetEnvironmentVariable($TargetName)
    if (-not [string]::IsNullOrWhiteSpace($targetValue)) {
        return
    }

    $sourceValue = [Environment]::GetEnvironmentVariable($SourceName)
    if (-not [string]::IsNullOrWhiteSpace($sourceValue)) {
        Set-Item -Path ("Env:" + $TargetName) -Value $sourceValue
    }
}

function Initialize-AwsCredentialsFromEnv {
    # Accept both standard AWS env names and common aliases.
    Set-EnvIfMissing -TargetName "AWS_ACCESS_KEY_ID" -SourceName "WORDPLAY_AWS_ACCESS_KEY_ID"
    Set-EnvIfMissing -TargetName "AWS_SECRET_ACCESS_KEY" -SourceName "WORDPLAY_AWS_SECRET_ACCESS_KEY"
    Set-EnvIfMissing -TargetName "AWS_SESSION_TOKEN" -SourceName "WORDPLAY_AWS_SESSION_TOKEN"
    Set-EnvIfMissing -TargetName "AWS_REGION" -SourceName "AWS_DEFAULT_REGION"

    Set-EnvIfMissing -TargetName "AWS_ACCESS_KEY_ID" -SourceName "AWS_ACCESS_KEY"
    Set-EnvIfMissing -TargetName "AWS_SECRET_ACCESS_KEY" -SourceName "AWS_SECRET_KEY"

    $hasProfile = -not [string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable("AWS_PROFILE"))
    $hasKeys = (-not [string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable("AWS_ACCESS_KEY_ID"))) -and
               (-not [string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable("AWS_SECRET_ACCESS_KEY")))

    if (-not $hasProfile -and -not $hasKeys) {
        Write-Host "No explicit AWS credential env vars detected. Continuing and allowing SAM/AWS SDK default credential resolution." -ForegroundColor Yellow
    }
}

function Get-StackOutputValue {
    param(
        [string]$Stack,
        [string]$Key,
        [string]$RegionName
    )

    $value = aws cloudformation describe-stacks `
        --stack-name $Stack `
        --region $RegionName `
        --query "Stacks[0].Outputs[?OutputKey=='$Key'].OutputValue | [0]" `
        --output text

    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($value) -or $value -eq "None") {
        throw "Could not read CloudFormation output '$Key' from stack '$Stack'."
    }

    return $value.Trim()
}

function Ensure-CognitoUser {
    param(
        [string]$UserPoolId,
        [string]$Email,
        [string]$Password,
        [string]$RegionName,
        [string]$GroupName
    )

    Write-Host "Ensuring Cognito user: $Email"

    $userExists = $true
    aws cognito-idp admin-get-user --user-pool-id $UserPoolId --username $Email --region $RegionName *> $null
    if ($LASTEXITCODE -ne 0) {
        $userExists = $false
    }

    if (-not $userExists) {
        aws cognito-idp admin-create-user `
            --user-pool-id $UserPoolId `
            --username $Email `
            --user-attributes Name=email,Value=$Email Name=email_verified,Value=true `
            --temporary-password "TempPass123!" `
            --message-action SUPPRESS `
            --region $RegionName | Out-Null

        if ($LASTEXITCODE -ne 0) {
            throw "Failed to create Cognito user '$Email'."
        }
    }

    aws cognito-idp admin-set-user-password `
        --user-pool-id $UserPoolId `
        --username $Email `
        --password $Password `
        --permanent `
        --region $RegionName | Out-Null

    if ($LASTEXITCODE -ne 0) {
        throw "Failed to set password for Cognito user '$Email'."
    }

    if (-not [string]::IsNullOrWhiteSpace($GroupName)) {
        aws cognito-idp admin-add-user-to-group `
            --user-pool-id $UserPoolId `
            --username $Email `
            --group-name $GroupName `
            --region $RegionName *> $null
    }
}

try {
    $repoRoot = Split-Path -Parent $PSScriptRoot
    Set-Location $repoRoot

    Try-RegisterCommandAlias -Name "sam" -CandidatePaths @(
        "C:\Program Files\Amazon\AWSSAMCLI\bin\sam.cmd",
        "C:\Program Files\Amazon\AWSSAMCLI\bin\sam.exe"
    )
    Try-RegisterCommandAlias -Name "aws" -CandidatePaths @(
        "C:\Program Files\Amazon\AWSCLIV2\aws.exe"
    )

    Write-Step "Initializing AWS credentials from environment"
    Initialize-AwsCredentialsFromEnv

    Write-Step "Resolving configuration (parameters -> environment variables -> defaults)"
    $StackName = Resolve-Setting -CurrentValue $StackName -EnvVarName "WORDPLAY_STACK_NAME" -FallbackValue "wordplay-demo"
    $Region = Resolve-Setting -CurrentValue $Region -EnvVarName "AWS_REGION" -FallbackValue "us-east-1"
    $Environment = Resolve-Setting -CurrentValue $Environment -EnvVarName "WORDPLAY_ENV" -FallbackValue "dev"
    $AdminEmail = Resolve-Setting -CurrentValue $AdminEmail -EnvVarName "WORDPLAY_ADMIN_EMAIL" -FallbackValue "admin@demo.local"
    $AdminPassword = Resolve-Setting -CurrentValue $AdminPassword -EnvVarName "WORDPLAY_ADMIN_PASSWORD" -FallbackValue "DemoPass123!" -MaskInLogs
    $PlayerEmail = Resolve-Setting -CurrentValue $PlayerEmail -EnvVarName "WORDPLAY_PLAYER_EMAIL" -FallbackValue "player@demo.local"
    $PlayerPassword = Resolve-Setting -CurrentValue $PlayerPassword -EnvVarName "WORDPLAY_PLAYER_PASSWORD" -FallbackValue "DemoPass123!" -MaskInLogs

    Write-Step "Checking required tooling"
    Assert-Command -Name "sam"

    $awsAvailable = Test-CommandAvailable -Name "aws"
    if (-not $awsAvailable) {
        Write-Warning "AWS CLI is not installed or not on PATH. The script will deploy with SAM and skip AWS-CLI-only post-deploy steps."
        $SkipFrontendUpload = $true
        $SkipUserSetup = $true
        $SkipCloudFrontInvalidation = $true
    }

    if ($awsAvailable) {
        Write-Step "Checking AWS credentials"
        aws sts get-caller-identity --region $Region | Out-Null
        if ($LASTEXITCODE -ne 0) {
            throw "AWS credentials are not configured. Run 'aws configure' first."
        }
    }

    if (-not $awsAvailable) {
        Write-Host "Skipping upfront credential check because AWS CLI is unavailable; SAM deploy will validate credentials during deployment." -ForegroundColor Yellow
    }

    Write-Step "Validating and building SAM app"
    sam validate
    if ($LASTEXITCODE -ne 0) {
        throw "sam validate failed."
    }

    sam build
    if ($LASTEXITCODE -ne 0) {
        throw "sam build failed."
    }

    Write-Step "Deploying CloudFormation stack"
    sam deploy `
        --stack-name $StackName `
        --region $Region `
        --capabilities CAPABILITY_IAM `
        --parameter-overrides Environment=$Environment `
        --confirm-changeset `
        --resolve-s3

    if ($LASTEXITCODE -ne 0) {
        throw "sam deploy failed."
    }

    if ($awsAvailable) {
        Write-Step "Reading stack outputs"
        $apiBaseUrl = Get-StackOutputValue -Stack $StackName -Key "ApiBaseUrl" -RegionName $Region
        $frontendBucketName = Get-StackOutputValue -Stack $StackName -Key "FrontendBucketName" -RegionName $Region
        $cloudFrontDomain = Get-StackOutputValue -Stack $StackName -Key "FrontendCloudFrontDomain" -RegionName $Region
        $userPoolId = Get-StackOutputValue -Stack $StackName -Key "CognitoUserPoolId" -RegionName $Region
        $userPoolClientId = Get-StackOutputValue -Stack $StackName -Key "CognitoUserPoolClientId" -RegionName $Region

        Write-Step "Updating frontend config with deployed API URL"
        $configPath = Join-Path $repoRoot "frontend/config.js"
        $configText = Get-Content -Path $configPath -Raw
        $configText = [Regex]::Replace($configText, 'apiBaseUrl:\s*"[^"]*"', "apiBaseUrl: `"$apiBaseUrl`"")
        Set-Content -Path $configPath -Value $configText -NoNewline

        if (-not $SkipFrontendUpload) {
            Write-Step "Uploading frontend assets to S3"
            aws s3 cp (Join-Path $repoRoot "frontend/index.html") "s3://$frontendBucketName/index.html" --region $Region
            aws s3 cp (Join-Path $repoRoot "frontend/app.js") "s3://$frontendBucketName/app.js" --region $Region
            aws s3 cp (Join-Path $repoRoot "frontend/styles.css") "s3://$frontendBucketName/styles.css" --region $Region
            aws s3 cp (Join-Path $repoRoot "frontend/config.js") "s3://$frontendBucketName/config.js" --region $Region

            if ($LASTEXITCODE -ne 0) {
                throw "Frontend upload failed."
            }
        }

        if (-not $SkipUserSetup) {
            Write-Step "Creating/updating Cognito users"
            Ensure-CognitoUser -UserPoolId $userPoolId -Email $AdminEmail -Password $AdminPassword -RegionName $Region -GroupName "admin"
            Ensure-CognitoUser -UserPoolId $userPoolId -Email $PlayerEmail -Password $PlayerPassword -RegionName $Region -GroupName ""
        }

        if (-not $SkipCloudFrontInvalidation) {
            Write-Step "Invalidating CloudFront cache"
            $distributionId = aws cloudformation describe-stack-resource `
                --stack-name $StackName `
                --logical-resource-id FrontendDistribution `
                --region $Region `
                --query "StackResourceDetail.PhysicalResourceId" `
                --output text

            if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace($distributionId)) {
                aws cloudfront create-invalidation --distribution-id $distributionId --paths "/*" --region $Region | Out-Null
            }
        }

        Write-Step "Deployment complete"
        Write-Host "Stack:                $StackName"
        Write-Host "Region:               $Region"
        Write-Host "API Base URL:         $apiBaseUrl"
        Write-Host "CloudFront URL:       https://$cloudFrontDomain"
        Write-Host "Frontend Bucket:      $frontendBucketName"
        Write-Host "Cognito User Pool ID: $userPoolId"
        Write-Host "Cognito Client ID:    $userPoolClientId"

        Write-Host "\nDemo users"
        Write-Host "Admin:  $AdminEmail"
        Write-Host "Player: $PlayerEmail"
    }
    else {
        Write-Step "Deployment complete (SAM-only mode)"
        Write-Host "Stack:  $StackName"
        Write-Host "Region: $Region"
        Write-Host "AWS CLI was not detected, so these steps were skipped:"
        Write-Host "- stack output readback"
        Write-Host "- frontend config update/upload"
        Write-Host "- Cognito demo user setup"
        Write-Host "- CloudFront invalidation"
        Write-Host "\nInstall AWS CLI and rerun this script to execute full post-deploy automation."
    }
}
catch {
    Write-Error $_.Exception.Message
    exit 1
}
