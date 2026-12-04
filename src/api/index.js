const AWS = require("aws-sdk");
const crypto = require("crypto");

const ddb = new AWS.DynamoDB.DocumentClient();
const s3 = new AWS.S3({ signatureVersion: "v4" });
const cognitoIdp = new AWS.CognitoIdentityServiceProvider();

const WORDS_TABLE = process.env.WORDS_TABLE;
const USER_STATS_TABLE = process.env.USER_STATS_TABLE;
const MEDIA_BUCKET = process.env.MEDIA_BUCKET;
const USER_POOL_CLIENT_ID = process.env.USER_POOL_CLIENT_ID;
const ADMIN_WRITE_LIMIT_PER_HOUR = 100;
const DAILY_XP_REWARD = 5;

const CORS_HEADERS = {
  "content-type": "application/json",
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS"
};

exports.handler = async (event) => {
  try {
    const route = event.routeKey;

    if (route === "GET /health") {
      return ok({ status: "ok", service: "wordplay-api" });
    }

    if (route === "POST /auth/login") {
      return await handleLogin(event);
    }

    if (route === "GET /words") {
      return await handleGetWords(event);
    }

    if (route === "POST /words") {
      ensureAdmin(event);
      await enforceAdminWriteQuota(event);
      return await handleCreateWord(event);
    }

    if (route === "PUT /words/{wordId}") {
      ensureAdmin(event);
      await enforceAdminWriteQuota(event);
      return await handleUpdateWord(event);
    }

    if (route === "DELETE /words/{wordId}") {
      ensureAdmin(event);
      await enforceAdminWriteQuota(event);
      return await handleDeleteWord(event);
    }

    if (route === "POST /uploads/presign") {
      ensureAdmin(event);
      await enforceAdminWriteQuota(event);
      return await handlePresign(event);
    }

    if (route === "GET /me/stats") {
      return await handleGetStats(event);
    }

    if (route === "POST /me/daily-checkin") {
      return await handleDailyCheckIn(event);
    }

    return notFound("Route not found");
  } catch (error) {
    if (error.statusCode) {
      return buildResponse(error.statusCode, { message: error.message });
    }

    console.error("Unhandled error", error);
    return buildResponse(500, { message: "Internal server error" });
  }
};

async function handleLogin(event) {
  const body = parseJsonBody(event.body);
  const username = body.username || body.email;
  const password = body.password;

  if (!username || !password) {
    throw httpError(400, "username and password are required");
  }

  if (!USER_POOL_CLIENT_ID) {
    throw httpError(500, "Cognito client configuration missing");
  }

  const auth = await cognitoIdp
    .initiateAuth({
      AuthFlow: "USER_PASSWORD_AUTH",
      ClientId: USER_POOL_CLIENT_ID,
      AuthParameters: {
        USERNAME: username,
        PASSWORD: password
      }
    })
    .promise();

  const tokens = auth.AuthenticationResult;
  if (!tokens || !tokens.IdToken) {
    throw httpError(401, "Authentication failed");
  }

  const claims = decodeJwtPayload(tokens.IdToken);
  const role = getRoleFromClaims(claims);

  return ok({
    accessToken: tokens.AccessToken,
    idToken: tokens.IdToken,
    refreshToken: tokens.RefreshToken,
    expiresIn: tokens.ExpiresIn,
    tokenType: tokens.TokenType,
    role,
    email: claims.email || username
  });
}

async function handleGetWords(event) {
  const gradeLevel = event.queryStringParameters?.gradeLevel;
  const languageCode = event.queryStringParameters?.languageCode;

  if (!gradeLevel) {
    throw httpError(400, "gradeLevel query parameter is required");
  }

  const result = await ddb
    .query({
      TableName: WORDS_TABLE,
      KeyConditionExpression: "gradeLevel = :gradeLevel",
      ExpressionAttributeValues: {
        ":gradeLevel": String(gradeLevel)
      }
    })
    .promise();

  let words = result.Items || [];
  if (languageCode) {
    words = words.filter((item) => item.languageCode === languageCode);
  }

  words.sort((a, b) => a.word.localeCompare(b.word));

  return ok({ words });
}

async function handleCreateWord(event) {
  const body = parseJsonBody(event.body);
  const now = new Date().toISOString();

  const word = {
    gradeLevel: normalizeGrade(body.gradeLevel),
    wordId: crypto.randomUUID(),
    word: required(body.word, "word"),
    languageCode: required(body.languageCode, "languageCode"),
    imageUrl: optionalString(body.imageUrl),
    glyphFallback: optionalString(body.glyphFallback) || "",
    createdAt: now,
    updatedAt: now
  };

  await ddb
    .put({
      TableName: WORDS_TABLE,
      Item: word,
      ConditionExpression: "attribute_not_exists(wordId)"
    })
    .promise();

  return buildResponse(201, word);
}

async function handleUpdateWord(event) {
  const wordId = event.pathParameters?.wordId;
  const body = parseJsonBody(event.body);
  const gradeLevel = normalizeGrade(body.gradeLevel);

  if (!wordId) {
    throw httpError(400, "wordId path parameter is required");
  }

  const expression = ["updatedAt = :updatedAt"];
  const values = { ":updatedAt": new Date().toISOString() };

  if (body.word !== undefined) {
    expression.push("#word = :word");
    values[":word"] = required(body.word, "word");
  }
  if (body.languageCode !== undefined) {
    expression.push("languageCode = :languageCode");
    values[":languageCode"] = required(body.languageCode, "languageCode");
  }
  if (body.imageUrl !== undefined) {
    expression.push("imageUrl = :imageUrl");
    values[":imageUrl"] = optionalString(body.imageUrl);
  }
  if (body.glyphFallback !== undefined) {
    expression.push("glyphFallback = :glyphFallback");
    values[":glyphFallback"] = optionalString(body.glyphFallback) || "";
  }

  const updated = await ddb
    .update({
      TableName: WORDS_TABLE,
      Key: { gradeLevel, wordId },
      UpdateExpression: `SET ${expression.join(", ")}`,
      ConditionExpression: "attribute_exists(wordId)",
      ExpressionAttributeValues: values,
      ExpressionAttributeNames: {
        "#word": "word"
      },
      ReturnValues: "ALL_NEW"
    })
    .promise();

  return ok(updated.Attributes);
}

async function handleDeleteWord(event) {
  const wordId = event.pathParameters?.wordId;
  const gradeLevel = normalizeGrade(event.queryStringParameters?.gradeLevel);

  if (!wordId) {
    throw httpError(400, "wordId path parameter is required");
  }

  await ddb
    .delete({
      TableName: WORDS_TABLE,
      Key: { gradeLevel, wordId },
      ConditionExpression: "attribute_exists(wordId)"
    })
    .promise();

  return ok({ deleted: true, gradeLevel, wordId });
}

async function handlePresign(event) {
  const body = parseJsonBody(event.body);
  const fileName = required(body.fileName, "fileName");
  const contentType = required(body.contentType, "contentType");

  const key = `uploads/${Date.now()}-${sanitizeFileName(fileName)}`;

  const signedUrl = await s3.getSignedUrlPromise("putObject", {
    Bucket: MEDIA_BUCKET,
    Key: key,
    ContentType: contentType,
    Expires: 300
  });

  const fileUrl = `https://${MEDIA_BUCKET}.s3.${process.env.AWS_REGION}.amazonaws.com/${key}`;
  return ok({ signedUrl, fileUrl, key });
}

async function handleGetStats(event) {
  const userId = getUserId(event);
  const stats = await getUserStats(userId);
  const today = toUtcDateKey(new Date());

  return ok({
    userId,
    streak: Number(stats.streak || 0),
    xp: Number(stats.xp || 0),
    lastCheckInDate: stats.lastCheckInDate || null,
    canCheckInToday: stats.lastCheckInDate !== today,
    dailyXpReward: DAILY_XP_REWARD,
    writeQuota: buildQuotaSummary(stats)
  });
}

async function handleDailyCheckIn(event) {
  const userId = getUserId(event);
  const now = new Date();
  const today = toUtcDateKey(now);
  const yesterday = toUtcDateKey(new Date(now.getTime() - 24 * 60 * 60 * 1000));
  const stats = await getUserStats(userId);

  if (stats.lastCheckInDate === today) {
    return ok({
      awarded: false,
      message: "Daily check-in already completed for today",
      streak: Number(stats.streak || 0),
      xp: Number(stats.xp || 0)
    });
  }

  const nextStreak = stats.lastCheckInDate === yesterday ? Number(stats.streak || 0) + 1 : 1;
  const nextXp = Number(stats.xp || 0) + DAILY_XP_REWARD;
  const isoNow = now.toISOString();

  await ddb
    .update({
      TableName: USER_STATS_TABLE,
      Key: { userId },
      UpdateExpression:
        "SET streak = :streak, xp = :xp, lastCheckInDate = :lastCheckInDate, lastSeenAt = :lastSeenAt, updatedAt = :updatedAt, createdAt = if_not_exists(createdAt, :createdAt)",
      ExpressionAttributeValues: {
        ":streak": nextStreak,
        ":xp": nextXp,
        ":lastCheckInDate": today,
        ":lastSeenAt": isoNow,
        ":updatedAt": isoNow,
        ":createdAt": isoNow
      }
    })
    .promise();

  return ok({
    awarded: true,
    message: `You earned ${DAILY_XP_REWARD} XP`,
    streak: nextStreak,
    xp: nextXp
  });
}

async function enforceAdminWriteQuota(event) {
  const userId = getUserId(event);
  const stats = await getUserStats(userId);
  const now = new Date();
  const windowKey = toUtcHourWindow(now);
  const isoNow = now.toISOString();

  let quotaWrites = Number(stats.quotaWrites || 0);
  if (stats.quotaWindowStart !== windowKey) {
    quotaWrites = 0;
  }

  if (quotaWrites >= ADMIN_WRITE_LIMIT_PER_HOUR) {
    throw httpError(429, "Admin write quota exceeded for current hour");
  }

  await ddb
    .update({
      TableName: USER_STATS_TABLE,
      Key: { userId },
      UpdateExpression:
        "SET quotaWindowStart = :quotaWindowStart, quotaWrites = :quotaWrites, lastSeenAt = :lastSeenAt, updatedAt = :updatedAt, createdAt = if_not_exists(createdAt, :createdAt)",
      ExpressionAttributeValues: {
        ":quotaWindowStart": windowKey,
        ":quotaWrites": quotaWrites + 1,
        ":lastSeenAt": isoNow,
        ":updatedAt": isoNow,
        ":createdAt": isoNow
      }
    })
    .promise();
}

async function getUserStats(userId) {
  if (!USER_STATS_TABLE) {
    throw httpError(500, "User stats table configuration missing");
  }

  const result = await ddb
    .get({
      TableName: USER_STATS_TABLE,
      Key: { userId }
    })
    .promise();

  return result.Item || {};
}

function buildQuotaSummary(stats) {
  const nowWindow = toUtcHourWindow(new Date());
  const sameWindow = stats.quotaWindowStart === nowWindow;
  const writes = sameWindow ? Number(stats.quotaWrites || 0) : 0;

  return {
    limitPerHour: ADMIN_WRITE_LIMIT_PER_HOUR,
    usedThisHour: writes,
    remainingThisHour: Math.max(0, ADMIN_WRITE_LIMIT_PER_HOUR - writes),
    windowStart: nowWindow
  };
}

function ensureAdmin(event) {
  const claims = getAuthClaims(event);
  const groups = claims["cognito:groups"];
  const groupList = normalizeGroups(groups);

  if (!groupList.includes("admin")) {
    throw httpError(403, "Admin access required");
  }
}

function getUserId(event) {
  const claims = getAuthClaims(event);
  const userId = claims.sub;
  if (!userId) {
    throw httpError(401, "Missing user identity");
  }
  return userId;
}

function getAuthClaims(event) {
  const claims = event.requestContext?.authorizer?.jwt?.claims;
  if (!claims) {
    throw httpError(401, "Authentication required");
  }
  return claims;
}

function normalizeGroups(groups) {
  if (!groups) {
    return [];
  }
  if (Array.isArray(groups)) {
    return groups;
  }
  if (typeof groups === "string") {
    try {
      const parsed = JSON.parse(groups);
      return Array.isArray(parsed) ? parsed : groups.split(",").map((g) => g.trim());
    } catch (_error) {
      return groups.split(",").map((g) => g.trim());
    }
  }
  return [];
}

function getRoleFromClaims(claims) {
  const groups = normalizeGroups(claims["cognito:groups"]);
  return groups.includes("admin") ? "admin" : "user";
}

function decodeJwtPayload(token) {
  const [, payload] = token.split(".");
  if (!payload) {
    return {};
  }
  const json = Buffer.from(base64UrlToBase64(payload), "base64").toString("utf8");
  return JSON.parse(json);
}

function base64UrlToBase64(value) {
  return value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
}

function toUtcDateKey(date) {
  return date.toISOString().slice(0, 10);
}

function toUtcHourWindow(date) {
  return date.toISOString().slice(0, 13);
}

function required(value, name) {
  const parsed = optionalString(value);
  if (!parsed) {
    throw httpError(400, `${name} is required`);
  }
  return parsed;
}

function optionalString(value) {
  if (value === undefined || value === null) {
    return undefined;
  }
  const text = String(value).trim();
  return text.length ? text : undefined;
}

function normalizeGrade(value) {
  const parsed = optionalString(value);
  if (!parsed) {
    throw httpError(400, "gradeLevel is required");
  }
  return parsed;
}

function parseJsonBody(body) {
  if (!body) {
    return {};
  }
  try {
    return JSON.parse(body);
  } catch (_error) {
    throw httpError(400, "Invalid JSON body");
  }
}

function sanitizeFileName(name) {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function notFound(message) {
  return buildResponse(404, { message });
}

function ok(payload) {
  return buildResponse(200, payload);
}

function buildResponse(statusCode, payload) {
  return {
    statusCode,
    headers: CORS_HEADERS,
    body: JSON.stringify(payload)
  };
}
