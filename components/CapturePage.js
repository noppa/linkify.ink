// /capture — the browser extension's page capture, without the extension.
//
// The user pastes a snippet into the devtools console of the page they want to
// share. The snippet carries the capture code itself (the extension's content
// script plus Readability), so it runs as part of the console command. It opens
// this page in a popup; the page does what only it can do — read its own DOM —
// and posts the finished HTML here, where it is packed into a link.
//
// Why the code is in the snippet instead of loaded by it: a page's
// Content-Security-Policy governs scripts it loads (`import()`, <script src>),
// inline scripts it's handed, `fetch`es, `eval` and WebAssembly, and most big
// sites set one that blocks all of these. What the console runs directly is
// exempt — but only that: an `eval` or injected script started from console
// code is checked like any other. So the snippet is big (it is the capture
// code) and calls nothing CSP governs. `window.open` and `postMessage` aren't
// governed either, and the codec (zstd is WebAssembly) never runs in the page:
// this page compresses, on linkify.ink's own origin.
//
// What can't be worked around is a page sending `Cross-Origin-Opener-Policy:
// same-origin`, which severs the popup from its opener; this page explains that
// when it happens.
//
// The code that runs in the page is the extension's own content script plus the
// same Readability bundle, so the two produce identical captures.
//
// Message protocol (all objects carry a `type`):
//
//   popup → page   { type: 'linkify:hello' } once loaded (to '*': the page's
//                  origin isn't known yet, and the message carries nothing)
//   page  → popup  { type: 'linkify:ready', url, title }
//   popup → page   { type: 'linkify:capture', id, mode }
//   page  → popup  { type: 'linkify:capture-result', id, ok, capture | error }

import { h } from '../vendor/vendor.ui.bundle.js';
import { useState, useEffect, useRef } from '../vendor/vendor.ui.bundle.js';
import { htm } from '../vendor/vendor.ui.bundle.js';
import Icon from '../lib/icons.js';
import { linkify } from '../lib/linkify.js';

const html = htm.bind(h);

/** @typedef {import('../extension/types.js').Capture} Capture */
/** @typedef {'article' | 'full'} Mode */

/** Files concatenated into the snippet, in order. */
const CAPTURE_SOURCES = [
	'/vendor/vendor.readability.bundle.js',
	'/extension/content/capture.js',
];

/** The snippet opens this page with this hash, so we know a page was meant to be on the other end. */
const CONSOLE_HASH = '#console';

/** Same bands as the extension popup and the share dialog. */
const SIZE_WARN = 24000;
const SIZE_LIMIT = 32000;

/** How long to wait for the page to answer before saying something's wrong. */
const CONNECT_TIMEOUT_MS = 8000;

const MODE_KEY = 'linkify-capture-mode';

/**
 * Runs in the captured page, not here: it's serialized with toString() into the
 * snippet, so it must not close over anything in this module. Readability and
 * the content script run just before it, so `__linkifyInkCapture` is defined.
 *
 * Opens the popup and answers it — only it, checking both the source window
 * and its origin, so nothing else on the page can drive a capture.
 * @param {string} origin linkify.ink's origin
 * @param {string} path the popup's path
 */
function pageBridge(origin, path) {
	const capture = globalThis.__linkifyInkCapture;
	const popup = open(origin + path, '', 'popup,width=540,height=680');
	if (!popup) {
		console.error(
			'linkify.ink: allow pop-ups for this site, then run the snippet again.',
		);
		return;
	}

	/** @param {MessageEvent} event */
	const onMessage = async (event) => {
		if (event.source !== popup || event.origin !== origin) return;
		const message = event.data;
		if (message?.type === 'linkify:hello') {
			popup.postMessage(
				{ type: 'linkify:ready', url: location.href, title: document.title },
				origin,
			);
			return;
		}
		if (message?.type !== 'linkify:capture') return;
		/** @type {Record<string, unknown>} */
		let reply;
		try {
			reply = { ok: true, capture: await capture({ mode: message.mode }) };
		} catch (e) {
			reply = { ok: false, error: e instanceof Error ? e.message : String(e) };
		}
		popup.postMessage(
			{ type: 'linkify:capture-result', id: message.id, ...reply },
			origin,
		);
	};

	addEventListener('message', onMessage);
	// Stop listening once the popup is gone; a page outlives many captures.
	const timer = setInterval(() => {
		if (popup.closed) {
			removeEventListener('message', onMessage);
			clearInterval(timer);
		}
	}, 2000);

	console.info(
		'linkify.ink: capture code loaded. It continues in the pop-up window.',
	);
}

/**
 * The console snippet, for the given linkify.ink origin: Readability, the
 * content script and the bridge, wrapped in one function. Readability's IIFE
 * bundle declares `var LinkifyReadability`; inside the wrapper it's a local,
 * which the content script reads as a free variable. Nothing leaks onto the
 * page's globals except the `__linkifyInkCapture` entry point the content
 * script always defines.
 * @param {string} origin
 * @returns {Promise<string>}
 */
export async function buildSnippet(origin) {
	const sources = await Promise.all(
		CAPTURE_SOURCES.map(async (src) => {
			const response = await fetch(src);
			if (!response.ok)
				throw new Error(`Couldn't load ${src} (${response.status})`);
			return response.text();
		}),
	);
	return (
		`// linkify.ink page capture (${origin}/capture)\n` +
		'(() => {\n' +
		sources.join('\n;\n') +
		`\n;\n(${pageBridge.toString()})(${JSON.stringify(origin)}, ${JSON.stringify('/capture' + CONSOLE_HASH)});\n})();\n`
	);
}

/** @returns {Mode} */
function loadMode() {
	try {
		return localStorage.getItem(MODE_KEY) === 'full' ? 'full' : 'article';
	} catch {
		return 'article';
	}
}

/** @param {Mode} mode */
function saveMode(mode) {
	try {
		localStorage.setItem(MODE_KEY, mode);
	} catch {
		/* private mode */
	}
}

/** @param {number} chars @returns {'ok' | 'warn' | 'bad'} */
function sizeBand(chars) {
	if (chars >= SIZE_LIMIT) return 'bad';
	if (chars >= SIZE_WARN) return 'warn';
	return 'ok';
}

/**
 * @typedef {{
 *   url: string,
 *   chars: number,
 *   title: string,
 *   mode: Mode,
 *   width: number,
 * }} Result
 */

export default function CapturePage() {
	const opener = window.opener;
	const fromConsole = window.location.hash === CONSOLE_HASH;

	/**
	 * idle: opened directly, show how to use it · connecting: said hello, waiting
	 * for the page · ready: connected · lost: opened by the snippet but there is
	 * no page on the other end, or it never answered.
	 */
	const [state, setState] = useState(
		/** @type {'idle' | 'connecting' | 'ready' | 'lost'} */ (
			opener ? 'connecting' : fromConsole ? 'lost' : 'idle'
		),
	);
	const [source, setSource] = useState(
		/** @type {{ url: string, title: string } | null} */ (null),
	);
	const [mode, setMode] = useState(loadMode);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	const [result, setResult] = useState(/** @type {Result | null} */ (null));
	const [copied, setCopied] = useState('');
	const [snippet, setSnippet] = useState('');
	const [snippetError, setSnippetError] = useState('');

	/** The page's origin, learned from its first message; replies go only there. */
	const pageOrigin = useRef('');
	/** Pending capture requests by id. */
	const pending = useRef(
		/** @type {Map<string, (reply: { ok: boolean, capture?: Capture, error?: string }) => void>} */ (
			new Map()
		),
	);
	const autoCaptured = useRef(false);

	useEffect(() => {
		if (!opener) return;

		/** @param {MessageEvent} event */
		function onMessage(event) {
			if (event.source !== opener) return;
			const message = event.data;
			if (message?.type === 'linkify:ready') {
				pageOrigin.current = event.origin;
				setSource({
					url: String(message.url ?? ''),
					title: String(message.title ?? ''),
				});
				setState('ready');
			} else if (message?.type === 'linkify:capture-result') {
				const resolve = pending.current.get(message.id);
				if (resolve) {
					pending.current.delete(message.id);
					resolve(message);
				}
			}
		}
		window.addEventListener('message', onMessage);

		// '*' because the page's origin isn't known yet; the hello carries nothing.
		opener.postMessage({ type: 'linkify:hello' }, '*');

		const timeout = setTimeout(() => {
			setState((current) => (current === 'connecting' ? 'lost' : current));
		}, CONNECT_TIMEOUT_MS);

		return () => {
			clearTimeout(timeout);
			window.removeEventListener('message', onMessage);
		};
	}, []);

	/** @param {Mode} captureMode */
	async function capture(captureMode) {
		if (!opener || opener.closed) {
			setError('The page you captured from has been closed or navigated away.');
			return;
		}
		setBusy(true);
		setError('');
		setResult(null);
		saveMode(captureMode);
		try {
			const id = crypto.randomUUID();
			/** @type {{ ok: boolean, capture?: Capture, error?: string }} */
			const reply = await new Promise((resolve) => {
				pending.current.set(id, resolve);
				opener.postMessage(
					{ type: 'linkify:capture', id, mode: captureMode },
					pageOrigin.current,
				);
			});
			if (!reply.ok || !reply.capture)
				throw new Error(reply.error || 'Capture failed.');
			const { capture: page } = reply;

			// The same file and metadata the extension produces.
			const data = new TextEncoder().encode(page.html);
			const url = await linkify.createLink([{ name: 'article.html', data }], {
				encryption: 'none',
				metadata: { preview: 'article.html' },
			});
			setResult({
				url,
				chars: url.length,
				title: page.title,
				mode: page.mode,
				width: page.width,
			});
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	}

	// Capture straight away once connected; the user ran the snippet to get a link.
	useEffect(() => {
		if (state === 'ready' && !autoCaptured.current) {
			autoCaptured.current = true;
			capture(mode);
		}
	}, [state]);

	/** @param {string} text @param {string} what */
	async function copy(text, what) {
		await navigator.clipboard.writeText(text);
		setCopied(what);
		setTimeout(() => setCopied(''), 1500);
	}

	// The snippet is the capture code itself, ~150 KB: only fetched when shown.
	const showsInstructions = state === 'idle' || state === 'lost';
	useEffect(() => {
		if (!showsInstructions || snippet) return;
		buildSnippet(location.origin).then(setSnippet, (e) =>
			setSnippetError(e instanceof Error ? e.message : String(e)),
		);
	}, [showsInstructions]);

	const instructions = html`
		<div class="receive-section-title">
			<${Icon} name="code" /> Capture any page from the console
		</div>
		<p class="receive-hint">
			Turns the page you're reading into a linkify.ink link, the same way the
			browser extension does, with nothing to install. On the page you want to
			share, open the developer tools console (<kbd>F12</kbd>, or
			<kbd>Ctrl</kbd>/<kbd>⌘</kbd>+<kbd>Shift</kbd>+<kbd>J</kbd>), paste the
			snippet, and press Enter.
		</p>
		<div class="modal-actions" style="justify-content:flex-start">
			<button
				class="btn"
				disabled=${!snippet}
				onClick=${() => copy(snippet, 'snippet')}
			>
				<${Icon} name=${copied === 'snippet' ? 'check' : 'copy'} />
				${copied === 'snippet'
					? 'Copied!'
					: snippet
						? 'Copy snippet'
						: 'Loading snippet…'}
			</button>
			${snippet &&
			html`<span class="receive-hint"
				>${Math.round(snippet.length / 1024)} KB</span
			>`}
		</div>
		${snippetError && html`<div class="modal-error">${snippetError}</div>`}
		<p class="receive-hint">
			The snippet is the capture code itself, which is why it's long: that way
			it works even on sites whose security policy stops pages from loading
			outside scripts. It opens a small linkify.ink window that turns what the
			page sends back into a link. Nothing is uploaded: the page is read in your
			browser and packed into the link itself. Browsers may ask you to type${' '}
			<em>allow pasting</em> before they accept a pasted snippet.
		</p>
		<p class="receive-hint">
			<strong>Only paste code you trust into a console.</strong> This snippet
			runs code from ${location.host} in the page you're on, with the same
			access to it as the page's own scripts.
		</p>
	`;

	return html`
		<div class="receive-page capture-page">
			<a
				class="logo receive-logo"
				href="/"
				target=${opener ? '_blank' : undefined}
			>
				<div class="logo-dot"></div>
				linkify.ink
			</a>

			<div class="receive-card">
				${state === 'idle' && instructions}
				${state === 'lost' &&
				html`
					<div class="receive-section-title">Couldn't reach the page</div>
					<p class="receive-hint">
						${error ||
						(opener
							? "The page didn't answer. Its security settings may stop console code from running, or the snippet was changed."
							: 'This window has no connection to the page that opened it. Some sites (those sending a Cross-Origin-Opener-Policy) cut pop-ups off from the page, and the console capture can’t work there. The browser extension can.')}
					</p>
					<div class="receive-divider"></div>
					${instructions}
				`}
				${state === 'connecting' &&
				html`<p class="receive-hint">Connecting to the page…</p>`}
				${state === 'ready' &&
				html`
					<div
						class="receive-section-title capture-source"
						title=${source?.url}
					>
						${source?.title || source?.url || 'Untitled page'}
					</div>
					<div class="modal-row">
						<label for="capture-mode">Capture</label>
						<select
							id="capture-mode"
							value=${mode}
							disabled=${busy}
							onChange=${(e) => {
								const value =
									/** @type {HTMLSelectElement} */ (e.target).value === 'full'
										? 'full'
										: 'article';
								setMode(value);
								capture(value);
							}}
						>
							<option value="article">Article only (Readability)</option>
							<option value="full">Full page (snapshot as rendered)</option>
						</select>
					</div>
					${busy && html`<p class="receive-hint">Capturing…</p>`}
					${error && html`<div class="modal-error">${error}</div>`}
					${result &&
					html`
						<div class="capture-result-head">
							<span class="receive-hint">${result.title || 'Untitled'}</span>
							<span class="capture-size ${sizeBand(result.chars)}"
								>${result.chars.toLocaleString()} chars</span
							>
						</div>
						<div class="modal-url">${result.url}</div>
						${result.mode === 'full' &&
						html`<p class="receive-hint">
							Static snapshot of the page as rendered at ${result.width}px wide:
							no scripts, and nothing that was hidden, hovered or behind a
							breakpoint.
						</p>`}
						${result.chars >= SIZE_LIMIT
							? html`<p class="receive-hint capture-warn">
									Over 32,000 characters. Some browsers and chat apps may
									truncate this link.
								</p>`
							: result.chars >= SIZE_WARN &&
								html`<p class="receive-hint capture-warn">
									Getting long. Article-only mode makes smaller links than full
									page.
								</p>`}
						<div class="modal-actions" style="justify-content:flex-start">
							<button
								class="btn btn-primary"
								onClick=${() => copy(result.url, 'link')}
							>
								<${Icon} name=${copied === 'link' ? 'check' : 'copy'} />
								${copied === 'link' ? 'Copied!' : 'Copy link'}
							</button>
							<a class="btn" href=${result.url} target="_blank" rel="noopener"
								><${Icon} name="eye" /> Open</a
							>
							<button
								class="btn"
								disabled=${busy}
								onClick=${() => capture(mode)}
							>
								Capture again
							</button>
						</div>
						<p class="receive-hint">
							The link is public. To share it with a password, open it and use
							Share in the editor.
						</p>
					`}
				`}
			</div>
		</div>
	`;
}
