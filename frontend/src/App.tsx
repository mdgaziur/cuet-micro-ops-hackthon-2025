import { useState, useEffect } from 'react'
import * as Sentry from "@sentry/react";
import './index.css'

interface HealthStatus {
    status: string;
    checks: {
        storage: string;
    };
}

interface DownloadJob {
    jobId: string;
    status: string;
    fileId?: string;
    progress?: number;
}

function App() {
    const [health, setHealth] = useState<HealthStatus | null>(null);
    const [jobs, setJobs] = useState<DownloadJob[]>([]);
    const [loading, setLoading] = useState(false);
    const [errorTestResult, setErrorTestResult] = useState<string | null>(null);

    useEffect(() => {
        // Poll health check every 5 seconds
        const interval = setInterval(async () => {
            try {
                const res = await fetch('/health');
                const data = await res.json();
                setHealth(data);
            } catch (err) {
                console.error('Health check failed', err);
            }
        }, 5000);

        // Initial check
        fetch('/health').then(res => res.json()).then(setHealth).catch(console.error);

        return () => clearInterval(interval);
    }, []);

    const initiateDownload = async () => {
        setLoading(true);
        try {
            // Simulate file ID
            const fileId = 70000;

            // For this challenge, we will just use the /v1/download/start endpoint which is long polling/delayed
            // Ideally we would have a job ID but the current API returns the file status after delay.
            // So let's simulate a "job" in the UI.

            const jobId = Math.random().toString(36).substring(7);
            const newJob: DownloadJob = { jobId, status: 'pending', fileId: String(fileId) };
            setJobs(prev => [...prev, newJob]);

            // Start actual request
            const response = await fetch('/v1/download/start', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ file_id: fileId })
            });

            if (!response.ok) {
                throw new Error(`Download failed: ${response.statusText}`);
            }

            await response.json();

            setJobs(prev => prev.map(job =>
                job.jobId === jobId ? { ...job, status: 'completed', progress: 100 } : job
            ));

        } catch (error) {
            Sentry.captureException(error);
            setJobs(prev => prev.map(job =>
                job.status === 'pending' ? { ...job, status: 'failed' } : job
            ));
        } finally {
            setLoading(false);
        }
    };

    const triggerError = async () => {
        try {
            const response = await fetch('/v1/download/check?sentry_test=true', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ file_id: 70000 })
            });
            const data = await response.json();
            if (data.error) {
                // Use Sentry to manually capture if the backend just returns JSON error
                // But ideally the backend Sentry catches it. 
                // We can also throw an error here to test frontend Sentry
                throw new Error("Frontend Manual Sentry Test: " + data.message);
            }
            setErrorTestResult(JSON.stringify(data));
        } catch (err) {
            Sentry.captureException(err);
            setErrorTestResult("Error triggered and sent to Sentry!");
        }
    }

    return (
        <div style={{ padding: '2rem', maxWidth: '800px', margin: '0 auto' }}>
            <h1>Delineate Downloader</h1>

            <div style={{ marginBottom: '2rem', padding: '1rem', border: '1px solid #ccc', borderRadius: '8px' }}>
                <h2>System Health</h2>
                {health ? (
                    <div>
                        <p>Status: <span style={{ color: health.status === 'healthy' ? 'green' : 'red' }}>{health.status}</span></p>
                        <p>Storage: {health.checks?.storage}</p>
                    </div>
                ) : (
                    <p>Loading health...</p>
                )}
            </div>

            <div style={{ marginBottom: '2rem' }}>
                <button onClick={initiateDownload} disabled={loading}>
                    {loading ? 'Starting...' : 'Start Long Download (10-120s)'}
                </button>
                <button onClick={triggerError} style={{ marginLeft: '1rem', backgroundColor: '#e74c3c', color: 'white' }}>
                    Trigger Sentry Error
                </button>
            </div>

            {errorTestResult && (
                <div style={{ marginBottom: '2rem', padding: '1rem', backgroundColor: '#fdezea', border: '1px solid #e74c3c' }}>
                    <h3>Error Test Result:</h3>
                    <p>{errorTestResult}</p>
                </div>
            )}

            <div>
                <h2>Active Downloads</h2>
                {jobs.length === 0 && <p>No downloads yet.</p>}
                {jobs.map(job => (
                    <div key={job.jobId} style={{ padding: '1rem', border: '1px solid #444', marginBottom: '1rem', borderRadius: '8px' }}>
                        <p><strong>Job ID:</strong> {job.jobId}</p>
                        <p><strong>File ID:</strong> {job.fileId}</p>
                        <p><strong>Status:</strong> {job.status}</p>
                        {job.status === 'pending' && <p><em>Waiting for server... (check Jaeger for traces)</em></p>}
                    </div>
                ))}
            </div>

            <div style={{ marginTop: '3rem', fontSize: '0.8rem', color: '#888' }}>
                <p>OpenTelemetry Traces are being sent to Jaeger (port 16686).</p>
            </div>
        </div>
    )
}

export default Sentry.withProfiler(App);
