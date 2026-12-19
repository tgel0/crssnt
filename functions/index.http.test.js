const { EventEmitter } = require('node:events');

function createMockRequest({ path = '/', url = '/', originalUrl, query = {}, headers = {}, method = 'GET' } = {}) {
    return {
        method,
        path,
        url,
        originalUrl: originalUrl || url,
        query,
        headers,
        get(name) {
            return headers[String(name).toLowerCase()];
        }
    };
}

function createMockResponse() {
    const res = new EventEmitter();
    res.statusCode = 200;
    res.headers = {};
    res.body = undefined;
    res.status = function (code) {
        this.statusCode = code;
        return this;
    };
    res.set = function (name, value) {
        this.headers[String(name).toLowerCase()] = value;
        return this;
    };
    res.setHeader = function (name, value) {
        this.headers[String(name).toLowerCase()] = value;
        return this;
    };
    res.getHeader = function (name) {
        return this.headers[String(name).toLowerCase()];
    };
    res.contentType = function (value) {
        this.headers['content-type'] = value;
        return this;
    };
    res.send = function (payload) {
        this.body = payload;
        this.emit('finish');
        return this;
    };
    res.end = function (payload) {
        if (payload !== undefined) this.body = payload;
        this.emit('finish');
        return this;
    };
    res.json = function (payload) {
        this.headers['content-type'] = this.headers['content-type'] || 'application/json';
        this.body = JSON.stringify(payload);
        this.emit('finish');
        return this;
    };
    return res;
}

describe('HTTP Function Handlers (functions/index.js)', () => {
    let handlers;
    let feedUtils;

    beforeAll(() => {
        process.env.SHEETS_API_KEY = 'test-sheets-key';
        process.env.BLOCKED_SHEET_IDS = 'BLOCKED_SHEET_1, BLOCKED_SHEET_2';
        jest.isolateModules(() => {
            feedUtils = require('./helper');
            handlers = require('./index');
        });
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('Sheet Handlers (sheetToRSS, sheetToAtom, sheetToJson, sheetToMarkdown, previewFunctionV2)', () => {
        it('returns 400 RFC 9457 MISSING_SHEET_ID when id is missing', async () => {
            const req = createMockRequest({ path: '/v1/sheet/rss/', url: '/v1/sheet/rss/' });
            const res = createMockResponse();

            await handlers.sheetToRSS(req, res);

            expect(res.statusCode).toBe(400);
            expect(res.headers['content-type']).toBe('application/problem+json; charset=utf-8');
            expect(res.headers['cache-control']).toBe('public, max-age=3600, s-maxage=3600');
            const parsed = JSON.parse(res.body);
            expect(parsed.code).toBe('MISSING_SHEET_ID');
            expect(parsed.parameter).toBe('id');
        });

        it('returns 410 blocked placeholder for BLOCKED_SHEET_IDS', async () => {
            const req = createMockRequest({
                path: '/v1/sheet/rss/',
                url: '/v1/sheet/rss/?id=BLOCKED_SHEET_1',
                query: { id: 'BLOCKED_SHEET_1' }
            });
            const res = createMockResponse();

            await handlers.sheetToRSS(req, res);

            expect(res.statusCode).toBe(410);
            expect(res.headers['cache-control']).toBe('public, max-age=3600, s-maxage=3600');
            expect(res.body).toContain('Feed Unavailable');
        });

        it('returns 200 RSS XML with s-maxage=900 Cache-Control for valid sheets', async () => {
            jest.spyOn(feedUtils, 'getSheetData').mockResolvedValue({
                title: 'Demo Sheet',
                sheetData: {
                    Sheet1: [['Item One', 'https://example.com/one', '2025-04-02T09:00:00Z', 'Hello']]
                }
            });

            const req = createMockRequest({
                path: '/v1/sheet/rss/',
                url: '/v1/sheet/rss/?id=SHEET_OK_1',
                query: { id: 'SHEET_OK_1' }
            });
            const res = createMockResponse();

            await handlers.sheetToRSS(req, res);

            expect(res.statusCode).toBe(200);
            expect(res.headers['content-type']).toBe('application/rss+xml; charset=utf8');
            expect(res.headers['cache-control']).toBe(
                'public, max-age=120, s-maxage=900, stale-while-revalidate=300, stale-if-error=3600'
            );
            expect(res.body).toContain('<title>Demo Sheet</title>');
            expect(res.body).toContain('<title><![CDATA[Item One]]></title>');
        });

        it('supports previewFunctionV2 with 12h Cache-Control and deprecation notice', async () => {
            jest.spyOn(feedUtils, 'getSheetData').mockResolvedValue({
                title: 'Preview Sheet',
                sheetData: { Sheet1: [['Preview Item', 'https://example.com/p', '2025-04-02T09:00:00Z']] }
            });

            const req = createMockRequest({
                path: '/preview/',
                url: '/preview/?id=SHEET_PREV_1',
                query: { id: 'SHEET_PREV_1' }
            });
            const res = createMockResponse();

            await handlers.previewFunctionV2(req, res);

            expect(res.statusCode).toBe(200);
            expect(res.headers['cache-control']).toBe(
                'public, max-age=43200, s-maxage=43200, stale-while-revalidate=300, stale-if-error=3600'
            );
            expect(res.body).toContain('DEPRECATION NOTICE');
        });

        it('maps Google Sheets 404, 403, 400 range, 429 quota, and 500 errors to RFC 9457 with proper Cache-Control', async () => {
            const cases = [
                {
                    err: Object.assign(new Error('Requested entity was not found'), { code: 404 }),
                    status: 404,
                    code: 'SHEET_NOT_FOUND',
                    cache: 'public, max-age=21600, s-maxage=21600'
                },
                {
                    err: Object.assign(new Error('The caller does not have permission'), { code: 403 }),
                    status: 403,
                    code: 'SHEET_PERMISSION_DENIED',
                    cache: 'public, max-age=900, s-maxage=900'
                },
                {
                    err: new Error('Unable to parse range: MissingTab'),
                    status: 400,
                    code: 'INVALID_SHEET_NAME',
                    cache: 'public, max-age=3600, s-maxage=3600'
                },
                {
                    err: Object.assign(new Error('Quota exceeded'), { code: 429 }),
                    status: 429,
                    code: 'GOOGLE_SHEETS_429',
                    cache: 'public, max-age=30, s-maxage=30',
                    retryAfter: '30'
                },
                {
                    err: new Error('Unexpected upstream error'),
                    status: 500,
                    code: 'SHEET_PROCESSING_ERROR',
                    cache: 'no-cache, no-store, must-revalidate'
                }
            ];

            jest.spyOn(console, 'error').mockImplementation(() => {});
            for (const c of cases) {
                jest.spyOn(feedUtils, 'getSheetData').mockRejectedValueOnce(c.err);
                const req = createMockRequest({
                    path: '/v1/sheet/rss/',
                    url: '/v1/sheet/rss/?id=SHEET_ERR&name=MissingTab',
                    query: { id: 'SHEET_ERR', name: 'MissingTab' }
                });
                const res = createMockResponse();

                await handlers.sheetToRSS(req, res);

                expect(res.statusCode).toBe(c.status);
                expect(res.headers['content-type']).toBe('application/problem+json; charset=utf-8');
                expect(res.headers['cache-control']).toBe(c.cache);
                if (c.retryAfter) {
                    expect(res.headers['retry-after']).toBe(c.retryAfter);
                }
                expect(JSON.parse(res.body).code).toBe(c.code);
            }
        });
    });

    describe('Feed URL Handlers (feedToAtom, feedToJson, feedToMarkdown)', () => {
        it('returns 400 MISSING_FEED_URL when url query is omitted', async () => {
            const req = createMockRequest({ path: '/v1/feed/json/', url: '/v1/feed/json/' });
            const res = createMockResponse();

            await handlers.feedToJson(req, res);

            expect(res.statusCode).toBe(400);
            expect(JSON.parse(res.body).code).toBe('MISSING_FEED_URL');
        });

        it('blocks SSRF metadata and private URLs with 400 INVALID_FEED_URL', async () => {
            const req = createMockRequest({
                path: '/v1/feed/json/',
                url: '/v1/feed/json/?url=http://169.254.169.254/latest/meta-data/',
                query: { url: 'http://169.254.169.254/latest/meta-data/' }
            });
            const res = createMockResponse();

            await handlers.feedToJson(req, res);

            expect(res.statusCode).toBe(400);
            expect(res.headers['content-type']).toBe('application/problem+json; charset=utf-8');
            expect(JSON.parse(res.body).code).toBe('INVALID_FEED_URL');
        });

        it('enforces max 10 source URLs with 400 TOO_MANY_FEED_URLS', async () => {
            const urls = Array.from({ length: 11 }, (_, i) => `https://example.com/feed-${i}.xml`);
            const req = createMockRequest({
                path: '/v1/feed/atom/',
                url: '/v1/feed/atom/',
                query: { url: urls }
            });
            const res = createMockResponse();

            await handlers.feedToAtom(req, res);

            expect(res.statusCode).toBe(400);
            const body = JSON.parse(res.body);
            expect(body.code).toBe('TOO_MANY_FEED_URLS');
            expect(body.max_urls).toBe(10);
        });

        it('surfaces failed_sources in 400 NO_VALID_FEED_ITEMS when all URLs fail', async () => {
            const err = new Error('No valid feed items could be fetched or processed from the provided URLs.');
            err.failedSources = [{ url: 'https://bad.example.com/rss.xml', error: '503 Service Unavailable' }];
            jest.spyOn(console, 'error').mockImplementation(() => {});
            jest.spyOn(feedUtils, 'processMultipleUrls').mockRejectedValueOnce(err);

            const req = createMockRequest({
                path: '/v1/feed/atom/',
                url: '/v1/feed/atom/?url=https://bad.example.com/rss.xml',
                query: { url: 'https://bad.example.com/rss.xml' }
            });
            const res = createMockResponse();

            await handlers.feedToAtom(req, res);

            expect(res.statusCode).toBe(400);
            const body = JSON.parse(res.body);
            expect(body.code).toBe('NO_VALID_FEED_ITEMS');
            expect(body.failed_sources).toEqual(err.failedSources);
        });

        it('serves 200 compact Markdown and JSON Feed with s-maxage=300 Cache-Control', async () => {
            const mockFeedData = {
                metadata: {
                    title: 'Combined Feed',
                    description: 'Merged',
                    link: 'https://crssnt.com/v1/feed/md/',
                    id: 'https://crssnt.com/v1/feed/md/',
                    lastBuildDate: new Date('2025-04-02T09:00:00Z'),
                    language: 'en',
                    generator: 'crssnt',
                    itemsWereLimited: false,
                    itemCountLimited: false,
                    itemCharLimited: false
                },
                items: [
                    {
                        title: 'Breaking News',
                        link: 'https://example.com/news',
                        descriptionContent: 'Clean summary',
                        isHtmlStripped: true,
                        dateObject: new Date('2025-04-02T09:00:00Z'),
                        sourceFeedTitle: 'Source A',
                        sourceFeedUrl: 'https://a.example.com/rss.xml'
                    }
                ]
            };
            jest.spyOn(feedUtils, 'processMultipleUrls').mockResolvedValue(mockFeedData);

            const mdReq = createMockRequest({
                path: '/v1/feed/md/',
                url: '/v1/feed/md/?url=https://a.example.com/rss.xml&llm_compact=true',
                query: { url: 'https://a.example.com/rss.xml', llm_compact: 'true' }
            });
            const mdRes = createMockResponse();
            await handlers.feedToMarkdown(mdReq, mdRes);

            expect(mdRes.statusCode).toBe(200);
            expect(mdRes.headers['content-type']).toBe('text/plain; charset=utf8');
            expect(mdRes.headers['cache-control']).toBe(
                'public, max-age=120, s-maxage=300, stale-while-revalidate=300, stale-if-error=3600'
            );
            expect(mdRes.body).toContain('Breaking News');

            const jsonReq = createMockRequest({
                path: '/v1/feed/json/',
                url: '/v1/feed/json/?url=https://a.example.com/rss.xml&llm_compact=true',
                query: { url: 'https://a.example.com/rss.xml', llm_compact: 'true' }
            });
            const jsonRes = createMockResponse();
            await handlers.feedToJson(jsonReq, jsonRes);

            expect(jsonRes.statusCode).toBe(200);
            expect(jsonRes.headers['content-type']).toBe('application/feed+json; charset=utf8');
            const parsed = JSON.parse(jsonRes.body);
            expect(parsed.items[0].title).toBe('Breaking News');
        });

        it('ingests a JSON Feed 1.1 source end-to-end via feedToAtom', async () => {
            const originalFetch = global.fetch;
            feedUtils.setDnsLookup(async () => [{ address: '93.184.216.34', family: 4 }]);
            global.fetch = jest.fn().mockResolvedValueOnce({
                ok: true,
                status: 200,
                headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/feed+json' : null) },
                text: async () => JSON.stringify({
                    version: 'https://jsonfeed.org/version/1.1',
                    title: 'Live JSON Source',
                    home_page_url: 'https://example.com',
                    items: [
                        {
                            id: 'jf-1',
                            url: 'https://example.com/post-1',
                            title: 'JSON Feed Item',
                            content_html: '<p>Hello Atom</p>',
                            date_published: '2025-04-02T12:00:00Z'
                        }
                    ]
                })
            });

            try {
                const req = createMockRequest({
                    path: '/v1/feed/atom/',
                    url: '/v1/feed/atom/?url=https://example.com/feed.json',
                    query: { url: 'https://example.com/feed.json' }
                });
                const res = createMockResponse();

                await handlers.feedToAtom(req, res);

                expect(res.statusCode).toBe(200);
                expect(res.headers['content-type']).toBe('application/atom+xml; charset=utf8');
                expect(res.body).toContain('<title>Live JSON Source</title>');
                expect(res.body).toContain('<title type="html"><![CDATA[JSON Feed Item]]></title>');
            } finally {
                global.fetch = originalFetch;
                feedUtils.setDnsLookup(null);
            }
        });
    });
});
