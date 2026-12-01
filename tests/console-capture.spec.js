// @ts-check
import { test, expect } from '@playwright/test';

// The console snippet on /capture: pasted into the devtools console of some other
// site, it carries the capture code itself, opens linkify.ink in a pop-up, and
// sends the page's HTML there to be packed into a link. The design exists to get
// past a strict Content-Security-Policy, which blocks import()ing a script from
// linkify.ink, inline scripts and eval, so most of these run against a page that
// sets one.
//
// The snippet is run with CDP's Runtime.evaluate, which is what the devtools
// console itself uses, and `userGesture` stands in for the keypress that lets a
// console open a pop-up. Runtime.evaluate turned out to be laxer than the real
// console about CSP (it let an eval called from the snippet through, which real
// consoles block), so the tests don't rely on it to enforce the policy: they
// record every CSP violation the page reports and require there be none.

const TARGET = 'https://news.example/story';

const STRICT_CSP =
	"default-src 'self'; script-src 'self'; connect-src 'self'; frame-src 'self'";

const ARTICLE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>A story worth sharing</title></head>
<body>
<header><nav><a href="/">Home</a> <a href="/world">World</a></nav></header>
<main>
<article>
<h1>A story worth sharing</h1>
${Array.from(
	{ length: 12 },
	(_, i) =>
		`<p>Paragraph ${i + 1} of the story. It goes on at some length, because Readability ` +
		'only treats a page as an article when there is enough prose in it to be one, and ' +
		'a couple of short lines would be dismissed as boilerplate.</p>',
).join('\n')}
</article>
</main>
<footer>Copyright footer text</footer>
</body>
</html>`;

/**
 * Serve the target page, optionally with a CSP.
 * @param {import('@playwright/test').Page} page
 * @param {string | null} csp
 */
async function openTarget(page, csp) {
	await page.route(TARGET, (route) =>
		route.fulfill({
			contentType: 'text/html',
			headers: csp ? { 'Content-Security-Policy': csp } : {},
			body: ARTICLE,
		}),
	);
	await page.goto(TARGET);
	await page.evaluate(() => {
		/** @type {any} */ (window).__cspViolations = [];
		document.addEventListener('securitypolicyviolation', (e) =>
			/** @type {any} */ (window).__cspViolations.push(
				`${e.violatedDirective} ${e.blockedURI}`,
			),
		);
	});
}

/** @param {import('@playwright/test').Page} page */
async function expectNoCspViolations(page) {
	expect(
		await page.evaluate(() => /** @type {any} */ (window).__cspViolations),
	).toEqual([]);
}

/**
 * Evaluate code the way the devtools console does.
 * @param {import('@playwright/test').Page} page
 * @param {string} expression
 */
async function runInConsole(page, expression) {
	const cdp = await page.context().newCDPSession(page);
	const { exceptionDetails } = await cdp.send('Runtime.evaluate', {
		expression,
		userGesture: true,
		replMode: true,
	});
	await cdp.detach();
	expect(exceptionDetails?.exception?.description).toBeUndefined();
}

/**
 * The snippet as /capture shows it, for this server's origin.
 * @param {import('@playwright/test').Page} page
 * @param {string | undefined} baseURL
 */
async function getSnippet(page, baseURL) {
	await page.goto('/capture');
	await expect(
		page.getByRole('button', { name: 'Copy snippet' }),
	).toBeEnabled();
	const snippet = await page.evaluate(async (origin) => {
		const { buildSnippet } = await import('/components/CapturePage.js');
		return buildSnippet(origin);
	}, /** @type {string} */ (baseURL));
	expect(snippet).toContain(JSON.stringify(baseURL));
	expect(snippet).not.toMatch(
		/\beval\(|new Function|createElement\(['"]script/,
	);
	return snippet;
}

/**
 * Wait for the pop-up's link and decode it.
 * @param {import('@playwright/test').Page} popup
 * @param {string | undefined} baseURL
 */
async function readResult(popup, baseURL) {
	await expect(popup.locator('.capture-source')).toHaveText(
		'A story worth sharing',
	);
	const urlBox = popup.locator('.modal-url');
	await expect(urlBox).toHaveText(/#/, { timeout: 15000 });
	const link = /** @type {string} */ (await urlBox.textContent());
	expect(link.startsWith(`${baseURL}/#`)).toBe(true);
	return popup.evaluate(async (url) => {
		const { linkify } = await import('/lib/linkify.js');
		const { files, metadata } = await linkify.readLink(url);
		return {
			metadata,
			files: files.map((f) => [f.name, new TextDecoder().decode(f.data)]),
		};
	}, link);
}

/** @param {{ metadata: unknown, files: string[][] }} read */
function expectArticle(read) {
	expect(read.metadata).toEqual({ preview: 'article.html' });
	expect(read.files).toHaveLength(1);
	const [name, articleHtml] = read.files[0];
	expect(name).toBe('article.html');
	expect(articleHtml).toContain('Paragraph 12 of the story');
	expect(articleHtml).not.toContain('Copyright footer text');
}

test('one run of the snippet captures a page without a CSP', async ({
	page,
	baseURL,
}) => {
	const snippet = await getSnippet(page, baseURL);
	await openTarget(page, null);

	const popupPromise = page.context().waitForEvent('page');
	await runInConsole(page, snippet);
	const popup = await popupPromise;

	expectArticle(await readResult(popup, baseURL));
	await expectNoCspViolations(page);
});

test('a CSP-locked page is captured in one run', async ({ page, baseURL }) => {
	const snippet = await getSnippet(page, baseURL);
	await openTarget(page, STRICT_CSP);

	// Sanity check that the CSP is in force: the import() route is shut.
	const imported = await page.evaluate(
		(url) =>
			import(url).then(
				() => 'loaded',
				() => 'blocked',
			),
		`${baseURL}/linkify.ink.js`,
	);
	expect(imported).toBe('blocked');
	await page.evaluate(() => {
		/** @type {any} */ (window).__cspViolations = [];
	});

	const popupPromise = page.context().waitForEvent('page');
	await runInConsole(page, snippet);
	const popup = await popupPromise;

	expectArticle(await readResult(popup, baseURL));

	// Switching mode recaptures from the same page.
	await popup.locator('#capture-mode').selectOption('full');
	await expect(
		popup.locator('.receive-hint', { hasText: 'Static snapshot' }),
	).toBeVisible({
		timeout: 15000,
	});

	await expectNoCspViolations(page);
});

test('the pop-up explains itself when a COOP page cuts it off', async ({
	page,
	baseURL,
}) => {
	const snippet = await getSnippet(page, baseURL);
	// Cross-Origin-Opener-Policy: same-origin severs a cross-origin pop-up from the
	// page that opened it, so the pop-up has no opener to send the code to.
	await page.route(TARGET, (route) =>
		route.fulfill({
			contentType: 'text/html',
			headers: { 'Cross-Origin-Opener-Policy': 'same-origin' },
			body: ARTICLE,
		}),
	);
	await page.goto(TARGET);

	const popupPromise = page.context().waitForEvent('page');
	await runInConsole(page, snippet);
	const popup = await popupPromise;

	await expect(popup.getByText("Couldn't reach the page")).toBeVisible();
	await expect(popup.getByText(/Cross-Origin-Opener-Policy/)).toBeVisible();
});
