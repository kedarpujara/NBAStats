// Vercel serverless proxy for the r/nba feed.
//
// Source chain, in order:
// 1. OAuth JSON (only when REDDIT_CLIENT_ID + REDDIT_CLIENT_SECRET are set
//    in the Vercel env). This is Reddit's only supported server-side path:
//    since 2024 Reddit 403s unauthenticated JSON and 404/429s RSS from
//    datacenter IPs, which is what broke the feed in Dec 2026.
// 2. Unauthenticated JSON — kept as a cheap first try when OAuth is not
//    configured; still 403s from most datacenter IPs.
// 3. RSS at the current /.rss path (the old /hot.rss path now 404s).
//    RSS carries no upvotes/comment counts, but keeps the feed alive.
//
// The JSON paths are preferred because they include upvotes, comment
// counts, and a real permalink. Reddit recommends a UA of the form
// `<platform>:<app-id>:<version> (by /u/<username>)`.

const JSON_USER_AGENT = 'web:nbastats:v1.0 (by /u/nbastats)';
const RSS_USER_AGENT = 'NBAStats/1.0 (web app)';

const decodeHtml = (str) => str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");

// Single-line JSON log so Vercel's log inspector keeps each event on its own row.
const log = (level, msg, data = {}) => {
    const entry = { ts: new Date().toISOString(), source: 'api/reddit', level, msg, ...data };
    const line = JSON.stringify(entry);
    if (level === 'error') console.error(line);
    else console.warn(line);
};

const cleanThumbnail = (thumb) => {
    if (!thumb || typeof thumb !== 'string') return null;
    if (thumb === 'self' || thumb === 'default' || thumb === 'nsfw' || thumb === 'spoiler') return null;
    if (!thumb.startsWith('http')) return null;
    return thumb;
};

const mapJsonListing = (data) => {
    if (!data?.data?.children) {
        throw new Error('reddit json missing data.children');
    }

    const children = data.data.children.map((child) => {
        const post = child?.data || {};
        const permalink = post.permalink || '';
        const postUrl = permalink ? `https://www.reddit.com${permalink}` : (post.url_overridden_by_dest || post.url || '');
        return {
            data: {
                id: post.id || '',
                title: post.title || '',
                url: postUrl,
                author: post.author || 'unknown',
                ups: typeof post.ups === 'number' ? post.ups : 0,
                num_comments: typeof post.num_comments === 'number' ? post.num_comments : 0,
                thumbnail: cleanThumbnail(post.thumbnail),
                created: post.created_utc ?? 0,
            },
        };
    });

    return {
        data: {
            children,
            after: data.data.after || null,
        },
    };
};

const fetchFromJson = async (limit, after) => {
    let url = `https://www.reddit.com/r/nba/hot.json?limit=${limit}&raw_json=1`;
    if (after) url += `&after=${encodeURIComponent(after)}`;
    const start = Date.now();

    const response = await fetch(url, {
        headers: {
            'User-Agent': JSON_USER_AGENT,
            'Accept': 'application/json',
        },
    });

    const duration = Date.now() - start;
    log('info', 'reddit json fetch complete', { status: response.status, duration_ms: duration });

    if (!response.ok) {
        const bodySnippet = await response.text().catch(() => '');
        const err = new Error(`reddit json HTTP ${response.status}`);
        err.status = response.status;
        err.bodySnippet = bodySnippet.slice(0, 200);
        throw err;
    }

    return mapJsonListing(await response.json());
};

// App-only OAuth (client_credentials). Requires a Reddit app registered at
// reddit.com/prefs/apps with its id/secret in the Vercel env. The token is
// cached in module scope so warm invocations reuse it until near expiry.
let oauthTokenCache = { token: null, expiresAt: 0 };

const getOAuthToken = async () => {
    if (oauthTokenCache.token && Date.now() < oauthTokenCache.expiresAt) {
        return oauthTokenCache.token;
    }
    const basic = Buffer.from(
        `${process.env.REDDIT_CLIENT_ID}:${process.env.REDDIT_CLIENT_SECRET}`
    ).toString('base64');
    const response = await fetch('https://www.reddit.com/api/v1/access_token', {
        method: 'POST',
        headers: {
            'Authorization': `Basic ${basic}`,
            'User-Agent': JSON_USER_AGENT,
            'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'grant_type=client_credentials',
    });
    if (!response.ok) {
        const err = new Error(`reddit oauth token HTTP ${response.status}`);
        err.status = response.status;
        throw err;
    }
    const data = await response.json();
    if (!data.access_token) throw new Error('reddit oauth token missing access_token');
    oauthTokenCache = {
        token: data.access_token,
        expiresAt: Date.now() + Math.max(60, (data.expires_in || 3600) - 60) * 1000,
    };
    return oauthTokenCache.token;
};

const fetchFromOAuth = async (limit, after) => {
    const token = await getOAuthToken();
    let url = `https://oauth.reddit.com/r/nba/hot?limit=${limit}&raw_json=1`;
    if (after) url += `&after=${encodeURIComponent(after)}`;
    const start = Date.now();

    const response = await fetch(url, {
        headers: {
            'Authorization': `Bearer ${token}`,
            'User-Agent': JSON_USER_AGENT,
            'Accept': 'application/json',
        },
    });

    const duration = Date.now() - start;
    log('info', 'reddit oauth fetch complete', { status: response.status, duration_ms: duration });

    if (!response.ok) {
        const bodySnippet = await response.text().catch(() => '');
        const err = new Error(`reddit oauth HTTP ${response.status}`);
        err.status = response.status;
        err.bodySnippet = bodySnippet.slice(0, 200);
        throw err;
    }

    return mapJsonListing(await response.json());
};

const fetchFromRss = async (limit, after) => {
    // Reddit retired the /hot.rss path (404s as of Dec 2026); feeds now live
    // at the /.rss suffix form.
    let url = `https://www.reddit.com/r/nba/hot/.rss?limit=${limit}`;
    if (after) url += `&after=${encodeURIComponent(after)}`;
    const start = Date.now();

    const response = await fetch(url, {
        headers: {
            'User-Agent': RSS_USER_AGENT,
            'Accept': 'application/rss+xml, application/xml, text/xml',
        },
    });

    const duration = Date.now() - start;
    log('info', 'reddit rss fetch complete', { status: response.status, duration_ms: duration });

    if (!response.ok) {
        const err = new Error(`reddit rss HTTP ${response.status}`);
        err.status = response.status;
        throw err;
    }

    const xml = await response.text();
    // Parse Atom XML entries - split on entry boundaries
    const entries = xml.split('<entry>').slice(1);

    const posts = entries.map((entry, idx) => {
        // Use [^<]* (not [\s\S]*?) - content field is huge and causes [\s\S]*? to fail
        const getSimpleTag = (tag) => {
            const match = entry.match(new RegExp(`<${tag}>([^<]*)<\\/${tag}>`));
            return match ? match[1].trim() : '';
        };

        const title = decodeHtml(getSimpleTag('title'));

        const authorName = entry.match(/<author><name>([^<]+)<\/name>/)?.[1] || 'unknown';
        const author = authorName.replace('/u/', '');

        // Link format: <link href="https://www.reddit.com/r/nba/..." />
        const linkMatch = entry.match(/href="(https:\/\/www\.reddit\.com\/r\/nba\/[^"]+)"/);
        const postUrl = linkMatch ? linkMatch[1] : '';

        const updated = getSimpleTag('updated');
        const created = updated ? Math.floor(new Date(updated).getTime() / 1000) : 0;

        // ID format: t3_XXXXXX — extract the base36 id after t3_
        const rawId = getSimpleTag('id');
        const id = rawId.startsWith('t3_') ? rawId.slice(3) : `post_${idx}`;

        const thumbnailMatch = entry.match(/media:thumbnail url="([^"]+)"/);
        const thumbnail = thumbnailMatch ? thumbnailMatch[1] : null;

        return { id, title, url: postUrl, author, ups: 0, num_comments: 0, thumbnail, created };
    });

    const validPosts = posts.filter((p) => p.url && p.title);

    return {
        data: {
            children: validPosts.map((p) => ({ data: p })),
            after: null,
        },
    };
};

export default async function handler(req, res) {
    const { limit = 25, after } = req.query;
    const requestStart = Date.now();
    const oauthConfigured = !!(process.env.REDDIT_CLIENT_ID && process.env.REDDIT_CLIENT_SECRET);
    log('info', 'request received', { limit, after: after || null, oauth_configured: oauthConfigured });

    let result;
    let source = null;
    const errors = {};

    if (oauthConfigured) {
        try {
            result = await fetchFromOAuth(limit, after);
            source = 'oauth';
        } catch (err) {
            errors.oauthError = { message: err.message, status: err.status, bodySnippet: err.bodySnippet };
            log('warn', 'oauth path failed, falling back to json', errors.oauthError);
        }
    }

    if (!result) {
        try {
            result = await fetchFromJson(limit, after);
            source = 'json';
        } catch (err) {
            errors.jsonError = { message: err.message, status: err.status, bodySnippet: err.bodySnippet };
            log('warn', 'json path failed, falling back to rss', errors.jsonError);
        }
    }

    if (!result) {
        try {
            result = await fetchFromRss(limit, after);
            source = 'rss';
        } catch (rssErr) {
            errors.rssError = { message: rssErr.message, status: rssErr.status };
            log('error', 'all reddit paths failed', {
                ...errors,
                duration_ms: Date.now() - requestStart,
            });
            res.setHeader('Access-Control-Allow-Origin', '*');
            return res.status(502).json({
                error: 'Failed to fetch from Reddit',
                ...errors,
            });
        }
    }

    const totalDuration = Date.now() - requestStart;
    log('info', 'request complete', {
        source,
        post_count: result.data.children.length,
        duration_ms: totalDuration,
        errors: Object.keys(errors).length ? errors : null,
    });

    res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('X-Reddit-Source', source);
    return res.status(200).json(result);
}
