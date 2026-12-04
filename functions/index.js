const { onRequest } = require("firebase-functions/v2/https");
const { setGlobalOptions } = require("firebase-functions/v2");
const { initializeApp } = require("firebase-admin/app");

const feedUtils = require('./helper.js');

setGlobalOptions({ 
  region: "us-central1",
  timeoutSeconds: 30
});

const api_key_2nd_gen = process.env.SHEETS_API_KEY;
const BLOCKED_SHEET_IDS_STRING = process.env.BLOCKED_SHEET_IDS || "";
const BLOCKED_SHEET_IDS = new Set(BLOCKED_SHEET_IDS_STRING.split(',').map(id => id.trim()).filter(id => id));

initializeApp();

/**
 * Sends an RFC 9457 Problem Details JSON response.
 *
 * @param {import('firebase-functions/v2/https').Response} response Express/Firebase response object.
 * @param {number} statusCode HTTP status code.
 * @param {object} problemOptions Problem Details fields.
 * @returns {import('firebase-functions/v2/https').Response}
 */
function sendProblemResponse(response, statusCode, problemOptions) {
  const payload = feedUtils.buildProblemDetails(statusCode, problemOptions);
  return response
    .status(statusCode)
    .contentType('application/problem+json; charset=utf-8')
    .send(JSON.stringify(payload, null, 2));
}

/**
 * Handles requests for converting Google Sheet data into a feed (RSS, Atom, JSON, Markdown).
 * It fetches data from a specified Google Sheet, processes it, and formats it into the desired feed type.
 *
 * @param {import('firebase-functions/v2/https').Request} request The Firebase Functions request object.
 *   Expects sheet ID in query `id` or as a path segment. Optional query params: `name` (sheet name),
 *   `use_manual_mode`, `llm_compact`, `timestamp`, `max_items`.
 * @param {import('firebase-functions/v2/https').Response} response The Firebase Functions response object.
 * @param {string} [outputFormat='rss'] The desired output format ('rss', 'atom', 'json', 'markdown').
 * @param {number} [functionDefinedItemLimit=50] The default maximum number of items to include in the feed.
 * @param {number} [functionDefinedCharLimit=500] The default character limit for item descriptions.
 * @param {boolean} [isPreviewContext=false] If true, applies settings suitable for a preview (e.g., shorter cache).
 * @param {number} [cacheTimeSeconds=300] The public cache time in seconds for the response.
 * @returns {Promise<void>} A promise that resolves when the response has been sent.
 */
async function handleSheetRequest(
  request,
  response,
  outputFormat = 'rss',
  functionDefinedItemLimit = 50,
  functionDefinedCharLimit = 500,
  isPreviewContext = false,
  cacheTimeSeconds = 300
) {

  const pathParts = request.path.split("/");
  const sheetIDfromURL = pathParts.length > 6 ? pathParts[6] : undefined;
  const sheetID = request.query.id || sheetIDfromURL;
  let sheetNames = request.query.name; // Can be string or array if multiple 'name=' are present

  // Determine mode: prefer new param, fallback to old, then default to 'auto'
  let mode = 'auto';
  const useManualModeParam = request.query.use_manual_mode;
  const legacyModeParam = request.query.mode;

  if (useManualModeParam === 'true' || useManualModeParam === '1') {
      mode = 'manual';
  } else if (legacyModeParam === 'manual') {
      mode = 'manual';
  }

  const llmCompactParam = request.query.llm_compact; // New param for compact LLM output
  const isLlmCompact = llmCompactParam === 'true' || llmCompactParam === '1';
  const baseUrl = "https://crssnt.com"

  // New: Parse timestamp parameter
  const sinceTimestampParam = request.query.timestamp;
  let sinceTimestamp = null;
  if (sinceTimestampParam) {
      const parsedDate = feedUtils.parseDateString(String(sinceTimestampParam));
      if (parsedDate) {
          sinceTimestamp = parsedDate;
      }
  }

  // Determine effective itemLimit
  let effectiveItemLimit = functionDefinedItemLimit;
  const queryMaxItems = request.query.max_items;
  if (queryMaxItems) {
      const queryLimit = parseInt(queryMaxItems, 10);
      if (!isNaN(queryLimit) && queryLimit > 0) {
          effectiveItemLimit = Math.min(functionDefinedItemLimit, queryLimit);
      }
  }
  const effectiveCharLimit = feedUtils.resolveCharLimit(request.query.char_limit, functionDefinedCharLimit);

  if (Array.isArray(sheetNames)) {
      sheetNames = sheetNames.filter(name => name && typeof name === 'string' && name.trim() !== '');
      if (sheetNames.length === 0) sheetNames = undefined; 
  } else if (typeof sheetNames === 'string' && sheetNames.trim() === '') {
      sheetNames = undefined;
  }

  if (!sheetID) {
    response.set('Cache-Control', 'public, max-age=3600, s-maxage=3600');
    return sendProblemResponse(response, 400, {
      type: 'missing-parameter',
      title: 'Missing Required Parameter',
      detail: 'Sheet ID not provided in query (?id=) or path.',
      code: 'MISSING_SHEET_ID',
      parameter: 'id',
      remediation: "Provide a Google Sheet ID using '?id=SHEET_ID'.",
      retryable: false
    });
  }

    if (BLOCKED_SHEET_IDS.has(sheetID)) {
      const { feedXml, contentType, statusCode } = feedUtils.generateBlockedFeedPlaceholder(sheetID, outputFormat, baseUrl);
      response.set('Cache-Control', 'public, max-age=3600, s-maxage=3600'); // Cache placeholder longer
      return response.status(statusCode).contentType(contentType).send(feedXml);
  }

  try {

    const { title: sheetTitle, sheetData: sheetData } = await feedUtils.getSheetData(sheetID, sheetNames, api_key_2nd_gen);

    const pathAndQuery = request.originalUrl || request.url;
    const requestUrl = `${baseUrl}${pathAndQuery}`;

    const feedData = feedUtils.buildFeedData(sheetData, mode, sheetTitle, sheetID, requestUrl, effectiveItemLimit, effectiveCharLimit, isPreviewContext, sinceTimestamp);

    let feedOutput = '';
    let contentType = '';

    if (outputFormat === 'atom') {
        feedOutput = feedUtils.generateAtomFeed(feedData);
        contentType = 'application/atom+xml; charset=utf8';
    } else if (outputFormat === 'json') {
        const jsonObject = feedUtils.generateJsonFeedObject(feedData, false, false, isLlmCompact); 
        feedOutput = isLlmCompact ? JSON.stringify(jsonObject) : JSON.stringify(jsonObject, null, 2);
        contentType = 'application/feed+json; charset=utf8';
    } else if (outputFormat === 'markdown') {
        feedOutput = feedUtils.generateMarkdown(feedData, false, false, isLlmCompact); 
        contentType = isLlmCompact ? 'text/plain; charset=utf8' : 'text/markdown; charset=utf8';
    } else { // Default to RSS
        feedOutput = feedUtils.generateRssFeed(feedData);
        contentType = 'application/rss+xml; charset=utf8';
    }

    response.set('Cache-Control', `public, max-age=${cacheTimeSeconds}, s-maxage=${cacheTimeSeconds}, stale-while-revalidate=60, stale-if-error=3600`);
    return response.status(200).contentType(contentType).send(feedOutput);

  } catch (err) {

    console.error(`Error processing sheet ${sheetID} for ${outputFormat}:`, err);
    let statusCode = 500;
    let errorCacheSeconds = 0;
    let problemOptions = {
      type: 'internal-error',
      title: 'Internal Server Error',
      detail: 'Something went wrong processing the spreadsheet.',
      code: 'SHEET_PROCESSING_ERROR',
      remediation: 'Retry the request later.',
      retryable: true
    };

    if (err.code === 404 || (err.message && err.message.includes('Requested entity was not found'))) {
      statusCode = 404;
      errorCacheSeconds = 21600; // 6 hours negative cache for non-existent sheets
      problemOptions = {
        type: 'sheet-not-found',
        title: 'Spreadsheet Not Found',
        detail: 'Spreadsheet not found. Check the Sheet ID.',
        code: 'SHEET_NOT_FOUND',
        remediation: 'Verify the Google Sheet ID exists and has not been deleted.',
        retryable: false
      };
    } else if (err.code === 403) {
      statusCode = 403;
      const isInvalidApiKey = err.message && err.message.includes('API key not valid');
      const detail = isInvalidApiKey
        ? 'Permission denied. The API key is not valid or not authorized for this sheet.'
        : 'Permission denied. Check API key validity or Sheet sharing settings.';
      errorCacheSeconds = 900; // 15 minutes negative cache for permission errors
      problemOptions = {
        type: 'permission-denied',
        title: 'Permission Denied',
        detail,
        code: isInvalidApiKey ? 'INVALID_API_KEY' : 'SHEET_PERMISSION_DENIED',
        remediation: "Ensure the Google Sheet sharing is set to 'Anyone with the link can view'.",
        retryable: false
      };
    } else if (err.message && err.message.includes('Unable to parse range')) {
      statusCode = 400;
      const requestedName = Array.isArray(sheetNames) ? sheetNames.join(', ') : (sheetNames || 'default');
      errorCacheSeconds = 3600; // 1 hour negative cache for invalid sheet names
      problemOptions = {
        type: 'invalid-sheet-name',
        title: 'Invalid Sheet or Range',
        detail: `Sheet named "${requestedName}" not found or invalid range.`,
        code: 'INVALID_SHEET_NAME',
        parameter: 'name',
        remediation: "Check that the tab name passed in '?name=' matches a tab in the spreadsheet.",
        retryable: false
      };
    } else if (err.code === 429 || err.status === 429 || (err.message && err.message.includes('Quota exceeded'))) {
      statusCode = 429;
      errorCacheSeconds = 30;
      response.set('Retry-After', '30');
      problemOptions = {
        type: 'upstream-rate-limit',
        title: 'Upstream Quota Exceeded',
        detail: 'Google Sheets API quota reached. Please back off.',
        code: 'GOOGLE_SHEETS_429',
        retry_after_seconds: 30,
        remediation: 'Wait at least 30 seconds before retrying.',
        retryable: true
      };
    }

    if (errorCacheSeconds > 0) {
      response.set('Cache-Control', `public, max-age=${errorCacheSeconds}, s-maxage=${errorCacheSeconds}`);
    } else {
      response.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    }

    return sendProblemResponse(response, statusCode, problemOptions);
  }
}


/**
 * Handles requests for converting one or more external feed URLs into a single combined feed.
 * It fetches items from the given URLs, merges them, and formats the result into the desired output format.
 *
 * @param {import('firebase-functions/v2/https').Request} request The Firebase Functions request object.
 *   Expects feed URL(s) in the `url` query parameter. Optional query params: `group_by_feed`,
 *   `llm_compact`, `timestamp`, `max_items`.
 * @param {import('firebase-functions/v2/https').Response} response The Firebase Functions response object.
 * @param {string} outputFormat The desired output format ('atom', 'json', 'markdown').
 * @param {number} [functionDefinedItemLimit=10] The default maximum number of items to include per source feed.
 * @param {number} [functionDefinedCharLimit=500] The default character limit for item descriptions.
 * @param {number} [functionDefinedUrlLimit=10] The maximum number of source URLs allowed.
 * @returns {Promise<void>} A promise that resolves when the response has been sent.
 */
async function handleUrlRequest(
  request,
  response,
  outputFormat,
  functionDefinedItemLimit = 10,
  functionDefinedCharLimit = 500,
  functionDefinedUrlLimit = 10
) {
  let sourceUrls = request.query.url;
  const groupByFeedParam = request.query.group_by_feed;
  const groupByFeed = groupByFeedParam === 'true' || groupByFeedParam === '1';
  const llmCompactParam = request.query.llm_compact;
  const isLlmCompact = llmCompactParam === 'true' || llmCompactParam === '1';

  // New: Parse timestamp parameter
  const sinceTimestampParam = request.query.timestamp;
  let sinceTimestamp = null;
  if (sinceTimestampParam) {
      const parsedDate = feedUtils.parseDateString(String(sinceTimestampParam));
      if (parsedDate) {
          sinceTimestamp = parsedDate;
      }
  }

  // Determine effective itemLimit
  let effectiveItemLimit = functionDefinedItemLimit;
  const queryMaxItems = request.query.max_items;
  if (queryMaxItems) {
      const queryLimit = parseInt(queryMaxItems, 10);
      if (!isNaN(queryLimit) && queryLimit > 0) {
          effectiveItemLimit = Math.min(functionDefinedItemLimit, queryLimit);
      }
  }

  const effectiveCharLimit = feedUtils.resolveCharLimit(request.query.char_limit, functionDefinedCharLimit);

  if (!sourceUrls || (Array.isArray(sourceUrls) && sourceUrls.filter(u => String(u || '').trim()).length === 0)) {
      response.set('Cache-Control', 'public, max-age=3600, s-maxage=3600');
      return sendProblemResponse(response, 400, {
        type: 'missing-parameter',
        title: 'Missing Required Parameter',
        detail: 'Source URL(s) not provided. Use query parameter "?url=FEED_URL". You can provide multiple "url" parameters.',
        code: 'MISSING_FEED_URL',
        parameter: 'url',
        remediation: "Provide at least one feed URL using '?url=https://...'.",
        example: 'https://crssnt.com/v1/feed/md/?url=https://news.ycombinator.com/rss',
        retryable: false
      });
  }

  if (!Array.isArray(sourceUrls)) {
      sourceUrls = [sourceUrls];
  }
  sourceUrls = sourceUrls.map(u => String(u || '').trim()).filter(u => u);

  if (sourceUrls.length === 0) {
    response.set('Cache-Control', 'public, max-age=3600, s-maxage=3600');
    return sendProblemResponse(response, 400, {
      type: 'invalid-parameter',
      title: 'Invalid Parameter Value',
      detail: 'No valid source URLs provided after trimming.',
      code: 'EMPTY_FEED_URL',
      parameter: 'url',
      remediation: 'Provide a non-empty http or https feed URL.',
      retryable: false
    });
  }

  if (sourceUrls.length > functionDefinedUrlLimit) {
    response.set('Cache-Control', 'public, max-age=3600, s-maxage=3600');
    return sendProblemResponse(response, 400, {
      type: 'too-many-urls',
      title: 'Too Many Source URLs',
      detail: `Too many source URLs provided. The maximum allowed is ${functionDefinedUrlLimit}. You provided ${sourceUrls.length}.`,
      code: 'TOO_MANY_FEED_URLS',
      parameter: 'url',
      max_urls: functionDefinedUrlLimit,
      remediation: `Reduce the number of 'url' query parameters to ${functionDefinedUrlLimit} or fewer.`,
      retryable: false
    });
  }

  for (const url of sourceUrls) {
      try {
          new URL(url);
      } catch (e) {
          response.set('Cache-Control', 'public, max-age=3600, s-maxage=3600');
          return sendProblemResponse(response, 400, {
            type: 'invalid-url',
            title: 'Invalid Source URL Format',
            detail: `Invalid source URL format: ${url}`,
            code: 'INVALID_FEED_URL',
            parameter: 'url',
            remediation: 'Ensure the URL includes a valid scheme (https:// or http://).',
            retryable: false
          });
      }
  }
  
  const baseUrl = "https://crssnt.com"
  const pathAndQuery = request.originalUrl || request.url;
  const requestUrl = `${baseUrl}${pathAndQuery}`;

  try {
      const feedData = await feedUtils.processMultipleUrls(sourceUrls, requestUrl, effectiveItemLimit, effectiveCharLimit, groupByFeed, sinceTimestamp);

      let feedOutput = '';
      let contentType = '';

      if (outputFormat === 'json') {
        const jsonObject = feedUtils.generateJsonFeedObject(feedData, groupByFeed, sourceUrls.length > 1, isLlmCompact);
        feedOutput = isLlmCompact ? JSON.stringify(jsonObject) : JSON.stringify(jsonObject, null, 2);
        contentType = 'application/feed+json; charset=utf8';
    } else if (outputFormat === 'markdown') {
        feedOutput = feedUtils.generateMarkdown(feedData, groupByFeed, sourceUrls.length > 1, isLlmCompact);
        contentType = isLlmCompact ? 'text/plain; charset=utf8' : 'text/markdown; charset=utf8'; 
    } else if (outputFormat === 'atom') { 
        feedOutput = feedUtils.generateAtomFeed(feedData);
        contentType = 'application/atom+xml; charset=utf8';
    } else { 
        console.warn(`Unsupported or non-standard output format '${outputFormat}' requested for URL feed. Defaulting to JSON.`);
        const jsonObject = feedUtils.generateJsonFeedObject(feedData, false, false, false); 
        feedOutput = JSON.stringify(jsonObject, null, 2);
        contentType = 'application/feed+json; charset=utf8';
    }

      response.set('Cache-Control', 'public, max-age=300, s-maxage=300, stale-while-revalidate=60, stale-if-error=3600');
      return response.status(200).contentType(contentType).send(feedOutput);

  } catch (err) {
      console.error(`Error processing URLs [${sourceUrls.join(', ')}] for ${outputFormat}:`, err);
      let statusCode = 500;
      let errorCacheSeconds = 0;
      let problemOptions = {
        type: 'internal-error',
        title: 'Internal Server Error',
        detail: 'Something went wrong processing the external feed.',
        code: 'FEED_PROCESSING_ERROR',
        remediation: 'Retry the request later.',
        retryable: true
      };

      if (err.message && (err.message.includes('Failed to fetch') || err.message.includes('invalid URL'))) {
          statusCode = 400;
          errorCacheSeconds = 300;
          problemOptions = {
            type: 'upstream-fetch-failed',
            title: 'Failed to Fetch Source Feed',
            detail: `Could not fetch or invalid source URL(s): ${sourceUrls.join(', ')}. Details: ${err.message}`,
            code: 'FEED_FETCH_FAILED',
            remediation: 'Verify the source URLs are publicly reachable and returning HTTP 200.',
            retryable: true
          };
      } else if (err.message && err.message.includes('Unknown feed type')) {
          statusCode = 400;
          errorCacheSeconds = 1800;
          problemOptions = {
            type: 'unknown-feed-type',
            title: 'Unknown Feed Type',
            detail: `Could not determine feed type (RSS or Atom) for URL(s): ${sourceUrls.join(', ')}.`,
            code: 'UNKNOWN_FEED_TYPE',
            remediation: 'Ensure the URL points to a valid RSS 2.0 or Atom XML feed.',
            retryable: false
          };
      } else if (err.message && err.message.includes('No valid feed items could be fetched')) {
          statusCode = 400;
          errorCacheSeconds = 300;
          problemOptions = {
            type: 'no-valid-items',
            title: 'No Valid Feed Items',
            detail: err.message,
            code: 'NO_VALID_FEED_ITEMS',
            remediation: 'Verify the source feed URLs are reachable and contain valid RSS or Atom items.',
            retryable: true
          };
      }

      if (errorCacheSeconds > 0) {
        response.set('Cache-Control', `public, max-age=${errorCacheSeconds}, s-maxage=${errorCacheSeconds}`);
      } else {
        response.set('Cache-Control', 'no-cache, no-store, must-revalidate');
      }

      return sendProblemResponse(response, statusCode, problemOptions);
  }
}


exports.previewFunctionV2 = onRequest(
  { cors: true, secrets: ["SHEETS_API_KEY", "BLOCKED_SHEET_IDS"], cpu: 0.08 },
  (request, response) => handleSheetRequest(request, response, 'rss', 10, 250, true, 43200)
);

exports.sheetToRSS = onRequest(
  { cors: true, secrets: ["SHEETS_API_KEY", "BLOCKED_SHEET_IDS"], cpu: 0.167, concurrency: 1 },
  (request, response) => handleSheetRequest(request, response, 'rss', 50, 500)
);

exports.sheetToAtom = onRequest(
  { cors: true, secrets: ["SHEETS_API_KEY", "BLOCKED_SHEET_IDS"], cpu: 0.08 },
  (request, response) => handleSheetRequest(request, response, 'atom', 50, 500)
);

exports.sheetToJson = onRequest(
  { cors: true, secrets: ["SHEETS_API_KEY", "BLOCKED_SHEET_IDS"], cpu: 0.08 },
  (request, response) => handleSheetRequest(request, response, 'json', 50, 500)
);

exports.sheetToMarkdown = onRequest(
  { cors: true, secrets: ["SHEETS_API_KEY", "BLOCKED_SHEET_IDS"], cpu: 0.08 },
  (request, response) => handleSheetRequest(request, response, 'markdown', 50, 500)
);

exports.feedToAtom = onRequest(
  { cors: true, cpu: 1, concurrency: 15 },
  (request, response) => handleUrlRequest(request, response, 'atom', 25, 500, 10)
);

exports.feedToJson = onRequest(
  { cors: true, cpu: 1, concurrency: 15 },
  (request, response) => handleUrlRequest(request, response, 'json', 25, 500, 10)
);

exports.feedToMarkdown = onRequest(
  { cors: true, cpu: 1, concurrency: 15 },
  (request, response) => handleUrlRequest(request, response, 'markdown', 25, 500, 10)
);
