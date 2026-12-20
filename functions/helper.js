const crypto = require('crypto');
const dns = require('dns');
const net = require('net');

const DISALLOWED_HOSTNAMES = new Set([
    'localhost',
    'metadata.google.internal'
]);

let activeDnsLookup = (hostname, options) => dns.promises.lookup(hostname, options);

/**
 * Overrides the DNS lookup function (primarily for unit testing).
 * Pass null/undefined to restore the default `dns.promises.lookup`.
 *
 * @param {Function|null|undefined} lookupFn Custom DNS lookup function.
 */
function setDnsLookup(lookupFn) {
    activeDnsLookup = typeof lookupFn === 'function'
        ? lookupFn
        : (hostname, options) => dns.promises.lookup(hostname, options);
}

/**
 * Parses an IPv4 dotted string into a 4-element octet array, or returns null.
 *
 * @param {string} ip IPv4 address string.
 * @returns {number[]|null}
 */
function parseIpv4Octets(ip) {
    const parts = ip.split('.');
    if (parts.length !== 4) return null;
    const octets = [];
    for (const part of parts) {
        if (!/^\d+$/.test(part)) return null;
        const num = Number(part);
        if (num < 0 || num > 255) return null;
        octets.push(num);
    }
    return octets;
}

/**
 * Checks if IPv4 octets fall in loopback, private, link-local, CGNAT, unspecified, or reserved ranges.
 *
 * @param {number[]} octets 4-element IPv4 octet array.
 * @returns {boolean}
 */
function isDisallowedIpv4Octets(octets) {
    const [a, b] = octets;
    if (a === 0) return true; // 0.0.0.0/8 (unspecified / current network)
    if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
    if (a === 127) return true; // 127.0.0.0/8 (loopback)
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
    if (a >= 224) return true; // Multicast & reserved
    return false;
}

/**
 * Expands an IPv6 literal into 8 16-bit integer groups, or returns null if invalid.
 *
 * @param {string} ip IPv6 address string.
 * @returns {number[]|null}
 */
function parseIpv6Groups(ip) {
    const zoneIndex = ip.indexOf('%');
    const clean = (zoneIndex !== -1 ? ip.slice(0, zoneIndex) : ip).toLowerCase();
    const doubleColonParts = clean.split('::');
    if (doubleColonParts.length > 2) return null;

    const parseSide = (side) => {
        if (!side) return [];
        const tokens = side.split(':');
        const out = [];
        for (let i = 0; i < tokens.length; i++) {
            const token = tokens[i];
            if (token.includes('.')) {
                if (i !== tokens.length - 1) return null;
                const octets = parseIpv4Octets(token);
                if (!octets) return null;
                out.push((octets[0] << 8) | octets[1]);
                out.push((octets[2] << 8) | octets[3]);
            } else {
                if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
                out.push(parseInt(token, 16));
            }
        }
        return out;
    };

    if (doubleColonParts.length === 1) {
        const groups = parseSide(doubleColonParts[0]);
        return groups && groups.length === 8 ? groups : null;
    }

    const left = parseSide(doubleColonParts[0]);
    const right = parseSide(doubleColonParts[1]);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    return [...left, ...new Array(missing).fill(0), ...right];
}

/**
 * Returns true if an IPv4 or IPv6 address is private, loopback, link-local, CGNAT, unspecified, or disallowed.
 *
 * @param {string} ip Raw IP address string.
 * @returns {boolean}
 */
function isPrivateOrDisallowedIp(ip) {
    if (typeof ip !== 'string' || !ip) return true;
    const clean = ip.replace(/^\[|\]$/g, '').split('%')[0];
    const ipVersion = net.isIP(clean);
    if (ipVersion === 4) {
        const octets = parseIpv4Octets(clean);
        return !octets || isDisallowedIpv4Octets(octets);
    }
    if (ipVersion === 6) {
        const groups = parseIpv6Groups(clean);
        if (!groups) return true;
        const isAllZeroPrefix6 = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0;
        // :: (unspecified) and ::1 (loopback)
        if (isAllZeroPrefix6 && groups[5] === 0 && groups[6] === 0 && (groups[7] === 0 || groups[7] === 1)) {
            return true;
        }
        // ::ffff:0:0/96 (IPv4-mapped IPv6)
        if (isAllZeroPrefix6 && groups[5] === 0xffff) {
            const octets = [
                (groups[6] >> 8) & 0xff,
                groups[6] & 0xff,
                (groups[7] >> 8) & 0xff,
                groups[7] & 0xff
            ];
            return isDisallowedIpv4Octets(octets);
        }
        // fc00::/7 (Unique local address)
        if ((groups[0] & 0xfe00) === 0xfc00) return true;
        // fe80::/10 (Link-local)
        if ((groups[0] & 0xffc0) === 0xfe80) return true;
        // ff00::/8 (Multicast)
        if ((groups[0] & 0xff00) === 0xff00) return true;
        return false;
    }
    return true;
}

/**
 * Validates that a URL uses http/https and does not target localhost, local/internal hostnames,
 * or private/loopback/link-local/CGNAT IP literals.
 *
 * @param {string} urlString URL to validate.
 * @returns {URL} Parsed URL object.
 */
function validateSafeHttpUrl(urlString) {
    let parsed;
    try {
        parsed = new URL(urlString);
    } catch (e) {
        throw new Error(`Invalid source URL format: ${urlString}`);
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Unsupported URL protocol "${parsed.protocol}" for ${urlString}. Only http: and https: are allowed.`);
    }

    const cleanHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (!cleanHost) {
        throw new Error(`Missing hostname in URL: ${urlString}`);
    }

    if (
        DISALLOWED_HOSTNAMES.has(cleanHost) ||
        cleanHost.endsWith('.localhost') ||
        cleanHost.endsWith('.local') ||
        cleanHost.endsWith('.internal')
    ) {
        throw new Error(`Disallowed local or internal hostname "${cleanHost}" in URL: ${urlString}`);
    }

    if (net.isIP(cleanHost) !== 0 && isPrivateOrDisallowedIp(cleanHost)) {
        throw new Error(`Disallowed private or reserved IP address "${cleanHost}" in URL: ${urlString}`);
    }

    return parsed;
}

/**
 * Resolves a hostname via DNS and verifies every returned IP address is public.
 *
 * @param {string} hostname Hostname or IP literal to check.
 * @param {Function} [lookupFn] Optional custom DNS lookup function.
 * @returns {Promise<void>}
 */
async function assertPublicHost(hostname, lookupFn = activeDnsLookup) {
    const cleanHost = String(hostname || '').replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (!cleanHost) {
        throw new Error('Hostname is empty.');
    }

    if (net.isIP(cleanHost) !== 0) {
        if (isPrivateOrDisallowedIp(cleanHost)) {
            throw new Error(`Disallowed private or reserved IP address: ${cleanHost}`);
        }
        return;
    }

    const records = await lookupFn(cleanHost, { all: true });
    const addresses = Array.isArray(records) ? records : (records ? [records] : []);
    if (addresses.length === 0) {
        throw new Error(`DNS lookup returned no addresses for host: ${cleanHost}`);
    }

    for (const entry of addresses) {
        const ip = entry && entry.address;
        if (!ip || isPrivateOrDisallowedIp(ip)) {
            throw new Error(`Host "${cleanHost}" resolved to a disallowed private or local IP address (${ip})`);
        }
    }
}

/**
 * Wraps text in a CDATA section while escaping any literal `]]>` terminator sequence.
 *
 * @param {string} str Input string.
 * @returns {string} Safely wrapped CDATA block.
 */
function wrapCdata(str) {
    return `<![CDATA[${String(str ?? '').replace(/\]\]>/g, ']]]]><![CDATA[>')}]]>`;
}


// --- XML/Markdown Escaping ---
function escapeXmlMinimal(unsafe) {
    if (typeof unsafe !== 'string') return '';
    return unsafe.replace(/[<>&"']/g, (c) => {
      switch (c) {
        case '<': return '&lt;';
        case '>': return '&gt;';
        case '&': return '&amp;';
        case '"': return '&quot;';
        case "'": return '&apos;';
        default: return c;
      }
    });
}

function escapeMarkdown(unsafe) {
    if (typeof unsafe !== 'string') return '';
    return unsafe
        .replace(/([\\`*_{}[\]()#+.!-])/g, '\\$1') // Escape markdown syntax characters
        .replace(/&/g, '&amp;') // Escape HTML entities that might still be interpreted
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

const NAMED_XML_ENTITIES = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'"
};

const NAMED_HTML_ENTITIES = {
    ...NAMED_XML_ENTITIES,
    nbsp: ' ',
    mdash: '\u2014',
    ndash: '\u2013',
    hellip: '\u2026',
    lsquo: '\u2018',
    rsquo: '\u2019',
    ldquo: '\u201C',
    rdquo: '\u201D',
    copy: '\u00A9',
    reg: '\u00AE',
    trade: '\u2122',
    bull: '\u2022',
    middot: '\u00B7',
    laquo: '\u00AB',
    raquo: '\u00BB',
    times: '\u00D7',
    divide: '\u00F7',
    euro: '\u20AC',
    pound: '\u00A3',
    yen: '\u00A5',
    cent: '\u00A2',
    deg: '\u00B0',
    plusmn: '\u00B1',
    frac12: '\u00BD',
    frac14: '\u00BC',
    frac34: '\u00BE'
};

/**
 * Decodes XML/HTML numeric and named character entities in a single pass so
 * sequences like `&amp;lt;` decode to `&lt;` instead of double-decoding.
 *
 * @param {string} input Raw string.
 * @param {Record<string, string>} entityMap Named entity lookup table.
 * @returns {string} Decoded string.
 */
function decodeEntities(input, entityMap) {
    if (!input || typeof input !== 'string' || !input.includes('&')) return String(input || '');
    return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (match, entity) => {
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
            const cp = parseInt(entity.slice(2), 16);
            return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
        }
        if (entity.startsWith('#')) {
            const cp = parseInt(entity.slice(1), 10);
            return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
        }
        const key = entity.toLowerCase();
        return Object.prototype.hasOwnProperty.call(entityMap, key) ? entityMap[key] : match;
    });
}

// Preserves Cheerio .text() parity on <br/> while spacing adjacent block elements.
const BLOCK_OR_BREAK_TAGS = new Set([
    'address', 'article', 'aside', 'blockquote', 'dd', 'div', 'dl', 'dt',
    'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4',
    'h5', 'h6', 'header', 'hgroup', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre',
    'section', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul'
]);

/**
 * Zero-dependency HTML-to-plain-text stripper using linear scans.
 * Removes comments, script/style bodies, and markup tags while decoding HTML entities
 * and normalizing whitespace.
 *
 * @param {unknown} htmlContent Raw HTML or text content.
 * @returns {string} Clean normalized plain text.
 */
function getCleanTextFromHtml(htmlContent) {
    if (!htmlContent) return '';
    let text = String(htmlContent);

    // Strip HTML comments and script/style element contents before tag stripping.
    text = text.replace(/<!--[\s\S]*?-->/g, ' ');
    text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ');
    text = text.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ');

    // Strip unclosed trailing script/style tags so raw code isn't leaked.
    text = text.replace(/<script\b[^>]*>[\s\S]*$/gi, ' ');
    text = text.replace(/<style\b[^>]*>[\s\S]*$/gi, ' ');

    // Replace valid opening/closing/self-closing tags linearly; insert spaces for block/break tags.
    text = text.replace(/<\/?([a-zA-Z][a-zA-Z0-9:-]*)(?:\s[^<>]*)?\/?>/g, (match, tagName) => {
        return BLOCK_OR_BREAK_TAGS.has(tagName.toLowerCase()) ? ' ' : '';
    });

    return decodeEntities(text, NAMED_HTML_ENTITIES).replace(/\s+/g, ' ').trim();
}
  
// --- Date Handling ---
/**
 * Returns true when the value is a valid Date instance.
 *
 * @param {unknown} date Candidate value.
 * @returns {boolean}
 */
function isValid(date) {
    return date instanceof Date && !Number.isNaN(date.getTime());
}

/**
 * Formats a Date as an ISO 8601 UTC timestamp without fractional milliseconds
 * (matching date-fns formatISO output).
 *
 * @param {Date} date Valid Date instance.
 * @returns {string}
 */
function formatISO(date) {
    return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function parseDateString(dateString) {
    if (!dateString || typeof dateString !== 'string') return null;
    const trimmed = dateString.trim();
    if (!trimmed) return null;

    // Support basic compact YYYYMMDD strings as well as ISO 8601 and RFC 1123/2822
    const compactMatch = /^(\d{4})(\d{2})(\d{2})$/.exec(trimmed);
    if (compactMatch) {
        const y = Number(compactMatch[1]);
        const m = Number(compactMatch[2]) - 1;
        const d = Number(compactMatch[3]);
        const compactDate = new Date(Date.UTC(y, m, d));
        if (
            compactDate.getUTCFullYear() === y &&
            compactDate.getUTCMonth() === m &&
            compactDate.getUTCDate() === d
        ) {
            return compactDate;
        }
        return null;
    }

    const parsedDate = new Date(trimmed);
    return isValid(parsedDate) ? parsedDate : null;
}

function sortFeedItems(itemsData) {
    if (!Array.isArray(itemsData)) {
        console.error("sortFeedItems received non-array input:", itemsData);
        return; 
    }
    itemsData.sort((a, b) => {
        const dateA = (a && a.dateObject instanceof Date && isValid(a.dateObject)) ? a.dateObject : null;
        const dateB = (b && b.dateObject instanceof Date && isValid(b.dateObject)) ? b.dateObject : null;
        // Sort by date descending (newest first)
        if (dateA && dateB) return dateB.getTime() - dateA.getTime();
        // Items with dates come before items without dates
        if (dateA) return -1;
        if (dateB) return 1;
        // If neither has a date, maintain original relative order (or sort by title as a secondary criterion if needed)
        return 0;
    });
}

/**
 * Sleeps for the specified duration in milliseconds.
 *
 * @param {number} ms Delay duration in ms.
 * @returns {Promise<void>}
 */
function delayMs(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Creates an in-memory per-instance token bucket rate limiter to pace upstream API calls
 * and avoid triggering per-container/IP quota bursts under concurrent requests.
 *
 * @param {object} [options] Rate limiter options.
 * @param {number} [options.tokensPerMinute=52] Sustained token refill rate per minute.
 * @param {number} [options.maxBurst=10] Maximum initial burst tokens.
 * @param {number} [options.maxWaitMs=6000] Maximum time in ms a caller will wait for a token.
 * @param {Function} [options.nowFn=Date.now] Clock function returning epoch ms.
 * @param {Function} [options.sleepFn=delayMs] Async sleep function.
 * @returns {{ acquire: () => Promise<number>, reset: () => void }}
 */
function createTokenBucket({
    tokensPerMinute = 52,
    maxBurst = 10,
    maxWaitMs = 6000,
    nowFn = Date.now,
    sleepFn = delayMs
} = {}) {
    const refillPerMs = tokensPerMinute / 60000;
    let tokens = maxBurst;
    let lastRefillMs = nowFn();

    async function acquire() {
        const now = nowFn();
        const elapsedMs = Math.max(0, now - lastRefillMs);
        if (elapsedMs > 0) {
            tokens = Math.min(maxBurst, tokens + elapsedMs * refillPerMs);
            lastRefillMs = now;
        }

        if (tokens >= 1) {
            tokens -= 1;
            return 0;
        }

        const waitMs = Math.ceil((1 - tokens) / refillPerMs);
        if (waitMs > maxWaitMs) {
            // Fail-open above maxWaitMs to prevent stacking near Cloud Run's 30s timeout.
            return 0;
        }

        tokens -= 1;
        await sleepFn(waitMs);
        return waitMs;
    }

    function reset() {
        tokens = maxBurst;
        lastRefillMs = nowFn();
    }

    return { acquire, reset };
}

const defaultSheetsRateLimiter = createTokenBucket({
    tokensPerMinute: 52,
    maxBurst: 10,
    maxWaitMs: 6000
});

/**
 * Returns true if an error represents a Google Sheets 429 quota/rate-limit error.
 *
 * @param {unknown} err Caught error object.
 * @returns {boolean}
 */
function isSheetsQuotaError(err) {
    if (!err || typeof err !== 'object') return false;
    return (
        err.code === 429 ||
        err.status === 429 ||
        (err.response && err.response.status === 429) ||
        (typeof err.message === 'string' && err.message.includes('Quota exceeded'))
    );
}

/**
 * Returns true if a Google Sheets API error is transient (429 quota or 500/502/503/504).
 *
 * @param {unknown} err Caught error object.
 * @returns {boolean}
 */
function isSheetsRetryableError(err) {
    if (isSheetsQuotaError(err)) return true;
    if (!err || typeof err !== 'object') return false;
    const status = err.status ?? err.code ?? (err.response && err.response.status);
    return status === 500 || status === 502 || status === 503 || status === 504;
}

/**
 * Executes a Google Sheets read call through the per-instance token bucket pacer,
 * retrying transient 429 quota errors with bounded jittered backoff.
 *
 * @param {Function} callFn Zero-arg async function invoking the Sheets API.
 * @param {object} [options] Pacing and retry configuration.
 * @param {{ acquire: () => Promise<number> }} [options.rateLimiter] Token bucket instance.
 * @param {number[]} [options.retryDelaysMs=[1500, 3000]] Base backoff delays per retry.
 * @param {number} [options.jitterMaxMs=500] Upper bound for additive random jitter in ms.
 * @param {Function} [options.sleepFn=delayMs] Async sleep function.
 * @param {Function} [options.randomFn=Math.random] Random generator in [0, 1).
 * @returns {Promise<any>}
 */
async function executeSheetsReadWithRetry(
    callFn,
    {
        rateLimiter = defaultSheetsRateLimiter,
        retryDelaysMs = [1500, 3000],
        jitterMaxMs = 500,
        sleepFn = delayMs,
        randomFn = Math.random
    } = {}
) {
    const maxAttempts = 1 + retryDelaysMs.length;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (rateLimiter) {
            await rateLimiter.acquire();
        }
        try {
            return await callFn();
        } catch (err) {
            if (!isSheetsRetryableError(err) || attempt >= retryDelaysMs.length) {
                throw err;
            }
            const baseDelay = retryDelaysMs[attempt];
            const jitter = Math.floor(randomFn() * jitterMaxMs);
            await sleepFn(baseDelay + jitter);
        }
    }
}

/**
 * Builds a deterministic <= 40-char quotaUser token for Google Sheets API requests.
 * Standard Google Sheet IDs are ~44 chars, exceeding the API's 40-char quotaUser limit.
 *
 * @param {string} sheetID Google Sheet ID.
 * @returns {string} 32-char hex quota bucket key per sheet.
 */
function buildSheetQuotaUser(sheetID) {
    return crypto.createHash('sha256').update(String(sheetID || '')).digest('hex').slice(0, 32);
}

const SHEETS_API_BASE_URL = 'https://sheets.googleapis.com/v4/spreadsheets';
const SHEETS_META_FIELDS = 'properties.title,sheets.properties(title,hidden)';

/**
 * Fetches JSON from the Google Sheets REST API v4, mapping error payloads to
 * Error objects with `.code` and `.status` matching googleapis/gaxios conventions.
 *
 * @param {string} url Fully constructed Google Sheets API URL.
 * @param {object} [options] Fetch options.
 * @param {Function} [options.fetchFn=global.fetch] Fetch implementation.
 * @param {number} [options.timeoutMs=15000] Request timeout in ms.
 * @returns {Promise<object>} Parsed JSON payload.
 */
async function fetchSheetsApiJson(url, { fetchFn = global.fetch, timeoutMs = 15000 } = {}) {
    const response = await fetchFn(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs)
    });

    if (!response.ok) {
        let errorPayload = null;
        let rawText = '';
        try {
            rawText = typeof response.text === 'function' ? await response.text() : '';
            if (rawText) errorPayload = JSON.parse(rawText);
        } catch (_e) {
            await cancelResponseBody(response);
        }
        const apiError = errorPayload && errorPayload.error ? errorPayload.error : null;
        const message =
            (apiError && apiError.message) ||
            (rawText ? rawText.slice(0, 500) : '') ||
            `Google Sheets API error: ${response.status} ${response.statusText || ''}`.trim();
        const err = new Error(message);
        err.code = (apiError && apiError.code) !== undefined ? apiError.code : response.status;
        err.status = response.status;
        throw err;
    }

    return response.json();
}

// --- Google Sheet Fetching ---
async function getSheetData(sheetID, sheetNames, apiKey, options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const fetchFn = opts.fetchFn || global.fetch;
    const timeoutMs = opts.timeoutMs;
    const retryOptions = {
        rateLimiter: opts.rateLimiter !== undefined ? opts.rateLimiter : defaultSheetsRateLimiter,
        retryDelaysMs: opts.retryDelaysMs,
        jitterMaxMs: opts.jitterMaxMs,
        sleepFn: opts.sleepFn,
        randomFn: opts.randomFn
    };

    for (const k of Object.keys(retryOptions)) {
        if (retryOptions[k] === undefined) delete retryOptions[k];
    }

    const quotaUser = buildSheetQuotaUser(sheetID);
    const encodedSheetId = encodeURIComponent(String(sheetID));
    const commonParams = `key=${encodeURIComponent(String(apiKey || ''))}&quotaUser=${encodeURIComponent(quotaUser)}`;
    const metaUrl = `${SHEETS_API_BASE_URL}/${encodedSheetId}?${commonParams}&fields=${encodeURIComponent(SHEETS_META_FIELDS)}`;

    const spreadsheetMeta = await executeSheetsReadWithRetry(
        () => fetchSheetsApiJson(metaUrl, { fetchFn, timeoutMs }),
        retryOptions
    );
    const sheetTitle = spreadsheetMeta.properties.title;
    let targetSheetNames = [];

    // Determine which sheet names to target
    if (sheetNames === undefined || (Array.isArray(sheetNames) && sheetNames.length === 0)) {
        // If no specific names, find the first visible sheet or default to 'Sheet1'
        const firstVisibleSheet = (spreadsheetMeta.sheets || []).find(s => !s.properties.hidden);
        targetSheetNames = firstVisibleSheet ? [firstVisibleSheet.properties.title] : ['Sheet1'];
    } else if (typeof sheetNames === 'string') {
        targetSheetNames = [sheetNames];
    } else { // sheetNames is an array
        targetSheetNames = sheetNames;
    }

    const rangesQuery = targetSheetNames.map(name => `ranges=${encodeURIComponent(String(name))}`).join('&');
    const valuesUrl = `${SHEETS_API_BASE_URL}/${encodedSheetId}/values:batchGet?${commonParams}&majorDimension=ROWS&${rangesQuery}`;
    const batchGetResponse = await executeSheetsReadWithRetry(
        () => fetchSheetsApiJson(valuesUrl, { fetchFn, timeoutMs }),
        retryOptions
    );

    const sheetData = {}; // Store data keyed by sheet name
    if (batchGetResponse.valueRanges) {
        for (const valueRange of batchGetResponse.valueRanges) {
            const bangIndex = valueRange.range.lastIndexOf('!');
            const rawTab = bangIndex >= 0 ? valueRange.range.slice(0, bangIndex) : valueRange.range;
            const rangeName = rawTab.replace(/^'|'$/g, '').replace(/''/g, "'");
            sheetData[rangeName] = valueRange.values || [];
        }
    }
    return { title: sheetTitle, sheetData };
}

// --- Sheet Data Parsing ---
function parseSheetRowAutoMode(row) {
    if (!row || row.length === 0) return null;
    let title = '', titleIndex = -1;
    // Find the first non-empty cell as title
    for (let i = 0; i < row.length; i++) {
        const cellValue = String(row[i] || '').trim();
        if (cellValue !== '') { title = cellValue; titleIndex = i; break; }
    }
    if (titleIndex === -1) return null; // Skip row if no title found

    const remainingRowData = row.filter((_, index) => index !== titleIndex);
    let link, dateObject = null, descriptionContent = '';
    const potentialDescriptionCells = [];

    for (const cell of remainingRowData) {
        const cellString = String(cell || '');
        // Check for link
        if (!link && cellString.startsWith('http')) {
            try { new URL(cellString); link = cellString; continue; } catch (e) { /* not a valid URL */ }
        }
        // Check for date
        if (!dateObject) {
            const parsed = parseDateString(cellString);
            if (parsed instanceof Date && isValid(parsed)) { dateObject = parsed; continue; }
        }
        potentialDescriptionCells.push(cellString);
    }
    descriptionContent = potentialDescriptionCells.filter(s => String(s || '').trim() !== '').join(' ');
    return { title, link, dateObject, descriptionContent };
}

function generateItemData(values, mode) {
    let items = [];
    if (mode.toLowerCase() === 'manual') {
        items = generateFeedManualModeInternal(values);
    } else { // Auto mode
        items = values.map(row => parseSheetRowAutoMode(row)).filter(item => item !== null);
    }
    // Sorting of items from a single sheet/source is done here before limiting
    sortFeedItems(items);
    return items; 
}

function generateFeedManualModeInternal(values) {
    const items = [];
    if (!values || values.length < 2) return items; // Need header + at least one data row
    const headers = values[0];
    const headerMap = {}; // Stores index for standard fields
    const customHeaderMap = {}; // Stores index for custom fields, using original header name as key

    // Define aliases for standard feed fields
    const standardFieldAliases = {
        title: ['title'],
        link: ['link', 'url', 'uri', 'href'],
        description: ['description', 'desc', 'summary', 'content', 'content:encoded'], // Treat content:encoded as description
        dateObject: ['pubdate', 'date', 'published', 'updated', 'timestamp', 'created']
    };

    // Map headers to standard fields or custom fields
    headers.forEach((header, index) => {
        if (typeof header !== 'string' || header.trim() === '') return;
        const lowerHeader = header.toLowerCase().trim();
        let foundStandard = false;
        for (const standardField in standardFieldAliases) {
            if (standardFieldAliases[standardField].includes(lowerHeader)) {
                if (headerMap[standardField] === undefined) { // Take the first mapped alias
                    headerMap[standardField] = index;
                }
                foundStandard = true;
                break;
            }
        }
        if (!foundStandard) {
            customHeaderMap[header.trim()] = index; // Use original (trimmed) header for custom fields
        }
    });

    const titleIndex = headerMap['title'];
    const linkIndex = headerMap['link'];
    const descriptionIndex = headerMap['description'];
    const dateIndex = headerMap['dateObject'];

    // Process data rows
    for (let i = 1; i < values.length; i++) {
        const row = values[i];
        if (!row || row.every(cell => String(cell || '').trim() === '')) continue; // Skip empty/whitespace-only rows

        let title = titleIndex !== undefined ? String(row[titleIndex] || '').trim() : '';
        if (title === '') title = '(Untitled)'; // Placeholder if title column exists but cell is empty

        const link = linkIndex !== undefined ? String(row[linkIndex] || '').trim() : undefined;
        const descriptionContent = descriptionIndex !== undefined ? String(row[descriptionIndex] || '') : '';
        const dateString = dateIndex !== undefined ? String(row[dateIndex] || '') : undefined;
        let dateObject = parseDateString(dateString); // Can be null

        // Collect custom fields
        const customFields = {};
        for (const originalCustomHeader in customHeaderMap) {
            const customIndex = customHeaderMap[originalCustomHeader];
            const customValue = row[customIndex] || '';
            if (String(customValue).trim() !== '') {
                // Sanitize header to create a valid XML tag name for later use
                const tagName = originalCustomHeader.replace(/[^a-zA-Z0-9_:-]/g, '_').replace(/^[^a-zA-Z_:]/, '_');
                if (tagName) { // Ensure tagName is not empty after sanitization
                    customFields[tagName] = String(customValue);
                }
            }
        }

        items.push({
             title,
             link: link || undefined, // Ensure undefined if empty
             dateObject, // Can be null
             descriptionContent,
             customFields: Object.keys(customFields).length > 0 ? customFields : undefined // Add only if non-empty
        });
    }
    return items;
}

/**
 * Filters feed items to those strictly newer than `sinceTimestamp` when valid.
 *
 * @param {Array<object>} items Feed items.
 * @param {Date|null} sinceTimestamp Cutoff timestamp.
 * @returns {Array<object>} Filtered items.
 */
function filterItemsSince(items, sinceTimestamp) {
    if (!(sinceTimestamp instanceof Date) || !isValid(sinceTimestamp)) {
        return items;
    }
    const cutoffMs = sinceTimestamp.getTime();
    return items.filter(item => {
        return item.dateObject && isValid(item.dateObject) && item.dateObject.getTime() > cutoffMs;
    });
}

function buildFeedData(sheetData, mode, sheetTitle, sheetID, requestUrl, itemLimit = 50, charLimit = 500, isPreview = false, sinceTimestamp = null, isLlmCompact = false) {
    let allItems = [];
    let anySheetWasItemLimited = false;
    let anySheetWasCharLimited = false;

    // Iterate over each sheet's data provided in sheetData object
    Object.keys(sheetData).forEach(sheetName => {
        let itemsFromSheet = generateItemData(sheetData[sheetName], mode); // generateItemData now sorts items from this sheet

        // Apply itemLimit per sheet
        if (itemsFromSheet.length > itemLimit) {
            itemsFromSheet = itemsFromSheet.slice(0, itemLimit);
            anySheetWasItemLimited = true;
        }

        // Apply charLimit per sheet (stripping HTML first when in llm_compact mode)
        itemsFromSheet = itemsFromSheet.map(item => {
            if (applyItemDescriptionLimit(item, charLimit, isLlmCompact)) {
                anySheetWasCharLimited = true;
            }
            return item;
        });
        
        allItems = allItems.concat(itemsFromSheet);
    });

    // Sort the globally combined list of (already per-sheet-limited) items
    sortFeedItems(allItems); 

    // Filter by sinceTimestamp
    allItems = filterItemsSince(allItems, sinceTimestamp);

    // Determine the latest date for the feed's lastBuildDate from the final combined & sorted list
    const latestItemDate = allItems.length > 0 && allItems[0].dateObject instanceof Date && isValid(allItems[0].dateObject)
        ? allItems[0].dateObject
        : new Date(); 
    
    const feedDescription = `Feed from Google Sheet (${mode} mode). Generated by crssnt.`;

    return {
        metadata: {
            title: sheetTitle || 'Google Sheet Feed',
            link: `https://docs.google.com/spreadsheets/d/${sheetID}`,
            feedUrl: requestUrl,
            description: feedDescription,
            lastBuildDate: latestItemDate,
            generator: 'https://github.com/tgel0/crssnt',
            id: `urn:google-sheet:${sheetID}`,
            itemCountLimited: anySheetWasItemLimited, 
            isPreview: isPreview, // True if any sheet hit its item limit
            itemCharLimited: anySheetWasCharLimited  // True if any item in any sheet hit char limit
        },
        items: allItems // This is the final list of items, potentially combined from multiple sheets
    };
}

/**
 * Applies optional HTML stripping (for llm_compact) and charLimit truncation to an item.
 * Sets `item.isHtmlStripped = true` when HTML has already been stripped so serializers do not strip twice.
 *
 * @param {object} item Feed item object.
 * @param {number} charLimit Maximum description length (or Infinity).
 * @param {boolean} isLlmCompact Whether compact LLM mode is enabled.
 * @returns {boolean} True if the item description was truncated.
 */
function applyItemDescriptionLimit(item, charLimit, isLlmCompact) {
    let desc = String(item.descriptionContent || '');
    if (isLlmCompact && !item.isHtmlStripped) {
        desc = getCleanTextFromHtml(desc);
        item.isHtmlStripped = true;
    }
    if (charLimit !== Infinity && desc.length > charLimit) {
        item.descriptionContent = desc.slice(0, charLimit) + '...';
        return true;
    }
    if (isLlmCompact) {
        item.descriptionContent = desc;
    }
    return false;
}

/**
 * Cancels an unconsumed fetch response body stream so underlying sockets are released promptly.
 *
 * @param {Response} response Fetch response object.
 * @returns {Promise<void>}
 */
async function cancelResponseBody(response) {
    if (response && response.body && typeof response.body.cancel === 'function') {
        await response.body.cancel().catch(() => {});
    }
}

// --- External Feed Fetching & Parsing ---
async function readResponseTextWithLimit(response, maxBytes, targetUrl) {
    if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const chunks = [];
        let totalBytes = 0;

        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunk = Buffer.from(value);
                totalBytes += chunk.byteLength;
                if (totalBytes > maxBytes) {
                    await reader.cancel().catch(() => {});
                    throw new Error(`Response body exceeded maximum allowed size of ${maxBytes} bytes for ${targetUrl}`);
                }
                chunks.push(chunk);
            }
            return Buffer.concat(chunks).toString('utf8');
        } catch (err) {
            await reader.cancel().catch(() => {});
            throw err;
        }
    }

    const text = await response.text();
    const byteLength = Buffer.byteLength(String(text), 'utf8');
    if (byteLength > maxBytes) {
        throw new Error(`Response body exceeded maximum allowed size of ${maxBytes} bytes for ${targetUrl}`);
    }
    return text;
}

/**
 * Reads a header value case-insensitively from either a Fetch Headers instance or a plain object.
 *
 * @param {Headers|object|undefined} headers Response headers.
 * @param {string} name Header name.
 * @returns {string|undefined} Header value if present.
 */
function getHeaderValue(headers, name) {
    if (!headers) return undefined;
    if (typeof headers.get === 'function') {
        const val = headers.get(name);
        return val === null ? undefined : val;
    }
    const lower = name.toLowerCase();
    return headers[name] !== undefined ? headers[name] : headers[lower];
}

/**
 * Fetches a remote feed source with SSRF validation, redirect enforcement, timeout, and byte limit.
 *
 * @param {string} url Target feed URL.
 * @param {object} [options] Fetch options.
 * @returns {Promise<{body: string, contentType: string, finalUrl: string}>} Fetched source payload and metadata.
 */
async function fetchSource(url, options = {}) {
    const {
        timeoutMs = 8000,
        maxBytes = 5 * 1024 * 1024,
        maxRedirects = 5,
        lookup = activeDnsLookup
    } = options;

    let currentUrl = url;
    for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount++) {
        const parsedUrl = validateSafeHttpUrl(currentUrl);
        await assertPublicHost(parsedUrl.hostname, lookup);

        const signal = AbortSignal.timeout(timeoutMs);
        const response = await fetch(parsedUrl.href, {
            headers: { 'User-Agent': 'crssnt-feed-generator/1.0 (+https://crssnt.com)' },
            redirect: 'manual',
            signal
        });

        const status = response.status;
        if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
            await cancelResponseBody(response);
            if (redirectCount >= maxRedirects) {
                throw new Error(`Too many redirects (max ${maxRedirects}) while fetching ${url}`);
            }
            const location = getHeaderValue(response.headers, 'location');
            if (!location) {
                throw new Error(`Redirect response (${status}) missing Location header for ${currentUrl}`);
            }
            currentUrl = new URL(location, parsedUrl.href).href;
            continue;
        }

        if (!response.ok) {
            await cancelResponseBody(response);
            throw new Error(`Failed to fetch ${currentUrl}: ${response.status} ${response.statusText}`);
        }

        const contentLengthHeader = getHeaderValue(response.headers, 'content-length');
        if (contentLengthHeader !== undefined && contentLengthHeader !== null) {
            const contentLength = parseInt(String(contentLengthHeader), 10);
            if (!isNaN(contentLength) && contentLength > maxBytes) {
                await cancelResponseBody(response);
                throw new Error(`Response Content-Length (${contentLength} bytes) exceeds maximum allowed size of ${maxBytes} bytes for ${currentUrl}`);
            }
        }

        const body = await readResponseTextWithLimit(response, maxBytes, currentUrl);
        const contentType = String(getHeaderValue(response.headers, 'content-type') || '');
        return { body, contentType, finalUrl: parsedUrl.href };
    }

    throw new Error(`Too many redirects (max ${maxRedirects}) while fetching ${url}`);
}

async function fetchUrlContent(url, options = {}) {
    const { body } = await fetchSource(url, options);
    return body;
}

const MAX_XML_DEPTH = 128;

function isXmlNameStart(ch) {
    return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
}

function isXmlWhitespace(ch) {
    return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function parseXmlAttributes(attrSource) {
    const attrs = {};
    const len = attrSource.length;
    let i = 0;

    while (i < len) {
        while (i < len && isXmlWhitespace(attrSource[i])) i++;
        if (i >= len || attrSource[i] === '/') break;

        const nameStart = i;
        while (i < len && !isXmlWhitespace(attrSource[i]) && attrSource[i] !== '=' && attrSource[i] !== '/') i++;
        const rawName = attrSource.slice(nameStart, i);
        if (!rawName) {
            i++;
            continue;
        }
        const name = rawName.toLowerCase();

        while (i < len && isXmlWhitespace(attrSource[i])) i++;
        let value = '';
        if (i < len && attrSource[i] === '=') {
            i++;
            while (i < len && isXmlWhitespace(attrSource[i])) i++;
            if (i < len && (attrSource[i] === '"' || attrSource[i] === "'")) {
                const quote = attrSource[i++];
                const valStart = i;
                const valEnd = attrSource.indexOf(quote, i);
                if (valEnd === -1) {
                    value = attrSource.slice(valStart);
                    i = len;
                } else {
                    value = attrSource.slice(valStart, valEnd);
                    i = valEnd + 1;
                }
            } else {
                const valStart = i;
                while (i < len && !isXmlWhitespace(attrSource[i]) && attrSource[i] !== '>') i++;
                value = attrSource.slice(valStart, i);
            }
            value = decodeEntities(value, NAMED_XML_ENTITIES);
        }
        attrs[name] = value;
    }

    return attrs;
}

/**
 * Parses an XML string into a lightweight, zero-dependency DOM tree using a linear
 * state-machine scanner with nesting depth bounds.
 *
 * @param {string} xmlString Raw XML document string.
 * @returns {{type: 'root', name: '#root', rawTag: '#root', attrs: object, children: Array<object>}} Parsed root node.
 */
function parseXmlDocument(xmlString) {
    const src = String(xmlString || '').replace(/^\uFEFF/, '');
    const len = src.length;
    const root = { type: 'root', name: '#root', rawTag: '#root', attrs: {}, children: [] };
    const stack = [root];
    let i = 0;

    const appendText = (value, isCdata = false) => {
        if (!value) return;
        stack[stack.length - 1].children.push({ type: 'text', value, isCdata });
    };

    while (i < len) {
        const lt = src.indexOf('<', i);
        if (lt === -1) {
            appendText(decodeEntities(src.slice(i), NAMED_XML_ENTITIES), false);
            break;
        }
        if (lt > i) {
            appendText(decodeEntities(src.slice(i, lt), NAMED_XML_ENTITIES), false);
            i = lt;
        }

        // XML comment <!-- ... -->
        if (src.startsWith('<!--', i)) {
            const end = src.indexOf('-->', i + 4);
            i = end === -1 ? len : end + 3;
            continue;
        }

        // CDATA section <![CDATA[ ... ]]>
        if (src.startsWith('<![CDATA[', i)) {
            const end = src.indexOf(']]>', i + 9);
            if (end === -1) {
                appendText(src.slice(i + 9), true);
                i = len;
            } else {
                appendText(src.slice(i + 9, end), true);
                i = end + 3;
            }
            continue;
        }

        // Processing instruction <? ... ?>
        if (src.startsWith('<?', i)) {
            const end = src.indexOf('?>', i + 2);
            i = end === -1 ? len : end + 2;
            continue;
        }

        // Declaration <!DOCTYPE ...> or similar (respecting optional [...] subset)
        if (src.startsWith('<!', i)) {
            let j = i + 2;
            let bracketDepth = 0;
            while (j < len) {
                const ch = src[j++];
                if (ch === '[') bracketDepth++;
                else if (ch === ']' && bracketDepth > 0) bracketDepth--;
                else if (ch === '>' && bracketDepth === 0) break;
            }
            i = j;
            continue;
        }

        // Closing tag </name>
        if (src[i + 1] === '/') {
            const end = src.indexOf('>', i + 2);
            if (end === -1) break;
            const closeName = src.slice(i + 2, end).trim().toLowerCase();
            i = end + 1;
            for (let s = stack.length - 1; s >= 1; s--) {
                if (stack[s].name === closeName) {
                    stack.length = s;
                    break;
                }
            }
            continue;
        }

        // Literal '<' not starting a valid tag name
        if (i + 1 >= len || !isXmlNameStart(src[i + 1])) {
            appendText('<', false);
            i++;
            continue;
        }

        // Opening or self-closing tag <tag attr="val" ...> (respect quoted '>' inside attributes)
        let j = i + 1;
        let activeQuote = null;
        while (j < len) {
            const ch = src[j];
            if (activeQuote) {
                if (ch === activeQuote) activeQuote = null;
            } else if (ch === '"' || ch === "'") {
                activeQuote = ch;
            } else if (ch === '>') {
                break;
            }
            j++;
        }
        if (j >= len) {
            appendText(decodeEntities(src.slice(i), NAMED_XML_ENTITIES), false);
            break;
        }

        const rawInside = src.slice(i + 1, j);
        i = j + 1;

        const trimmedRight = rawInside.trimEnd();
        const isSelfClosing = trimmedRight.endsWith('/');
        const tagBody = isSelfClosing ? trimmedRight.slice(0, -1) : trimmedRight;

        let nameEnd = 0;
        while (nameEnd < tagBody.length && !isXmlWhitespace(tagBody[nameEnd])) nameEnd++;
        const rawTag = tagBody.slice(0, nameEnd);
        if (!rawTag) continue;

        const attrs = nameEnd < tagBody.length ? parseXmlAttributes(tagBody.slice(nameEnd)) : {};
        const element = {
            type: 'element',
            name: rawTag.toLowerCase(),
            rawTag,
            attrs,
            children: []
        };

        stack[stack.length - 1].children.push(element);
        if (!isSelfClosing && stack.length < MAX_XML_DEPTH) {
            stack.push(element);
        }
    }

    return root;
}

function findChild(node, tagName) {
    if (!node || !Array.isArray(node.children)) return null;
    const target = tagName.toLowerCase();
    return node.children.find(c => c.type === 'element' && c.name === target) || null;
}

function findChildren(node, tagName) {
    if (!node || !Array.isArray(node.children)) return [];
    const target = tagName.toLowerCase();
    return node.children.filter(c => c.type === 'element' && c.name === target);
}

function findFirstDescendant(node, tagName) {
    if (!node || !Array.isArray(node.children)) return null;
    const target = tagName.toLowerCase();
    const queue = [...node.children];
    while (queue.length > 0) {
        const current = queue.shift();
        if (current.type !== 'element') continue;
        if (current.name === target) return current;
        if (current.children && current.children.length > 0) {
            queue.push(...current.children);
        }
    }
    return null;
}

function getAttr(node, attrName) {
    if (!node || !node.attrs) return undefined;
    const key = attrName.toLowerCase();
    return Object.prototype.hasOwnProperty.call(node.attrs, key) ? node.attrs[key] : undefined;
}

function getNodeText(node) {
    if (!node) return '';
    if (node.type === 'text') return node.value;
    if (!Array.isArray(node.children)) return '';
    let out = '';
    for (const child of node.children) {
        if (child.type === 'text') out += child.value;
        else if (child.type === 'element') out += getNodeText(child);
    }
    return out;
}

function serializeXmlNode(node) {
    if (!node) return '';
    if (node.type === 'text') {
        return node.isCdata ? node.value : escapeXmlMinimal(node.value);
    }
    if (node.type !== 'element') return '';
    const attrsStr = Object.entries(node.attrs || {})
        .map(([k, v]) => ` ${k}="${escapeXmlMinimal(v)}"`)
        .join('');
    if (!node.children || node.children.length === 0) {
        return `<${node.rawTag}${attrsStr}/>`;
    }
    return `<${node.rawTag}${attrsStr}>${node.children.map(serializeXmlNode).join('')}</${node.rawTag}>`;
}

function getNodeRawContent(node) {
    if (!node || !Array.isArray(node.children) || node.children.length === 0) return '';
    const hasElementChildren = node.children.some(c => c.type === 'element');
    if (!hasElementChildren) {
        return node.children.map(c => c.value || '').join('');
    }
    return node.children.map(serializeXmlNode).join('');
}

function getChildText(node, tagName) {
    return getNodeText(findChild(node, tagName)).trim();
}

/**
 * Sorts, limits, truncates, and finalizes normalized feed metadata and items for a single source.
 *
 * @param {object} metadata Normalized source metadata.
 * @param {Array<object>} items Normalized source items.
 * @param {object} [options] Normalization limits.
 * @returns {{metadata: object, items: Array<object>}} Finalized feed object.
 */
function finalizeSourceFeed(metadata, items, { itemLimit = Infinity, charLimit = Infinity, isLlmCompact = false } = {}) {
    sortFeedItems(items);

    let itemCountLimited = false;
    let itemCharLimited = false;
    let limitedItems = items;

    if (itemLimit !== Infinity && items.length > itemLimit) {
        limitedItems = items.slice(0, itemLimit);
        itemCountLimited = true;
    }

    if (charLimit !== Infinity || isLlmCompact) {
        limitedItems = limitedItems.map(item => {
            if (applyItemDescriptionLimit(item, charLimit, isLlmCompact)) {
                itemCharLimited = true;
            }
            return item;
        });
    }

    let lastBuildDate = metadata.lastBuildDate || null;
    if (!lastBuildDate && limitedItems.length > 0 && limitedItems[0].dateObject) {
        lastBuildDate = limitedItems[0].dateObject;
    }

    return {
        metadata: {
            ...metadata,
            lastBuildDate,
            itemCountLimited,
            itemCharLimited
        },
        items: limitedItems
    };
}

function normalizeParsedFeed(doc, sourceUrl, itemLimit = Infinity, charLimit = Infinity, isLlmCompact = false) {
    const parsedDoc = typeof doc === 'string' ? parseXmlDocument(doc) : doc;
    const items = [];
    let feedTitle = '', feedLink = '', feedDescription = '', feedLastBuildDate = null,
        feedLanguage = 'en', feedGenerator = 'crssnt (converted)', feedId = sourceUrl;

    const rssNode = findFirstDescendant(parsedDoc, 'rss');
    const feedNode = !rssNode ? findFirstDescendant(parsedDoc, 'feed') : null;
    const rdfNode = !rssNode && !feedNode ? findFirstDescendant(parsedDoc, 'rdf:rdf') : null;
    let sourceType = 'unknown';

    if (rssNode) {
        sourceType = 'rss';
        const channel = findChild(rssNode, 'channel');
        if (channel) {
            feedTitle = getChildText(channel, 'title');
            feedLink = getChildText(channel, 'link');
            feedDescription = getChildText(channel, 'description');
            feedLanguage = getChildText(channel, 'language') || 'en';
            feedGenerator = getChildText(channel, 'generator') || feedGenerator;
            const lastBuildDateStr = getChildText(channel, 'lastBuildDate');
            if (lastBuildDateStr) feedLastBuildDate = parseDateString(lastBuildDateStr);
            const atomLinkSelf = findChildren(channel, 'atom:link')
                .find(el => (getAttr(el, 'rel') || '').toLowerCase() === 'self');
            feedId = (atomLinkSelf && getAttr(atomLinkSelf, 'href')) || feedLink || sourceUrl;

            for (const itemEl of findChildren(channel, 'item')) {
                const title = getChildText(itemEl, 'title') || '(Untitled)';
                const guidEl = findChild(itemEl, 'guid');
                const guidText = getNodeText(guidEl).trim();
                const isGuidPermaLink = guidEl && (getAttr(guidEl, 'isPermaLink') || '').toLowerCase() === 'true';
                const link = getChildText(itemEl, 'link') || (isGuidPermaLink ? guidText : '') || undefined;
                const descriptionContent = getNodeRawContent(findChild(itemEl, 'content:encoded'))
                    || getNodeRawContent(findChild(itemEl, 'description'))
                    || '';
                const dateObject = parseDateString(getChildText(itemEl, 'pubDate'));
                const guid = guidText || link;
                items.push({ title, link, dateObject, descriptionContent, id: guid, sourceInfo: { title: feedTitle, url: sourceUrl, type: 'rss' } });
            }
        }
    } else if (feedNode) {
        sourceType = 'atom';
        feedTitle = getChildText(feedNode, 'title');
        const feedLinks = findChildren(feedNode, 'link');
        const alternateFeedLink = feedLinks.find(el => (getAttr(el, 'rel') || '').toLowerCase() === 'alternate');
        feedLink = (alternateFeedLink && getAttr(alternateFeedLink, 'href'))
            || (feedLinks[0] && getAttr(feedLinks[0], 'href'));
        feedDescription = getChildText(feedNode, 'subtitle');
        feedId = getChildText(feedNode, 'id') || sourceUrl;
        const updatedStr = getChildText(feedNode, 'updated');
        if (updatedStr) feedLastBuildDate = parseDateString(updatedStr);
        feedLanguage = getAttr(feedNode, 'xml:lang') || getChildText(feedNode, 'language') || 'en';
        const generatorNode = findChild(feedNode, 'generator');
        if (generatorNode) {
            feedGenerator = getNodeText(generatorNode).trim() || feedGenerator;
            const generatorUri = getAttr(generatorNode, 'uri');
            if (generatorUri) feedGenerator += ` (${generatorUri})`;
        }

        for (const entryEl of findChildren(feedNode, 'entry')) {
            const title = getChildText(entryEl, 'title') || '(Untitled)';
            const entryLinks = findChildren(entryEl, 'link');
            const alternateEntryLink = entryLinks.find(el => (getAttr(el, 'rel') || '').toLowerCase() === 'alternate');
            const link = (alternateEntryLink && getAttr(alternateEntryLink, 'href'))
                || (entryLinks[0] && getAttr(entryLinks[0], 'href'));
            const descriptionContent = getNodeRawContent(findChild(entryEl, 'content'))
                || getNodeRawContent(findChild(entryEl, 'summary'))
                || '';
            const updatedStrEntry = getChildText(entryEl, 'updated') || getChildText(entryEl, 'published');
            const dateObject = parseDateString(updatedStrEntry);
            const id = getChildText(entryEl, 'id') || link;
            items.push({ title, link, dateObject, descriptionContent, id, sourceInfo: { title: feedTitle, url: sourceUrl, type: 'atom' } });
        }
    } else if (rdfNode) {
        sourceType = 'rdf';
        const channel = findChild(rdfNode, 'channel');
        if (channel) {
            feedTitle = getChildText(channel, 'title');
            feedLink = getChildText(channel, 'link');
            feedDescription = getChildText(channel, 'description');
            feedLanguage = getChildText(channel, 'dc:language') || getChildText(channel, 'language') || 'en';
            const dateStr = getChildText(channel, 'dc:date') || getChildText(channel, 'lastBuildDate');
            if (dateStr) feedLastBuildDate = parseDateString(dateStr);
            feedId = getAttr(channel, 'rdf:about') || feedLink || sourceUrl;
        }

        const directItems = findChildren(rdfNode, 'item');
        const itemNodes = directItems.length > 0 ? directItems : (channel ? findChildren(channel, 'item') : []);
        for (const itemEl of itemNodes) {
            const title = getChildText(itemEl, 'title') || '(Untitled)';
            const about = getAttr(itemEl, 'rdf:about');
            const link = getChildText(itemEl, 'link') || about || undefined;
            const descriptionContent = getNodeRawContent(findChild(itemEl, 'content:encoded'))
                || getNodeRawContent(findChild(itemEl, 'description'))
                || '';
            const dateStr = getChildText(itemEl, 'dc:date') || getChildText(itemEl, 'pubDate');
            const dateObject = parseDateString(dateStr);
            const id = about || getChildText(itemEl, 'guid') || link;
            items.push({ title, link, dateObject, descriptionContent, id, sourceInfo: { title: feedTitle, url: sourceUrl, type: 'rdf' } });
        }
    } else {
        feedTitle = "Unknown or Invalid Feed Type";
        feedDescription = `Could not determine feed type (RSS, Atom, or RDF) for URL: ${sourceUrl}. Please ensure it's a valid XML feed.`;
    }

    return finalizeSourceFeed(
        {
            title: feedTitle || 'Untitled Parsed Feed',
            link: feedLink || sourceUrl,
            feedUrl: sourceUrl,
            description: feedDescription,
            lastBuildDate: feedLastBuildDate,
            language: feedLanguage,
            generator: feedGenerator,
            id: feedId,
            sourceType
        },
        items,
        { itemLimit, charLimit, isLlmCompact }
    );
}

function stripBomAndTrimStart(text) {
    return String(text || '').replace(/^\uFEFF/, '').trimStart();
}

const jsonFeedAdapter = {
    name: 'jsonfeed',
    canHandle(source) {
        const trimmed = stripBomAndTrimStart(source.body);
        if (trimmed.startsWith('<')) return false;
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) return true;
        const ct = String(source.contentType || '').toLowerCase();
        return ct.includes('application/feed+json') || ct.includes('application/json') || ct.includes('+json');
    },
    parse(source, options = {}) {
        const {
            sourceUrl = source.finalUrl || '',
            itemLimit = Infinity,
            charLimit = Infinity,
            isLlmCompact = false
        } = options;

        let data;
        try {
            data = JSON.parse(stripBomAndTrimStart(source.body));
        } catch (err) {
            throw new Error(`Invalid JSON feed from ${sourceUrl}: ${err.message}`);
        }

        const isJsonFeed = data && typeof data === 'object' && !Array.isArray(data)
            && typeof data.version === 'string'
            && /^https?:\/\/jsonfeed\.org\/version\/1(\.\d+)?\/?$/i.test(data.version.trim())
            && Array.isArray(data.items);

        if (!isJsonFeed) {
            return finalizeSourceFeed(
                {
                    title: 'Unknown or Invalid Feed Type',
                    link: sourceUrl,
                    feedUrl: sourceUrl,
                    description: `Could not determine feed type (RSS, Atom, or JSON Feed) for URL: ${sourceUrl}.`,
                    lastBuildDate: null,
                    language: 'en',
                    generator: 'crssnt (converted)',
                    id: sourceUrl,
                    sourceType: 'unknown'
                },
                [],
                { itemLimit, charLimit, isLlmCompact }
            );
        }

        const feedTitle = String(data.title || '').trim() || 'Untitled Parsed Feed';
        const feedLink = data.home_page_url || data.feed_url || sourceUrl;
        const feedDescription = String(data.description || '').trim();
        const feedLanguage = String(data.language || '').trim() || 'en';
        const feedId = data.feed_url || data.home_page_url || sourceUrl;

        const items = data.items
            .filter(entry => entry && typeof entry === 'object')
            .map(entry => {
                const title = String(entry.title || '').trim() || '(Untitled)';
                const link = entry.url || entry.external_url || undefined;
                const hasContentHtml = Boolean(entry.content_html);
                const rawDescription = String(entry.content_html || entry.content_text || entry.summary || '');
                const isPlainTextSource = !hasContentHtml && Boolean(entry.content_text || entry.summary);
                const descriptionContent = (isPlainTextSource && isLlmCompact)
                    ? rawDescription.replace(/\s+/g, ' ').trim()
                    : rawDescription;
                const dateStr = entry.date_published || entry.date_modified || '';
                const dateObject = parseDateString(dateStr);
                const id = entry.id !== undefined && entry.id !== null ? String(entry.id) : link;
                return {
                    title,
                    link,
                    dateObject,
                    descriptionContent,
                    ...(isPlainTextSource && isLlmCompact ? { isHtmlStripped: true } : {}),
                    id,
                    sourceInfo: { title: feedTitle, url: sourceUrl, type: 'jsonfeed' }
                };
            });

        return finalizeSourceFeed(
            {
                title: feedTitle,
                link: feedLink,
                feedUrl: sourceUrl,
                description: feedDescription,
                lastBuildDate: null,
                language: feedLanguage,
                generator: 'crssnt (converted)',
                id: feedId,
                sourceType: 'jsonfeed'
            },
            items,
            { itemLimit, charLimit, isLlmCompact }
        );
    }
};

const xmlFeedAdapter = {
    name: 'xml',
    canHandle(source) {
        const trimmed = stripBomAndTrimStart(source.body);
        if (trimmed.startsWith('<')) return true;
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) return false;
        const ct = String(source.contentType || '').toLowerCase();
        return ct.includes('xml') || ct.includes('rss') || ct.includes('atom');
    },
    parse(source, options = {}) {
        const {
            sourceUrl = source.finalUrl || '',
            itemLimit = Infinity,
            charLimit = Infinity,
            isLlmCompact = false
        } = options;
        const doc = parseXmlDocument(source.body);
        return normalizeParsedFeed(doc, sourceUrl, itemLimit, charLimit, isLlmCompact);
    }
};

const SOURCE_ADAPTERS = [jsonFeedAdapter, xmlFeedAdapter];

/**
 * Parses a fetched feed source using the matching SourceAdapter (JSON Feed 1.0/1.1 or XML RSS/Atom).
 *
 * @param {string|{body: string, contentType?: string, finalUrl?: string}} source Fetched source or raw body.
 * @param {object} [options] Parsing options (`sourceUrl`, `itemLimit`, `charLimit`, `isLlmCompact`).
 * @returns {{metadata: object, items: Array<object>}} Normalized feed data.
 */
function parseFeedSource(source, options = {}) {
    const normalizedSource = typeof source === 'string'
        ? { body: source, contentType: '', finalUrl: options.sourceUrl || '' }
        : (source || { body: '', contentType: '', finalUrl: '' });

    const sourceUrl = options.sourceUrl || normalizedSource.finalUrl || '';
    const adapter = SOURCE_ADAPTERS.find(candidate => candidate.canHandle(normalizedSource, options));

    if (!adapter) {
        return finalizeSourceFeed(
            {
                title: 'Unknown or Invalid Feed Type',
                link: sourceUrl,
                feedUrl: sourceUrl,
                description: `Could not determine feed type (RSS, Atom, or JSON Feed) for URL: ${sourceUrl}.`,
                lastBuildDate: null,
                language: 'en',
                generator: 'crssnt (converted)',
                id: sourceUrl,
                sourceType: 'unknown'
            },
            [],
            options
        );
    }

    return adapter.parse(normalizedSource, { ...options, sourceUrl });
}

async function processMultipleUrls(sourceUrls, requestUrl, itemLimit = 50, charLimit = 500, groupByFeed = false, sinceTimestamp = null, isLlmCompact = false) {
    let allItems = [];
    const allFeedMetadata = []; 
    const failedSources = [];
    let anyIndividualFeedWasItemLimited = false; 
    let anyIndividualFeedWasCharLimited = false; 

    const settledResults = await Promise.allSettled(
        sourceUrls.map(async (sourceUrl) => {
            const source = await fetchSource(sourceUrl);
            return parseFeedSource(source, { sourceUrl, itemLimit, charLimit, isLlmCompact });
        })
    );

    settledResults.forEach((result, index) => {
        const sourceUrl = sourceUrls[index];
        if (result.status === 'fulfilled') {
            const individualFeedData = result.value;
            if (individualFeedData && individualFeedData.items && individualFeedData.metadata.sourceType !== 'unknown') {
                allItems = allItems.concat(individualFeedData.items);
                allFeedMetadata.push(individualFeedData.metadata);
                if (individualFeedData.metadata.itemCountLimited) {
                    anyIndividualFeedWasItemLimited = true;
                }
                if (individualFeedData.metadata.itemCharLimited) {
                    anyIndividualFeedWasCharLimited = true;
                }
            } else if (individualFeedData && individualFeedData.metadata.sourceType === 'unknown') {
                console.warn(`Skipping unknown feed type from ${sourceUrl}: ${individualFeedData.metadata.title}`);
                failedSources.push({ url: sourceUrl, error: `Unknown feed type: ${individualFeedData.metadata.title}` });
            } else {
                failedSources.push({ url: sourceUrl, error: 'Empty or invalid feed data' });
            }
        } else {
            const errorMessage = result.reason instanceof Error ? result.reason.message : String(result.reason);
            console.warn(`Failed to process URL ${sourceUrl}: ${errorMessage}. Skipping this source.`);
            failedSources.push({ url: sourceUrl, error: errorMessage });
        }
    });

    if (allItems.length === 0) { 
        const err = new Error('No valid feed items could be fetched or processed from the provided URLs.');
        err.failedSources = failedSources;
        throw err;
    }

    if (!groupByFeed) {
        sortFeedItems(allItems); 
    }
    
    let finalLimitedItems = allItems; 
    
    // Filter by sinceTimestamp
    finalLimitedItems = filterItemsSince(finalLimitedItems, sinceTimestamp);
    
    const firstValidMetadata = allFeedMetadata.length > 0 ? allFeedMetadata[0] : {};
    const combinedTitle = allFeedMetadata.length > 1 
        ? `Combined Feed from ${allFeedMetadata.length} sources (up to ${itemLimit} items per source)` 
        : (firstValidMetadata.title || `Feed from ${firstValidMetadata.feedUrl || 'source'}`); 
    
    const combinedLink = requestUrl; 
    const combinedId = `urn:crssnt:combined:${crypto.createHash('sha1').update(sourceUrls.join(',')).digest('hex')}`;
    
    let overallLastBuildDate;
    if (!groupByFeed && finalLimitedItems.length > 0 && finalLimitedItems[0].dateObject instanceof Date && isValid(finalLimitedItems[0].dateObject)) {
        overallLastBuildDate = finalLimitedItems[0].dateObject;
    } else if (groupByFeed && allFeedMetadata.length > 0) {
        overallLastBuildDate = allFeedMetadata.reduce((latest, meta) => {
            if (meta.lastBuildDate && (!latest || meta.lastBuildDate.getTime() > latest.getTime())) {
                return meta.lastBuildDate;
            }
            return latest;
        }, null);
        if (!overallLastBuildDate && finalLimitedItems.length > 0) {
            let latestItemDateInGrouped = null;
            for (const item of finalLimitedItems) {
                if (item.dateObject && isValid(item.dateObject)) {
                    if (!latestItemDateInGrouped || item.dateObject.getTime() > latestItemDateInGrouped.getTime()) {
                        latestItemDateInGrouped = item.dateObject;
                    }
                }
            }
            overallLastBuildDate = latestItemDateInGrouped;
        }
    }
    overallLastBuildDate = overallLastBuildDate || new Date(); 

    let combinedFeedDescription = allFeedMetadata.length > 1
        ? `A combined feed generated from ${allFeedMetadata.length} sources (up to ${itemLimit} items per source) via crssnt.`
        : (firstValidMetadata.description || `Feed generated from ${firstValidMetadata.feedUrl || 'source'} (up to ${itemLimit} items) via crssnt.`);
    // The generic truncation notice will be added by the output functions if needed.

    return {
        metadata: {
            title: combinedTitle,
            link: combinedLink, 
            feedUrl: requestUrl, 
            description: combinedFeedDescription, 
            lastBuildDate: overallLastBuildDate,
            generator: 'https://github.com/tgel0/crssnt (combined)',
            id: combinedId,
            itemCountLimited: anyIndividualFeedWasItemLimited, 
            itemCharLimited: anyIndividualFeedWasCharLimited, 
            language: firstValidMetadata.language || 'en',
            groupByFeed: groupByFeed && sourceUrls.length > 1,
            failedSources: failedSources
        },
        items: finalLimitedItems 
    };
}


// --- Feed Output Generation ---
function generateCustomFieldsXml(customFields) {
    if (!customFields || typeof customFields !== 'object') return '';
    let customXml = '';
    for (const tagName in customFields) {
        if (tagName && typeof customFields[tagName] === 'string') {
            customXml += `<${tagName}>${escapeXmlMinimal(customFields[tagName])}</${tagName}>\n      `;
        }
    }
    return customXml.trimEnd(); 
}


function generateRssItemXml(itemData) {
    const itemDate = (itemData.dateObject instanceof Date && isValid(itemData.dateObject))
                     ? itemData.dateObject
                     : null; 

    const pubDateString = itemDate ? itemDate.toUTCString() : '';
    const pubDateElement = pubDateString ? `<pubDate>${pubDateString}</pubDate>` : '';


    const titleCDATA = wrapCdata(itemData.title || '');
    const descriptionCDATA = wrapCdata(String(itemData.descriptionContent || '')); 
    const linkElement = itemData.link ? `<link>${escapeXmlMinimal(itemData.link)}</link>` : '';
    
    let guidElement;
    if (itemData.id) { 
        guidElement = `<guid isPermaLink="${itemData.link === itemData.id && !!itemData.link}">${escapeXmlMinimal(itemData.id)}</guid>`;
    } else if (itemData.link) {
        guidElement = `<guid isPermaLink="true">${escapeXmlMinimal(itemData.link)}</guid>`;
    } else {
        const stringToHash = `${itemData.title || ''}::${itemData.descriptionContent || ''}`;
        const fallbackGuid = crypto.createHash('sha1').update(stringToHash).digest('hex');
        guidElement = `<guid isPermaLink="false">${fallbackGuid}</guid>`;
    }
    const customFieldsXml = generateCustomFieldsXml(itemData.customFields); 

    return `<item>\n                <title>${titleCDATA}</title>\n                <description>${descriptionCDATA}</description>\n                ${linkElement}\n                ${guidElement}\n                ${pubDateElement}\n                ${customFieldsXml ? customFieldsXml + '\n            ' : ''}</item>`;
}


function generateRssFeed(feedData) {
    if (!feedData || !feedData.metadata || !Array.isArray(feedData.items)) {
        console.error("Invalid feedData passed to generateRssFeed");
        return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Error Generating Feed</title><link>${escapeXmlMinimal(feedData?.metadata?.link || '')}</link><description>Could not generate feed due to invalid data.</description></channel></rss>`;
    }

    const { metadata, items } = feedData;

    const lastBuildDate = (metadata.lastBuildDate instanceof Date && isValid(metadata.lastBuildDate))
                          ? metadata.lastBuildDate
                          : new Date();
    const lastBuildDateString = lastBuildDate.toUTCString();
    const itemXmlStrings = items.map(item => generateRssItemXml(item)).join('\n            ');

    let descriptionText = metadata.description || '';
    if (metadata.isPreview) {
        const deprecationNotice = "DEPRECATION NOTICE: This /preview endpoint is deprecated and will be removed in a future update. Please migrate to the v1/sheet/rss and v1/sheet/atom endpoints for continued service. ";
        descriptionText = deprecationNotice + descriptionText;
    }
    if (metadata.itemCountLimited || metadata.itemCharLimited) {
        descriptionText += ' [Note: Feed content may be truncated due to limits.]';
    }


    return `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/">\n<channel>\n    <title>${escapeXmlMinimal(metadata.title || 'Untitled Feed')}</title>\n    <link>${escapeXmlMinimal(metadata.link || '')}</link>\n    ${metadata.feedUrl ? `<atom:link href="${escapeXmlMinimal(metadata.feedUrl)}" rel="self" type="application/rss+xml" />\n    ` : ''}<description>${escapeXmlMinimal(descriptionText || '')}</description>\n    <lastBuildDate>${lastBuildDateString}</lastBuildDate>\n    ${metadata.language ? `<language>${escapeXmlMinimal(metadata.language)}</language>\n    ` : ''}${metadata.generator ? `<generator>${escapeXmlMinimal(metadata.generator)}</generator>\n    ` : ''}${itemXmlStrings}\n</channel>\n</rss>`;
}

function generateAtomEntryXml(itemData, feedMetadata) {
    const itemDate = (itemData.dateObject instanceof Date && isValid(itemData.dateObject))
                     ? itemData.dateObject : null; 
    const updatedString = itemDate ? formatISO(itemDate) : formatISO(new Date()); 

    const title = itemData.title || 'Untitled Entry';
    const description = String(itemData.descriptionContent || ''); 
    const link = itemData.link;

    let entryId;
    if (itemData.id) { 
        entryId = itemData.id;
    } else if (link && link.startsWith('http')) { 
        entryId = link;
    } else {
        const baseId = feedMetadata.id || feedMetadata.link || `urn:uuid:${crypto.createHash('sha1').update(feedMetadata.title || 'feed').digest('hex')}`;
        const stringToHash = `${title}::${description}::${updatedString}`;
        const hash = crypto.createHash('sha1').update(stringToHash).digest('hex');
        entryId = `${baseId}:${hash}`;
    }

    const titleElement = `<title type="html">${wrapCdata(title)}</title>`; 
    const idElement = `<id>${escapeXmlMinimal(entryId)}</id>`;
    const updatedElement = `<updated>${updatedString}</updated>`;
    const linkElement = link ? `<link href="${escapeXmlMinimal(link)}" rel="alternate" />` : '';
    const contentElement = `<content type="html">${wrapCdata(description)}</content>`;
    const customFieldsXml = generateCustomFieldsXml(itemData.customFields);

    return `<entry>\n                ${titleElement}\n                ${idElement}\n                ${updatedElement}\n                ${linkElement}\n                ${contentElement}\n                ${customFieldsXml ? customFieldsXml + '\n            ' : ''}</entry>`;
}

function generateAtomFeed(feedData) {
   if (!feedData || !feedData.metadata || !Array.isArray(feedData.items)) {
       console.error("Invalid feedData passed to generateAtomFeed");
       return `<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Error Generating Feed</title><id>urn:uuid:error</id><updated>${formatISO(new Date())}</updated></feed>`;
   }
   const { metadata, items } = feedData;

   const feedUpdatedDate = (metadata.lastBuildDate instanceof Date && isValid(metadata.lastBuildDate))
                         ? metadata.lastBuildDate : new Date();
   const feedUpdatedString = formatISO(feedUpdatedDate);

   const feedId = metadata.id || metadata.feedUrl || metadata.link || `urn:uuid:${crypto.createHash('sha1').update(metadata.title || 'untitled').digest('hex')}`;
   const entryXmlStrings = items.map(item => generateAtomEntryXml(item, metadata)).join('\n            ');

   let subtitleText = metadata.description || '';
    if (metadata.itemCountLimited || metadata.itemCharLimited) {
        subtitleText += ' [Note: Feed content may be truncated due to limits.]';
    }
   const subtitleElement = subtitleText ? `<subtitle type="html">${wrapCdata(subtitleText)}</subtitle>` : '';

   return `<?xml version="1.0" encoding="utf-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom" ${metadata.language ? `xml:lang="${escapeXmlMinimal(metadata.language)}"` : ''}>\n<title>${escapeXmlMinimal(metadata.title || 'Untitled Feed')}</title>\n${subtitleElement}\n<link href="${escapeXmlMinimal(metadata.feedUrl || '')}" rel="self" type="application/atom+xml"/>\n<link href="${escapeXmlMinimal(metadata.link || '')}" rel="alternate"/>\n<id>${escapeXmlMinimal(feedId)}</id>\n<updated>${feedUpdatedString}</updated>\n${metadata.generator ? `<generator uri="https://github.com/tgel0/crssnt" version="1.0">${escapeXmlMinimal(metadata.generator)}</generator>\n` : ''}${entryXmlStrings}\n</feed>`;
}


function generateJsonFeedObject(feedData, groupByFeedInternal = false, multipleSources = false, isLlmCompact = false) {
    if (!feedData || !feedData.metadata || !Array.isArray(feedData.items)) {
        console.error("Invalid feedData passed to generateJsonFeedObject");
        return { version: "https://jsonfeed.org/version/1.1", title: "Error Generating Feed", items: [] };
    }
    const { metadata, items } = feedData;

    let descriptionText = metadata.description || '';
    if (!isLlmCompact && (metadata.itemCountLimited || metadata.itemCharLimited)) { 
        descriptionText += ' Note: This feed may be incomplete due to configured limits.';
    }

    const mapItemToJson = (item) => {
        const itemDate = (item.dateObject instanceof Date && isValid(item.dateObject)) ? item.dateObject : null;
        let itemId;
        if (item.id) itemId = item.id;
        else if (item.link && item.link.startsWith('http')) itemId = item.link;
        else {
            const stringToHash = `${item.title || ''}::${String(item.descriptionContent || '')}::${itemDate ? formatISO(itemDate) : 'no-date'}`;
            itemId = `${metadata.id || 'urn:uuid:temp'}:${crypto.createHash('sha1').update(stringToHash).digest('hex')}`;
        }
        
        const description = String(item.descriptionContent || '');
        const contentText = isLlmCompact
            ? (item.isHtmlStripped ? description : getCleanTextFromHtml(description))
            : description;

        const jsonItem = {
            id: isLlmCompact ? undefined : itemId, 
            url: item.link, 
            title: item.title,
            content_text: contentText,
            date_published: itemDate ? formatISO(itemDate) : undefined, 
        };
        
        if (item.customFields && !isLlmCompact) { 
            jsonItem._crssnt_custom_fields = item.customFields;
        }
        
        if (metadata.groupByFeed && item.sourceInfo) { 
            jsonItem._source_feed = {
                title: item.sourceInfo.title,
            };
            if (!isLlmCompact && item.sourceInfo.url) { 
                 jsonItem._source_feed.url = item.sourceInfo.url;
            }
        }
        for (const key of Object.keys(jsonItem)) {
            if (jsonItem[key] === undefined) delete jsonItem[key];
        }
        return jsonItem;
    };

    const jsonFeed = {
        version: "https://jsonfeed.org/version/1.1",
        title: isLlmCompact ? undefined : (metadata.title || 'Untitled Feed'), 
        home_page_url: isLlmCompact ? undefined : metadata.link, 
        feed_url: isLlmCompact ? undefined : metadata.feedUrl,   
        description: isLlmCompact ? undefined : descriptionText, 
        items: items.map(mapItemToJson)
    };

    if (!isLlmCompact) {
        if (metadata.language) jsonFeed.language = metadata.language;
        if (metadata.generator) jsonFeed._crssnt_generator = metadata.generator;
    }

    if (Array.isArray(metadata.failedSources) && metadata.failedSources.length > 0) {
        jsonFeed._crssnt_failed_sources = metadata.failedSources;
    }
    
    for (const key of Object.keys(jsonFeed)) {
        if (jsonFeed[key] === undefined) delete jsonFeed[key];
    }
    return jsonFeed;
}


function generateMarkdown(feedData, groupByFeedInternal = false, multipleSources = false, isLlmCompact = false) { 
   if (!feedData || !feedData.metadata || !Array.isArray(feedData.items)) {
       return isLlmCompact ? "Error: Invalid data." : "# Error Generating Feed\n\nCould not generate feed due to invalid data.";
   }
   const { metadata, items } = feedData;
   let md = '';

   if (isLlmCompact) {
       const itemStrings = [];
       if (metadata.groupByFeed) {
           const groupedItems = {};
           items.forEach(item => {
               const sourceKey = item.sourceInfo ? item.sourceInfo.url : 'unknown_source';
               if (!groupedItems[sourceKey]) {
                   groupedItems[sourceKey] = {
                       title: item.sourceInfo ? item.sourceInfo.title : 'Unknown Source',
                       items: []
                   };
               }
               groupedItems[sourceKey].items.push(item);
           });

           for (const sourceKey in groupedItems) {
               const group = groupedItems[sourceKey];
               let groupString = `# ${group.title}`; 
               const groupItemStrings = [];
               group.items.forEach(item => {
                   let itemStr = `## ${item.title || '(Untitled)'}`;
                   const cleanDescription = item.isHtmlStripped
                       ? String(item.descriptionContent || '')
                       : getCleanTextFromHtml(item.descriptionContent);
                   if (cleanDescription) {
                       itemStr += ` ${cleanDescription}`;
                   }
                   if (item.link) itemStr += ` Link: ${item.link}`;
                   if (item.dateObject && isValid(item.dateObject)) itemStr += ` Date: ${formatISO(item.dateObject)}`;
                   groupItemStrings.push(itemStr);
               });
               groupString += " " + groupItemStrings.join(" --- "); 
               itemStrings.push(groupString);
           }
       } else { 
           items.forEach(item => {
               let itemStr = `# ${item.title || '(Untitled)'}`;
               const cleanDescription = item.isHtmlStripped
                   ? String(item.descriptionContent || '')
                   : getCleanTextFromHtml(item.descriptionContent);
               if (cleanDescription) {
                   itemStr += ` ${cleanDescription}`;
               }
               if (item.link) itemStr += ` Link: ${item.link}`;
               if (item.dateObject && isValid(item.dateObject)) itemStr += ` Date: ${formatISO(item.dateObject)}`;
               itemStrings.push(itemStr);
           });
       }
       md = itemStrings.join(" ||| "); 

       return md.trim();
   }

   // Regular Markdown output 
   md += `# ${escapeMarkdown(metadata.title || 'Untitled Feed')}\n\n`;
   if (metadata.link) md += `**Source (Combined View):** [${escapeMarkdown(metadata.link)}](${escapeMarkdown(metadata.link)})\n`;
   if (metadata.feedUrl) md += `**Feed URL (This Feed):** [${escapeMarkdown(metadata.feedUrl)}](${escapeMarkdown(metadata.feedUrl)})\n`;
   if (metadata.description) md += `\n*${escapeMarkdown(metadata.description)}*\n`;
    if (metadata.itemCountLimited || metadata.itemCharLimited) { 
        md += `\n**Note: Feed content may be truncated due to limits.**\n`;
    }
   md += `\n---\n\n`;

   if (items.length === 0) {
       md += "_No items found._\n";
   } else {
       if (metadata.groupByFeed) { 
           const groupedItems = {};
           items.forEach(item => {
               const sourceKey = item.sourceInfo ? item.sourceInfo.url : 'unknown_source';
               if (!groupedItems[sourceKey]) {
                   groupedItems[sourceKey] = {
                       title: item.sourceInfo ? item.sourceInfo.title : 'Unknown Source',
                       url: item.sourceInfo ? item.sourceInfo.url : '#',
                       items: []
                   };
               }
               groupedItems[sourceKey].items.push(item);
           });
           for (const sourceKey in groupedItems) {
               const group = groupedItems[sourceKey];
               md += `## From: ${escapeMarkdown(group.title)} ([${escapeMarkdown(group.url)}](${escapeMarkdown(group.url)}))\n\n`;
               for (const item of group.items) {
                   md += renderMarkdownItem(item);
               }
           }
       } else {
           for (const item of items) {
               md += renderMarkdownItem(item);
           }
       }
   }
   return md;
}

function renderMarkdownItem(item) {
    let itemMd = `### ${escapeMarkdown(item.title || '(Untitled)')}\n\n`;
    if (item.dateObject instanceof Date && isValid(item.dateObject)) {
        const utcFormatted = new Intl.DateTimeFormat('en-US', {
            dateStyle: 'long',
            timeStyle: 'medium',
            timeZone: 'UTC'
        }).format(item.dateObject);
        itemMd += `*Published: ${utcFormatted} (UTC)*\n`;
    }
    if (item.link) {
        itemMd += `**Link:** [${escapeMarkdown(item.link)}](${escapeMarkdown(item.link)})\n`;
    }
    itemMd += `\n${String(item.descriptionContent || '')}\n\n`; 
    if (item.customFields) {
        itemMd += `**Custom Fields:**\n`;
        for (const key in item.customFields) {
            itemMd += `* ${escapeMarkdown(key)}: ${escapeMarkdown(String(item.customFields[key]))}\n`;
        }
        itemMd += `\n`;
    }
    itemMd += `\n---\n\n`;
    return itemMd;
}


function generateBlockedFeedPlaceholder(sheetID, outputFormat, feedBaseUrl) {
    const statusCode = 410; 
    let placeholderFeed = '', contentType = '';
    const placeholderTitle = "Feed Unavailable";
    const placeholderDesc = `The requested Google Sheet (ID: ${sheetID}) is currently unavailable or has been blocked by the administrator.`;
    const placeholderLink = 'https://crssnt.com/'; 
    if (outputFormat === 'atom') {
        contentType = 'application/atom+xml; charset=utf8';
        const updated = formatISO(new Date());
        const feedId = `urn:crssnt:blocked:${sheetID}`;
        placeholderFeed = `<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>${escapeXmlMinimal(placeholderTitle)}</title><link href="${escapeXmlMinimal(placeholderLink)}" rel="alternate"/><id>${escapeXmlMinimal(feedId)}</id><updated>${updated}</updated><subtitle>${escapeXmlMinimal(placeholderDesc)}</subtitle><entry><title>Sheet Unavailable</title><id>${escapeXmlMinimal(feedId)}:entry:${Date.now()}</id><updated>${updated}</updated><content type="text">${escapeXmlMinimal(placeholderDesc)}</content></entry></feed>`;
    } else { 
        contentType = 'application/rss+xml; charset=utf8';
        const pubDate = new Date().toUTCString(); 
        placeholderFeed = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${escapeXmlMinimal(placeholderTitle)}</title><link>${escapeXmlMinimal(placeholderLink)}</link><description>${escapeXmlMinimal(placeholderDesc)}</description><lastBuildDate>${pubDate}</lastBuildDate><item><title>Sheet Unavailable</title><description>${escapeXmlMinimal(placeholderDesc)}</description><pubDate>${pubDate}</pubDate><guid isPermaLink="false">unavailable-${escapeXmlMinimal(sheetID)}-${Date.now()}</guid></item></channel></rss>`;
    }
    return { feedXml: placeholderFeed, contentType, statusCode };
}

/**
 * Resolves the effective character limit from a query parameter, falling back to defaultCharLimit
 * and capping at maxCharLimit.
 *
 * @param {string|number|undefined} queryCharLimit Raw `char_limit` query value.
 * @param {number} defaultCharLimit Default limit defined by the endpoint.
 * @param {number} [maxCharLimit=10000] Maximum allowed character limit.
 * @returns {number} Effective character limit.
 */
function resolveCharLimit(queryCharLimit, defaultCharLimit, maxCharLimit = 10000) {
    if (queryCharLimit !== undefined && queryCharLimit !== null && queryCharLimit !== '') {
        const parsed = parseInt(queryCharLimit, 10);
        if (!isNaN(parsed) && parsed > 0) {
            return Math.min(parsed, maxCharLimit);
        }
    }
    return defaultCharLimit;
}

/**
 * Builds an RFC 9457 Problem Details payload for structured machine-readable error responses.
 *
 * @param {number} status HTTP status code.
 * @param {object} options Problem detail fields.
 * @returns {object} RFC 9457 Problem Details object.
 */
function buildProblemDetails(status, {
    type,
    title,
    detail,
    code,
    remediation,
    retryable = false,
    ...extensions
}) {
    return {
        type: `https://crssnt.com/errors/${type}`,
        title,
        status,
        detail,
        code,
        ...(remediation ? { remediation } : {}),
        retryable,
        ...extensions
    };
}

module.exports = {
    getSheetData, buildFeedData, fetchSource, fetchUrlContent, parseXmlDocument,
    normalizeParsedFeed, parseFeedSource, finalizeSourceFeed, processMultipleUrls,
    generateRssFeed, generateAtomFeed, getCleanTextFromHtml,
    generateJsonFeedObject, generateMarkdown, generateBlockedFeedPlaceholder, parseDateString,
    escapeMarkdown, escapeXmlMinimal, resolveCharLimit, buildProblemDetails,
    validateSafeHttpUrl, assertPublicHost, isPrivateOrDisallowedIp, setDnsLookup, wrapCdata,
    buildSheetQuotaUser, createTokenBucket, isSheetsQuotaError, isSheetsRetryableError,
    executeSheetsReadWithRetry, defaultSheetsRateLimiter, isValid, formatISO
};
