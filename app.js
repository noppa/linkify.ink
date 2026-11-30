import { h, render } from './vendor/vendor.ui.bundle.js';
import { useState, useEffect } from './vendor/vendor.ui.bundle.js';
import { htm } from './vendor/vendor.ui.bundle.js';
import EditorPage from './components/EditorPage.js';
import ReceivePage from './components/ReceivePage.js';
import AboutPage from './components/AboutPage.js';
import CapturePage from './components/CapturePage.js';

const html = htm.bind(h);

function App() {
	const [route, setRoute] = useState(getRoute());

	useEffect(() => {
		const onPop = () => setRoute(getRoute());
		window.addEventListener('popstate', onPop);
		return () => window.removeEventListener('popstate', onPop);
	}, []);

	if (route === '/receive') return html`<${ReceivePage} />`;
	if (route === '/about') return html`<${AboutPage} />`;
	if (route === '/capture') return html`<${CapturePage} />`;
	return html`<${EditorPage} />`;
}

function getRoute() {
	return window.location.pathname;
}

const root = document.getElementById('app');
if (!root) throw new Error('No #app element');
render(html`<${App} />`, root);
