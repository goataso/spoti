import { StrictMode, Component, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import axios from './utils/axios.ts';
import { invoke } from '@tauri-apps/api/core';
const logToRust = (level: string, ...args: any[]) => {
    const message = args.map(arg => typeof arg === 'object' ? JSON.stringify(arg, null, 2) : String(arg)).join(' ');
    invoke('log_to_file', { level, message }).catch(() => { });
};
const originalLog = console.log;
const originalError = console.error;
console.log = (...args) => {
    originalLog(...args);
    logToRust('INFO', ...args);
};
console.error = (...args) => {
    originalError(...args);
    logToRust('ERROR', ...args);
};
window.onerror = (message, source, lineno, colno, error) => {
    const errorInfo = {
        message: String(message),
        source,
        lineno,
        colno,
        stack: error?.stack
    };
    logToRust('CRASH', 'WindowError:', errorInfo);
    axios.post('/api/log-error', { context: 'WindowError', error: errorInfo }).catch(() => { });
};
window.onunhandledrejection = (event) => {
    const errorInfo = {
        message: event.reason?.message || "Reason: " + JSON.stringify(event.reason),
        stack: event.reason?.stack
    };
    logToRust('REJECTION', 'UnhandledPromise:', errorInfo);
    axios.post('/api/log-error', { context: 'UnhandledPromise', error: errorInfo }).catch(() => { });
};
class ErrorBoundary extends Component<{
    children: ReactNode;
}, {
    error: Error | null;
}> {
    state = { error: null as Error | null };
    static getDerivedStateFromError(error: Error) {
        return { error };
    }
    componentDidCatch(error: Error, info: unknown) {
        console.error('[App crash]', error, info);
        axios.post('/api/log-error', {
            context: 'ReactErrorBoundary',
            error: { message: error?.message, stack: error?.stack },
        }).catch(() => { });
    }
    render() {
        if (this.state.error) {
            return (<div style={{
                    minHeight: '100vh', display: 'flex', flexDirection: 'column',
                    alignItems: 'center', justifyContent: 'center', gap: 12,
                    background: '#080808', color: '#fff', padding: 24, textAlign: 'center',
                    fontFamily: 'system-ui, sans-serif',
                }}>
                    <h1 style={{ fontSize: 20, fontWeight: 700 }}>Something went wrong on this page</h1>
                    <p style={{ fontSize: 13, color: '#9ca3af', maxWidth: 480 }}>
                        {this.state.error.message || 'Unexpected error'}
                    </p>
                    <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                        <button onClick={() => this.setState({ error: null })} style={{ padding: '10px 18px', borderRadius: 12, background: '#27272a', color: '#fff', fontSize: 12, fontWeight: 700, cursor: 'pointer' }}>
                            Try again
                        </button>
                        <button onClick={() => window.location.reload()} style={{ padding: '10px 18px', borderRadius: 12, background: '#2563eb', color: '#fff', fontSize: 12, fontWeight: 700, cursor: 'pointer' }}>
                            Reload app
                        </button>
                    </div>
                </div>);
        }
        return this.props.children;
    }
}
createRoot(document.getElementById('root')!).render(<StrictMode>
        <ErrorBoundary>
            <App />
        </ErrorBoundary>
    </StrictMode>);
