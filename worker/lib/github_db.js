// GitHub REST Contents API JSON store for Cloudflare Workers.
// Never log or return env.GITHUB_TOKEN anywhere.

const CACHE_TTL_MS = 20 * 1000;
const MAX_CONFLICT_RETRIES = 3;
const API_BASE = 'https://api.github.com';
const USER_AGENT = 'CineSpace-Worker';

const readCache = new Map();

function getConfig(env) {
  const token = String(env?.GITHUB_TOKEN || '').trim();
  const repo = String(env?.GITHUB_REPO || 'akshitt/CineSpace').trim();
  const branch = String(env?.GITHUB_DATA_BRANCH || 'data').trim();
  return { token, repo, branch };
}

export function hasGithubDb(env) {
  const { token, repo } = getConfig(env);
  return Boolean(token && repo && /^[^/\s]+\/[^/\s]+$/.test(repo));
}

function redactSecret(msg, secret) {
  const text = String(msg || 'GitHub DB error');
  if (!secret) return text;
  return text.split(secret).join('[redacted]');
}

function cloneValue(val) {
  if (val === undefined) return undefined;
  return JSON.parse(JSON.stringify(val));
}

function encodePath(filePath) {
  return String(filePath || '')
    .replace(/^\/+/, '')
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function cacheKeyFor(repo, branch, filePath) {
  return `${repo}#${branch}:${filePath}`;
}

function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToUtf8(b64) {
  const clean = String(b64 || '').replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder('utf-8').decode(bytes);
}

function githubHeaders(token, extra = {}) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': USER_AGENT,
    'X-GitHub-Api-Version': '2022-11-28',
    ...extra
  };
}

function makeError(message, statusCode, secret) {
  const err = new Error(redactSecret(message, secret));
  err.statusCode = statusCode;
  return err;
}

async function fetchRawFile(env, filePath, fallback, { bypassCache = false } = {}) {
  const { token, repo, branch } = getConfig(env);
  if (!token || !repo) {
    throw makeError('GitHub DB is not configured (missing GITHUB_TOKEN secret).', 503, token);
  }

  const key = cacheKeyFor(repo, branch, filePath);
  const now = Date.now();
  if (!bypassCache) {
    const cached = readCache.get(key);
    if (cached && now < cached.expiresAt) {
      return { value: cloneValue(cached.value), sha: cached.sha };
    }
  }

  const url = `${API_BASE}/repos/${repo}/contents/${encodePath(filePath)}?ref=${encodeURIComponent(branch)}`;
  let res;
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: githubHeaders(token),
      signal: AbortSignal.timeout(10000)
    });
  } catch (err) {
    throw makeError(`GitHub DB read failed: ${err?.message || 'network error'}`, 502, token);
  }

  if (res.status === 404) {
    const clonedFallback = cloneValue(fallback);
    readCache.set(key, { value: clonedFallback, sha: null, expiresAt: now + CACHE_TTL_MS });
    return { value: cloneValue(clonedFallback), sha: null };
  }

  if (!res.ok) {
    const detail = await res.json().catch(() => null);
    const reason = detail?.message || `GitHub API returned HTTP ${res.status}`;
    throw makeError(`GitHub DB read error: ${reason}`, res.status === 401 || res.status === 403 ? 502 : 502, token);
  }

  const data = await res.json();
  const sha = typeof data?.sha === 'string' ? data.sha : null;
  let contentB64 = typeof data?.content === 'string' ? data.content : '';

  // Files larger than 1 MB omit inline content on the Contents API; load via Git Blobs API.
  if (!contentB64 && sha && Number(data?.size) > 0) {
    const blobRes = await fetch(`${API_BASE}/repos/${repo}/git/blobs/${encodeURIComponent(sha)}`, {
      method: 'GET',
      headers: githubHeaders(token),
      signal: AbortSignal.timeout(12000)
    });
    if (!blobRes.ok) {
      const detail = await blobRes.json().catch(() => null);
      throw makeError(`GitHub DB blob read error: ${detail?.message || `HTTP ${blobRes.status}`}`, 502, token);
    }
    const blobData = await blobRes.json();
    contentB64 = typeof blobData?.content === 'string' ? blobData.content : '';
  }

  let parsed;
  try {
    const text = contentB64 ? base64ToUtf8(contentB64) : '';
    parsed = text.trim() ? JSON.parse(text) : cloneValue(fallback);
  } catch {
    parsed = cloneValue(fallback);
  }

  readCache.set(key, { value: cloneValue(parsed), sha, expiresAt: now + CACHE_TTL_MS });
  return { value: parsed, sha };
}

export async function readJsonFile(env, file, fallback) {
  if (!hasGithubDb(env)) {
    return cloneValue(fallback);
  }
  const { value } = await fetchRawFile(env, file, fallback);
  return value;
}

export async function updateJsonFile(env, file, fallback, mutatorFn, commitMessage) {
  const { token, repo, branch } = getConfig(env);
  if (!hasGithubDb(env)) {
    throw makeError('GitHub DB is not configured (missing GITHUB_TOKEN secret).', 503, token);
  }

  const key = cacheKeyFor(repo, branch, file);
  const url = `${API_BASE}/repos/${repo}/contents/${encodePath(file)}`;
  const message = String(commitMessage || `Update ${file}`).slice(0, 140);

  let lastConflictMessage = 'GitHub DB write conflict';

  for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt++) {
    const { value: current, sha } = await fetchRawFile(env, file, fallback, { bypassCache: true });
    const working = cloneValue(current);
    const result = await mutatorFn(working);
    const nextValue = result !== undefined ? result : working;
    const serialized = JSON.stringify(nextValue, null, 2);
    const payload = {
      message,
      content: utf8ToBase64(serialized),
      branch
    };
    if (sha) {
      payload.sha = sha;
    }

    let res;
    try {
      res = await fetch(url, {
        method: 'PUT',
        headers: githubHeaders(token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000)
      });
    } catch (err) {
      throw makeError(`GitHub DB write failed: ${err?.message || 'network error'}`, 502, token);
    }

    if (res.ok) {
      // Invalidate immediately so subsequent reads reflect the committed state.
      readCache.delete(key);
      return nextValue;
    }

    const detail = await res.json().catch(() => null);
    const reason = detail?.message || `GitHub API returned HTTP ${res.status}`;

    if ((res.status === 409 || res.status === 422) && attempt < MAX_CONFLICT_RETRIES) {
      lastConflictMessage = reason;
      readCache.delete(key);
      continue;
    }

    throw makeError(`GitHub DB write error: ${reason}`, res.status === 409 ? 409 : 502, token);
  }

  throw makeError(`GitHub DB write conflict after retries: ${lastConflictMessage}`, 409, token);
}
