import 'katex/dist/katex.min.css';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { UpdateCountdown } from './features/updates/UpdateCountdown';
import './shared/styles/themes.css';
import './shared/styles/styles.css';
import './features/workspace/workspace.css';
import './features/files/files.css';
import './features/settings/settings.css';
import './shared/styles/workbench.css';
import './shared/styles/typography.css';
import './shared/seen.css';
import './shared/platform';
import { markSeen } from './shared/seen';

// Before the page has loaded: main tells one loaded again in a minimized window as soon as it has.
window.agentrix.onSeen(markSeen);
createRoot(document.getElementById('root')!).render(<><App /><UpdateCountdown /></>);
