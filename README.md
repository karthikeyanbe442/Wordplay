# Wordplay (SAM + CloudFormation)

This repository contains a fast MVP for a language-agnostic flashcard game.

## Included

- SAM template (`template.yaml`) with:
  - Cognito User Pool + App Client
  - API Gateway HTTP API + Cognito JWT authorizer
  - Lambda API for login, word CRUD, and image upload presign
  - DynamoDB words table (grade level partition)
  - S3 media bucket
  - S3 frontend bucket + CloudFront distribution
- Frontend (`frontend/`) with:
  - User login
  - Flashcard browsing by grade/language
  - Admin create/edit/delete words
  - Optional image upload flow
  - Glyph/emoji fallback rendering
  - Daily streak + XP challenge panel
  - Accessibility mode toggle with high-contrast and dyslexia-friendly typography
  - Keyboard next-card navigation (Right Arrow / Space)

## API Endpoints

- `GET /health` (public)
- `POST /auth/login` (public)
- `GET /words?gradeLevel=1&languageCode=en` (auth)
- `POST /words` (admin)
- `PUT /words/{wordId}` (admin)
- `DELETE /words/{wordId}?gradeLevel=1` (admin)
- `POST /uploads/presign` (admin)
- `GET /me/stats` (auth)
- `POST /me/daily-checkin` (auth)

## Local Build (No Deploy)

Run only build/validate commands and deploy later when you are ready.

```powershell
sam validate
sam build
```

## One-Command Deployment Script

Use the automated deploy script at [scripts/deploy-wordplay.ps1](scripts/deploy-wordplay.ps1).

Default run:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\deploy-wordplay.ps1
```

Example with custom values:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\deploy-wordplay.ps1 \
  -StackName wordplay-demo \
  -Region us-east-1 \
  -Environment dev \
  -AdminEmail admin@demo.local \
  -AdminPassword "DemoPass123!" \
  -PlayerEmail player@demo.local \
  -PlayerPassword "DemoPass123!"
```

Optional flags:

- `-SkipFrontendUpload`
- `-SkipUserSetup`
- `-SkipCloudFrontInvalidation`

Environment variables supported by the script:

- `WORDPLAY_STACK_NAME`
- `AWS_REGION`
- `WORDPLAY_ENV`
- `WORDPLAY_ADMIN_EMAIL`
- `WORDPLAY_ADMIN_PASSWORD`
- `WORDPLAY_PLAYER_EMAIL`
- `WORDPLAY_PLAYER_PASSWORD`

AWS credential environment variables supported:

- `AWS_ACCESS_KEY_ID`
- `AWS_SECRET_ACCESS_KEY`
- `AWS_SESSION_TOKEN` (when using temporary credentials)
- `AWS_PROFILE` (alternative to access keys)

Accepted aliases (auto-mapped by script):

- `WORDPLAY_AWS_ACCESS_KEY_ID` -> `AWS_ACCESS_KEY_ID`
- `WORDPLAY_AWS_SECRET_ACCESS_KEY` -> `AWS_SECRET_ACCESS_KEY`
- `WORDPLAY_AWS_SESSION_TOKEN` -> `AWS_SESSION_TOKEN`
- `AWS_DEFAULT_REGION` -> `AWS_REGION`
- `AWS_ACCESS_KEY` -> `AWS_ACCESS_KEY_ID`
- `AWS_SECRET_KEY` -> `AWS_SECRET_ACCESS_KEY`

Example env-driven run (recommended to avoid inline secrets):

```powershell
$env:AWS_ACCESS_KEY_ID = "<your-key-id>"
$env:AWS_SECRET_ACCESS_KEY = "<your-secret>"
# $env:AWS_SESSION_TOKEN = "<your-session-token>"   # if temporary creds

$env:WORDPLAY_STACK_NAME = "wordplay-demo"
$env:AWS_REGION = "us-east-1"
$env:WORDPLAY_ENV = "dev"
$env:WORDPLAY_ADMIN_EMAIL = "admin@demo.local"
$env:WORDPLAY_ADMIN_PASSWORD = "Password1!"
$env:WORDPLAY_PLAYER_EMAIL = "player@demo.local"
$env:WORDPLAY_PLAYER_PASSWORD = "Password1!"

powershell -ExecutionPolicy Bypass -File .\scripts\deploy-wordplay.ps1
```

## Frontend Config

After your stack is deployed, set `frontend/config.js`:

- `apiBaseUrl`: API Gateway base URL from CloudFormation outputs

## Admin/User Role Notes

Users in Cognito group `admin` can create/update/delete words and generate upload presigned URLs.
Regular users can read words and play flashcards.
