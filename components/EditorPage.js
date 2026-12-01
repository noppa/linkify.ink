import { h } from '../vendor/vendor.ui.bundle.js';
import { useState, useEffect, useRef } from '../vendor/vendor.ui.bundle.js';
import { htm } from '../vendor/vendor.ui.bundle.js';
import FileList from './FileList.js';
import Editor from './Editor.js';
import Preview, { isHtmlFile } from './Preview.js';
import ShareModal from './ShareModal.js';
import Icon from '../lib/icons.js';
import { linkify, LinkifyInk } from '../lib/linkify.js';
import { guessType } from '../lib/filetypes.js';
import { downloadFiles } from '../lib/download.js';
import { takePendingFiles } from '../lib/transfer.js';
import { STARTERS, DEFAULT_STARTER } from '../lib/starters.js';
import { applyFileChanges } from '../lib/filechanges.js';

const html = htm.bind(h);

/** @typedef {import('../lib/types.js').FileEntry} FileEntry */
/** @typedef {import('../lib/filechanges.js').FileChanges} FileChanges */

/** @param {FileEntry[]} files */
function isDefaultReadmeOnly(files) {
	return (
		files.length === 1 &&
		files[0].name === 'README.md' &&
		files[0].type === 'text/markdown' &&
		files[0].content.length === 0
	);
}

/**
 * The file a shared link opens on: its HTML page when it has one, else the
 * first file.
 * @param {FileEntry[]} files
 */
function openingIndex(files) {
	return Math.max(0, files.findIndex(isHtmlFile));
}

function isFullscreenUrl() {
	return new URLSearchParams(location.search).has('fullscreen');
}

export default function EditorPage() {
	// Captured once on mount: whether these files arrived via a shared link (URL
	// hash, or handed off from ReceivePage), before takePendingFiles() consumes
	// the hand-off slot.
	const [initial] = useState(() => {
		const pending = takePendingFiles();
		const cameFromSharedLink =
			pending !== null || window.location.hash.length > 1;
		return {
			files: pending?.files ?? STARTERS[DEFAULT_STARTER].files(),
			cameFromSharedLink,
		};
	});
	const [files, setFiles] = useState(initial.files);
	// Always-current files, for applying a preview's write synchronously (see
	// applyPreviewWrite).
	const filesRef = useRef(files);
	filesRef.current = files;
	const [starter, setStarter] = useState(DEFAULT_STARTER);
	const [activeIndex, setActiveIndex] = useState(() =>
		openingIndex(initial.files),
	);
	// Mobile-only editor/preview tab switcher; shared links start on the preview.
	const [mobileTab, setMobileTab] = useState(
		initial.cameFromSharedLink ? 'preview' : 'editor',
	);
	// A shared link first shows only its preview under a thin reader bar. Opening
	// the editor restores the normal editor/preview workspace.
	const [sharedEditorOpen, setSharedEditorOpen] = useState(false);
	// Whether the reader view shows its (read-only) file list.
	const [readerFilesOpen, setReaderFilesOpen] = useState(false);
	// `?fullscreen` hides the reader bar, leaving only the document — for kiosks
	// and distraction-free reading. Entering it pushes a history entry, so Back
	// is the way out; there's deliberately no on-screen exit control, and the
	// share dialog doesn't offer it, though a link carrying it works as typed.
	const [readerFullscreen, setReaderFullscreen] = useState(isFullscreenUrl);
	useEffect(() => {
		const onPop = () => setReaderFullscreen(isFullscreenUrl());
		window.addEventListener('popstate', onPop);
		return () => window.removeEventListener('popstate', onPop);
	}, []);
	// Whether the preview has changed the files, which offers sharing them from
	// the reader view too.
	const [previewEdited, setPreviewEdited] = useState(false);
	const [showShare, setShowShare] = useState(false);
	const [sidebarCollapsed, setSidebarCollapsed] = useState(
		initial.files.length === 1,
	);
	const [hashError, setHashError] = useState('');
	const [hashPending, setHashPending] = useState(
		/** @type {string | null} */ (null),
	);
	const [hashPassword, setHashPassword] = useState('');
	const [hashLoading, setHashLoading] = useState(false);

	// Drag handle state
	const dividerRef = useRef(/** @type {HTMLDivElement | null} */ (null));
	const rightRef = useRef(/** @type {HTMLDivElement | null} */ (null));
	const dragging = useRef(false);
	const dirty = useRef(false);
	// Generating a link clears the unload warning, but does not make the blank
	// initial README user-authored.
	const defaultReadmeUntouched = useRef(
		!initial.cameFromSharedLink && isDefaultReadmeOnly(initial.files),
	);

	// Decode files from URL hash on first load. The hash stays in the URL so a
	// refresh reopens the same shared link.
	useEffect(() => {
		const hash = window.location.hash;
		if (!hash || hash.length <= 1) return;
		const encType = linkify.peekEncryptionType(hash);
		if (encType === LinkifyInk.ENC_ECDH) {
			// ECDH: navigate to /receive which holds the private key for this session
			window.location.assign('/receive' + hash);
			return;
		}
		if (encType === LinkifyInk.ENC_PASSWORD) {
			// Password-encrypted: prompt before decoding
			setHashPending(hash);
			return;
		}
		linkify.readLink(hash)
			.then(({ files: decoded }) => {
				const entries = decoded.map((f) => ({
					name: f.name,
					type: guessType(f.name),
					content: f.data,
				}));
				setFiles(entries);
				setActiveIndex(openingIndex(entries));
				setSidebarCollapsed(decoded.length === 1);
				defaultReadmeUntouched.current = false;
			})
			.catch((e) => {
				console.error(e);
				setHashError(e instanceof Error ? e.message : String(e));
			});
	}, []);

	// Keyboard shortcut Cmd/Ctrl+Shift+S → share
	useEffect(() => {
		function onKey(e) {
			if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key === 'S') {
				e.preventDefault();
				// Blur the focused editor so DebouncedTextarea flushes its buffered
				// edit (via onBlur) before the share reads files — the click paths
				// blur naturally, but this keyboard shortcut wouldn't otherwise.
				if (document.activeElement instanceof HTMLElement) {
					document.activeElement.blur();
				}
				setShowShare(true);
			}
		}
		window.addEventListener('keydown', onKey);
		return () => window.removeEventListener('keydown', onKey);
	}, []);

	// beforeunload warning — only if the user has made changes
	useEffect(() => {
		function onUnload(e) {
			if (dirty.current) e.preventDefault();
		}
		window.addEventListener('beforeunload', onUnload);
		return () => window.removeEventListener('beforeunload', onUnload);
	}, []);

	// Drag-to-resize divider
	useEffect(() => {
		function onMouseMove(e) {
			if (!dragging.current || !rightRef.current) return;
			const rect = rightRef.current.getBoundingClientRect();
			const fraction = Math.max(
				0.1,
				Math.min(0.9, (e.clientY - rect.top) / rect.height),
			);
			rightRef.current.style.gridTemplateRows = `${fraction}fr 4px ${1 - fraction}fr`;
		}
		function onMouseUp() {
			dragging.current = false;
		}
		window.addEventListener('mousemove', onMouseMove);
		window.addEventListener('mouseup', onMouseUp);
		return () => {
			window.removeEventListener('mousemove', onMouseMove);
			window.removeEventListener('mouseup', onMouseUp);
		};
	}, []);

	async function decodeWithPassword() {
		if (!hashPending || !hashPassword) return;
		setHashLoading(true);
		setHashError('');
		try {
			const { files: decoded } = await linkify.readLink(hashPending, {
				password: hashPassword,
			});
			const entries = decoded.map((f) => ({
				name: f.name,
				type: guessType(f.name),
				content: f.data,
			}));
			setFiles(entries);
			setActiveIndex(openingIndex(entries));
			setSidebarCollapsed(decoded.length === 1);
			defaultReadmeUntouched.current = false;
			setHashPending(null);
			setHashPassword('');
		} catch (e) {
			console.error(e);
			setHashError('Decryption failed. Wrong password?');
		} finally {
			setHashLoading(false);
		}
	}

	function startDrag() {
		dragging.current = true;
	}

	function applyStarter(key) {
		const choice = STARTERS[key];
		if (!choice) return;
		// Re-initializing replaces every open file, so confirm once the user has edits.
		if (
			dirty.current &&
			!window.confirm('Replace all files with this starter?')
		) {
			return;
		}
		dirty.current = false;
		defaultReadmeUntouched.current = key === DEFAULT_STARTER;
		setFiles(choice.files());
		setStarter(key);
		setActiveIndex(0);
	}

	function updateFile(index, content) {
		dirty.current = true;
		defaultReadmeUntouched.current = false;
		setFiles((prev) =>
			prev.map((f, i) => (i === index ? { ...f, content } : f)),
		);
	}

	function replaceFile(index, newFile) {
		dirty.current = true;
		defaultReadmeUntouched.current = false;
		setFiles((prev) => prev.map((f, i) => (i === index ? newFile : f)));
	}

	function addFiles(newFiles) {
		dirty.current = true;
		setFiles((prev) => {
			const existing = new Set(prev.map((f) => f.name));
			const toAdd = newFiles.filter((f) => !existing.has(f.name));
			const removeDefaultReadme =
				defaultReadmeUntouched.current &&
				isDefaultReadmeOnly(prev) &&
				toAdd.length > 0;
			const updated = prev.map((f) => {
				const replacement = newFiles.find((n) => n.name === f.name);
				return replacement || f;
			});
			if (toAdd.length > 0) defaultReadmeUntouched.current = false;
			return [...(removeDefaultReadme ? [] : updated), ...toAdd];
		});
	}

	function renameFile(index, newName) {
		dirty.current = true;
		defaultReadmeUntouched.current = false;
		setFiles((prev) =>
			prev.map((f, i) =>
				i === index ? { ...f, name: newName, type: guessType(newName) } : f,
			),
		);
	}

	function deleteFile(index) {
		dirty.current = true;
		defaultReadmeUntouched.current = false;
		setFiles((prev) => {
			const next = prev.filter((_, i) => i !== index);
			if (activeIndex >= next.length)
				setActiveIndex(Math.max(0, next.length - 1));
			return next;
		});
	}

	/**
	 * Apply the file changes the preview asked for. Returns the new file list,
	 * which the preview recognizes when it comes back as its `files` prop.
	 * @param {FileChanges} changes
	 * @returns {FileEntry[]}
	 */
	function applyPreviewWrite(changes) {
		const prev = filesRef.current;
		const next = applyFileChanges(prev, changes);
		filesRef.current = next;
		dirty.current = true;
		defaultReadmeUntouched.current = false;
		setFiles(next);
		// Stay on the open file, wherever it moved; if it was deleted, on the
		// file that took its place.
		const activeName = prev[activeIndex]?.name;
		const index = next.findIndex((f) => f.name === activeName);
		setActiveIndex(
			index >= 0 ? index : Math.max(0, Math.min(activeIndex, next.length - 1)),
		);
		setPreviewEdited(true);
		return next;
	}

	const activeFile = files[activeIndex] ?? null;
	const showSharedPreviewOnly =
		initial.cameFromSharedLink && !sharedEditorOpen;
	const fullscreen = showSharedPreviewOnly && readerFullscreen;
	const readerFileName = activeFile?.name ?? '';

	return html`
		<div
			class="app ${showSharedPreviewOnly ? 'shared-link-preview' : ''} ${showSharedPreviewOnly &&
			readerFilesOpen &&
			!fullscreen
				? 'reader-files-open'
				: ''} ${fullscreen ? 'reader-fullscreen' : ''}"
		>
			${fullscreen
				? null
				: showSharedPreviewOnly
				? html`<div class="topbar reader-bar">
						<a class="logo" href="/about" title="linkify.ink">
							<div class="logo-dot"></div>
						</a>
						<button
							class="btn btn-icon"
							aria-label="Toggle file list"
							aria-expanded=${readerFilesOpen}
							onClick=${() => setReaderFilesOpen((v) => !v)}
						>
							<${Icon}
								name=${readerFilesOpen ? 'sidebar-collapse' : 'sidebar-expand'}
							/>
						</button>
						<span class="reader-file-name" title=${readerFileName}>
							${readerFileName}
						</span>
						<div class="topbar-actions">
							<button
								class="btn"
								onClick=${() => {
									setSharedEditorOpen(true);
									setMobileTab('editor');
								}}
							>
								<${Icon} name="pencil" /> Open in editor
							</button>
							<button class="btn" onClick=${() => downloadFiles(files)}>
								<${Icon} name="download" /> Download
							</button>
							<button
								class="btn btn-icon"
								aria-label="Fullscreen"
								title="Fullscreen (Back to exit)"
								onClick=${() => {
									history.pushState(
										null,
										'',
										location.pathname + '?fullscreen' + location.hash,
									);
									setReaderFullscreen(true);
								}}
							>
								<${Icon} name="screen-full" />
							</button>
							${previewEdited &&
							html`<button
								class="btn btn-primary"
								onClick=${() => setShowShare(true)}
							>
								<${Icon} name="link" /> Share
							</button>`}
						</div>
					</div>`
				: html`<div class="topbar">
						<a class="logo" href="/about">
							<div class="logo-dot"></div>
							<span class="logo-name">linkify.ink</span>
						</a>
						<div class="topbar-actions">
							<button class="btn" onClick=${() => downloadFiles(files)}>
								<${Icon} name="download" /> Download
							</button>
							<button
								class="btn btn-primary"
								onClick=${() => setShowShare(true)}
							>
								<${Icon} name="link" /> Share
							</button>
						</div>
					</div>`}

			${hashError &&
			html`
				<div class="hash-error-bar">
					<${Icon} name="info" /> Failed to open shared link: ${hashError}
					<button class="hash-error-close" onClick=${() => setHashError('')}>
						<${Icon} name="x" />
					</button>
				</div>
			`}

			<div class="main ${sidebarCollapsed ? 'sidebar-collapsed' : ''}">
				<${FileList}
					files=${files}
					activeIndex=${activeIndex}
					onSelect=${setActiveIndex}
					onAdd=${addFiles}
					onDelete=${deleteFile}
					onRename=${renameFile}
					starter=${starter}
					onApplyStarter=${applyStarter}
					collapsed=${sidebarCollapsed}
					onToggleCollapse=${() => setSidebarCollapsed((v) => !v)}
					readOnly=${showSharedPreviewOnly}
				/>

				<div class="right mobile-tab-${mobileTab}" ref=${rightRef}>
					<div class="mobile-tabs">
						<button
							class="mobile-tab ${mobileTab === 'editor' ? 'active' : ''}"
							onClick=${() => setMobileTab('editor')}
						>
							<${Icon} name="code" /> Editor
						</button>
						<button
							class="mobile-tab ${mobileTab === 'preview' ? 'active' : ''}"
							onClick=${() => setMobileTab('preview')}
						>
							<${Icon} name="eye" /> Preview
						</button>
					</div>
					<${Editor}
						files=${files}
						activeIndex=${activeIndex}
						onChange=${updateFile}
						onReplace=${replaceFile}
					/>
					<div
						class="divider-handle"
						ref=${dividerRef}
						role="separator"
						aria-orientation="horizontal"
						onMouseDown=${startDrag}
					></div>
					<${Preview}
						files=${files}
						activeFile=${activeFile}
						followActiveFile=${showSharedPreviewOnly}
						fitToDeclaredWidth=${showSharedPreviewOnly && !readerFilesOpen}
						onPreviewWrite=${applyPreviewWrite}
					/>
				</div>
			</div>

			${showShare &&
			html`
				<${ShareModal}
					files=${files}
					onClose=${() => setShowShare(false)}
					onGenerated=${() => {
						dirty.current = false;
					}}
				/>
			`}
			${hashPending &&
			html`
				<div class="modal-backdrop">
					<div class="modal">
						<div class="modal-title">
							<${Icon} name="lock" /> Password protected
						</div>
						<div class="modal-row">
							<label>Password</label>
							<input
								type="password"
								value=${hashPassword}
								onInput=${(e) => setHashPassword(e.target.value)}
								onKeyDown=${(e) => e.key === 'Enter' && decodeWithPassword()}
								autofocus
							/>
						</div>
						${hashError &&
						html`<div class="modal-row modal-error">${hashError}</div>`}
						<div class="modal-actions">
							<button
								class="btn"
								onClick=${() => {
									setHashPending(null);
									setHashPassword('');
									setHashError('');
								}}
							>
								Cancel
							</button>
							<button
								class="btn btn-primary"
								onClick=${decodeWithPassword}
								disabled=${hashLoading}
							>
								${hashLoading ? 'Decrypting…' : 'Open'}
							</button>
						</div>
					</div>
				</div>
			`}
		</div>
	`;
}
