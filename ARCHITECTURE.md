# Long-Running Download Architecture

## Executive Summary

This document outlines a **Hybrid Polling + Presigned URL Pattern** for handling variable-duration file downloads (10-120+ seconds) while maintaining excellent user experience and system reliability behind reverse proxies with timeout constraints.

## 1. Architecture Diagram

```
┌─────────────────────────────────────────────────────────────────────┐
│                          Client Browser                              │
│  ┌──────────────┐    ┌──────────────┐    ┌──────────────┐          │
│  │  React UI    │───▶│ Poll Manager │───▶│Download Link │          │
│  │  Component   │    │   (5s poll)  │    │   Handler    │          │
│  └──────────────┘    └──────────────┘    └──────────────┘          │
└─────────────────────────────────────────────────────────────────────┘
         │                     │                      │
         │ POST /initiate      │ GET /status/:jobId   │ Direct S3
         ▼                     ▼                      ▼
┌─────────────────────────────────────────────────────────────────────┐
│                      Reverse Proxy Layer                             │
│              (Cloudflare / nginx / ALB)                              │
│         Timeout:  30s (sufficient for short requests)                 │
└─────────────────────────────────────────────────────────────────────┘
         │                     │                      │
         ▼                     ▼                      ▼
┌─────────────────────────────────────────────────────────────────────┐
│                     API Gateway / Express                            │
│  ┌──────────────┐    ┌──────────────┐    ┌──────────────┐          │
│  │POST /initiate│    │ GET /status  │    │  GET /cancel │          │
│  └──────────────┘    └──────────────┘    └──────────────┘          │
└─────────────────────────────────────────────────────────────────────┘
         │                     │
         │ Create Job          │ Query Status
         ▼                     ▼
┌─────────────────────────────────────────────────────────────────────┐
│                         Redis Cache                                  │
│  Key: job:{jobId}                                                    │
│  Value: {                                                            │
│    status: "pending|processing|completed|failed",                    │
│    fileId: 70000,                                                    │
│    userId: "user123",                                                │
│    progress: 45,                                                     │
│    downloadUrl: "https://s3.../presigned.. .",                        │
│    createdAt: 1702123456,                                            │
│    ttl: 3600                                                         │
│  }                                                                   │
└─────────────────────────────────────────────────────────────────────┘
         │                     ▲
         │ Enqueue             │ Update Status
         ▼                     │
┌─────────────────────────────────────────────────────────────────────┐
│                      BullMQ Job Queue                                │
│  Queue:  "file-downloads"                                             │
│  - Concurrency: 10 workers                                           │
│  - Retry: 3 attempts with exponential backoff                        │
│  - Priority: Based on file size / user tier                          │
└─────────────────────────────────────────────────────────────────────┘
         │
         │ Process Job
         ▼
┌─────────────────────────────────────────────────────────────────────┐
│                    Download Worker Pool                              │
│  ┌──────────────┐    ┌──────────────┐    ┌──────────────┐          │
│  │  Worker 1    │    │  Worker 2    │    │  Worker N    │          │
│  └──────────────┘    └──────────────┘    └──────────────┘          │
│                                                                       │
│  Each Worker:                                                        │
│  1. Fetch file metadata                                              │
│  2. Process/transform file                                           │
│  3. Upload to S3                                                     │
│  4. Generate presigned URL (24hr expiry)                             │
│  5. Update Redis with completed status                               │
└─────────────────────────────────────────────────────────────────────┘
         │
         │ Upload File
         ▼
┌─────────────────────────────────────────────────────────────────────┐
│                      S3 / RustFS Storage                             │
│  Bucket: downloads/                                                  │
│  - Lifecycle: Delete after 24 hours                                  │
│  - Public read via presigned URLs                                    │
└─────────────────────────────────────────────────────────────────────┘
```

## 2. Technical Approach: Hybrid Polling Pattern

### Why This Approach?

**Chosen Pattern:** Polling with Presigned URLs

**Justification:**

- ✅ **Simple to implement**: No WebSocket infrastructure needed
- ✅ **Firewall-friendly**: Works through any proxy/CDN
- ✅ **Scales horizontally**: Stateless API servers
- ✅ **Browser-independent**: Works even if user closes tab (job continues)
- ✅ **CDN-cacheable**: Status endpoints can leverage CDN caching
- ✅ **Cost-effective**: Redis + BullMQ cheaper than SQS/managed services
- ✅ **Direct downloads**: Offload bandwidth to S3, not our servers

**Why Not Other Patterns:**

- ❌ **WebSockets**: Requires sticky sessions, doesn't work well behind CDNs, complex to scale
- ❌ **SSE**: Similar limitations to WebSockets for our use case
- ❌ **Webhooks**: Requires client to expose public endpoint (not feasible for browsers)

## 3. Implementation Details

### 3.1 Database Schema (Redis)

```typescript
// Job tracking in Redis
interface DownloadJob {
  jobId: string; // UUID
  status: "pending" | "processing" | "completed" | "failed" | "cancelled";
  fileId: number;
  userId: string;
  progress: number; // 0-100
  downloadUrl?: string; // Presigned S3 URL (only when completed)
  error?: string;
  metadata: {
    fileName: string;
    fileSize: number;
    estimatedDuration: number;
  };
  createdAt: number; // Unix timestamp
  updatedAt: number;
  expiresAt: number; // Unix timestamp (job result TTL)
}

// Redis Keys:
// - job:{jobId}              → Full job data (TTL: 24 hours)
// - user:{userId}: jobs       → Set of jobIds for this user
// - active-jobs              → Sorted set by createdAt
```

### 3.2 API Contract Changes

#### **New Endpoints**

```typescript
// 1. Initiate Download (replaces synchronous /download/start)
POST /v1/download/initiate
Request:
{
  "file_id": 70000,
  "priority": "normal" | "high" // Optional, for premium users
}

Response (201 Created):
{
  "job_id": "550e8400-e29b-41d4-a716-446655440000",
  "status": "pending",
  "estimated_duration": 95, // seconds
  "poll_interval": 5000,    // milliseconds
  "status_url": "/v1/download/status/550e8400-e29b-41d4-a716-446655440000"
}

// 2. Check Download Status
GET /v1/download/status/:jobId

Response (200 OK):
{
  "job_id": "550e8400-e29b-41d4-a716-446655440000",
  "status": "processing",
  "progress": 45,
  "file_id": 70000,
  "metadata": {
    "file_name": "report.pdf",
    "file_size": 15728640,
    "estimated_duration":  95
  },
  "created_at": "2025-12-12T10:30:00Z",
  "updated_at": "2025-12-12T10:30:45Z"
}

// When completed:
{
  "job_id": "550e8400-e29b-41d4-a716-446655440000",
  "status": "completed",
  "progress": 100,
  "download_url": "https://s3.amazonaws.com/downloads/file.pdf? X-Amz-.. .",
  "expires_at": "2025-12-13T10:30:00Z", // 24 hours from completion
  "file_id": 70000,
  "metadata": {
    "file_name": "report. pdf",
    "file_size": 15728640
  }
}

// 3. Cancel Download
DELETE /v1/download/cancel/: jobId

Response (200 OK):
{
  "job_id": "550e8400-e29b-41d4-a716-446655440000",
  "status": "cancelled"
}

// 4. List User's Downloads
GET /v1/download/list? status=processing,completed&limit=20

Response (200 OK):
{
  "jobs": [ /* array of job objects */ ],
  "total":  15,
  "page": 1
}

// 5. Health Check (existing, keep as-is)
GET /health
```

### 3.3 Background Job Processing Strategy

#### **Queue System: BullMQ + Redis**

```typescript
// src/queue/download. queue.ts
import { Queue, Worker, Job } from "bullmq";
import Redis from "ioredis";

const redis = new Redis({
  host: process.env.REDIS_HOST || "localhost",
  port: parseInt(process.env.REDIS_PORT || "6379"),
  maxRetriesPerRequest: null,
});

// Create download queue
export const downloadQueue = new Queue("file-downloads", {
  connection: redis,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: "exponential",
      delay: 2000,
    },
    removeOnComplete: 1000, // Keep last 1000 completed jobs
    removeOnFail: 5000, // Keep last 5000 failed jobs
  },
});

// Worker implementation
export const downloadWorker = new Worker(
  "file-downloads",
  async (job: Job<DownloadJobData>) => {
    const { jobId, fileId, userId } = job.data;

    try {
      // Update status to processing
      await updateJobStatus(jobId, "processing", 0);

      // Simulate file processing with progress updates
      const file = await fetchFileData(fileId);
      await updateJobStatus(jobId, "processing", 25);

      const processedFile = await processFile(file);
      await updateJobStatus(jobId, "processing", 50);

      const s3Key = await uploadToS3(processedFile, jobId);
      await updateJobStatus(jobId, "processing", 75);

      const presignedUrl = await generatePresignedUrl(s3Key, 24 * 60 * 60); // 24 hours
      await updateJobStatus(jobId, "processing", 90);

      // Mark as completed with download URL
      await updateJobStatus(jobId, "completed", 100, {
        downloadUrl: presignedUrl,
      });

      return { success: true, downloadUrl: presignedUrl };
    } catch (error) {
      await updateJobStatus(jobId, "failed", 0, { error: error.message });
      throw error;
    }
  },
  {
    connection: redis,
    concurrency: parseInt(process.env.WORKER_CONCURRENCY || "10"),
    limiter: {
      max: 100, // Max 100 jobs
      duration: 1000, // Per second
    },
  },
);

// Progress reporting
downloadWorker.on("progress", async (job, progress) => {
  console.log(`Job ${job.id} progress: ${progress}%`);
});

// Error handling
downloadWorker.on("failed", async (job, err) => {
  console.error(`Job ${job.id} failed: `, err);
  await notifyUserOfFailure(job.data.userId, job.data.jobId);
});
```

#### **Redis Status Management**

```typescript
// src/services/job. service.ts
import { redis } from './redis.client';

export async function updateJobStatus(
  jobId: string,
  status: JobStatus,
  progress: number,
  extra?: { downloadUrl?: string; error?: string }
) {
  const job = await getJob(jobId);

  const updatedJob:  DownloadJob = {
    ... job,
    status,
    progress,
    updatedAt: Date.now(),
    .. .(extra?. downloadUrl && { downloadUrl: extra.downloadUrl }),
    ...(extra?.error && { error: extra.error }),
  };

  // Store in Redis with 24h TTL
  await redis.setex(
    `job:${jobId}`,
    24 * 60 * 60,
    JSON.stringify(updatedJob)
  );

  return updatedJob;
}

export async function createJob(
  fileId: number,
  userId:  string
): Promise<DownloadJob> {
  const jobId = crypto.randomUUID();
  const estimatedDuration = Math.random() * 110 + 10; // 10-120s

  const job: DownloadJob = {
    jobId,
    status: 'pending',
    fileId,
    userId,
    progress: 0,
    metadata: {
      fileName: `file-${fileId}.pdf`,
      fileSize: Math.floor(Math.random() * 50000000),
      estimatedDuration,
    },
    createdAt:  Date.now(),
    updatedAt: Date.now(),
    expiresAt: Date.now() + 24 * 60 * 60 * 1000,
  };

  // Store job
  await redis.setex(`job:${jobId}`, 24 * 60 * 60, JSON.stringify(job));

  // Add to user's job list
  await redis.sadd(`user:${userId}:jobs`, jobId);

  // Add to global active jobs sorted set
  await redis.zadd('active-jobs', job.createdAt, jobId);

  // Enqueue for processing
  await downloadQueue.add('process-download', {
    jobId,
    fileId,
    userId,
  });

  return job;
}
```

### 3.4 Error Handling & Retry Logic

```typescript
// src/middleware/error-handler.ts

export class DownloadError extends Error {
  constructor(
    public code: string,
    public statusCode: number,
    message: string,
    public retryable: boolean = false,
  ) {
    super(message);
  }
}

// Specific error types
export class FileNotFoundError extends DownloadError {
  constructor(fileId: number) {
    super("FILE_NOT_FOUND", 404, `File ${fileId} not found`, false);
  }
}

export class StorageError extends DownloadError {
  constructor(message: string) {
    super("STORAGE_ERROR", 500, message, true); // Retryable
  }
}

export class QuotaExceededError extends DownloadError {
  constructor() {
    super("QUOTA_EXCEEDED", 429, "Download quota exceeded", false);
  }
}

// Worker retry logic
downloadWorker.on("failed", async (job, err) => {
  if (job.attemptsMade < job.opts.attempts!) {
    console.log(`Retrying job ${job.id}, attempt ${job.attemptsMade + 1}`);
  } else {
    console.error(
      `Job ${job.id} failed permanently after ${job.attemptsMade} attempts`,
    );
    await updateJobStatus(job.data.jobId, "failed", 0, {
      error: `Failed after ${job.attemptsMade} attempts:  ${err.message}`,
    });
  }
});

// API-level retry guidance
app.get("/v1/download/status/:jobId", async (req, res) => {
  const job = await getJob(req.params.jobId);

  if (job.status === "failed" && isRetryable(job.error)) {
    res.status(500).json({
      ...job,
      retry_recommended: true,
      retry_after: 5, // seconds
    });
  } else {
    res.json(job);
  }
});
```

### 3.5 Timeout Configuration

```typescript
// Environment variables
REQUEST_TIMEOUT_MS=30000           # API request timeout (30s)
WORKER_TIMEOUT_MS=180000           # Worker job timeout (3min)
REDIS_COMMAND_TIMEOUT_MS=5000      # Redis operation timeout
S3_UPLOAD_TIMEOUT_MS=300000        # S3 upload timeout (5min)
PRESIGNED_URL_EXPIRY_SEC=86400     # 24 hours
JOB_RESULT_TTL_SEC=86400           # Keep job results for 24h
POLL_INTERVAL_MS=5000              # Client poll interval
```

## 4. Proxy Configuration

### 4.1 Cloudflare Configuration

```nginx
# Cloudflare Page Rule:  downloads.yourdomain.com/*

# Option 1: Via Cloudflare Dashboard
- Cache Level:  Bypass
- Security Level: Medium
- Browser Integrity Check: On

# Option 2: Via cloudflare-workers (for advanced control)
# cloudflare-worker.js
addEventListener('fetch', event => {
  event.respondWith(handleRequest(event.request))
})

async function handleRequest(request) {
  const url = new URL(request.url)

  // Short timeout for API requests (initiate, status)
  if (url.pathname. startsWith('/v1/download/')) {
    return fetch(request, {
      cf: {
        timeout: 30, // 30 seconds max
        cacheTtl: 0,  // Don't cache
      }
    })
  }

  // Direct passthrough for S3 presigned URLs
  if (url. hostname. includes('s3') || url.hostname.includes('rustfs')) {
    return fetch(request)
  }

  return fetch(request)
}
```

### 4.2 nginx Configuration

```nginx
# /etc/nginx/sites-available/download-service

upstream api_backend {
    least_conn;
    server api-1: 3000 max_fails=3 fail_timeout=30s;
    server api-2:3000 max_fails=3 fail_timeout=30s;
    server api-3:3000 max_fails=3 fail_timeout=30s;

    keepalive 32;
}

upstream worker_backend {
    server worker-1:3001;
    server worker-2:3001;
    server worker-3:3001;
}

# Rate limiting
limit_req_zone $binary_remote_addr zone=api_limit: 10m rate=10r/s;
limit_req_zone $binary_remote_addr zone=status_limit:10m rate=100r/s;

server {
    listen 80;
    server_name api.yourdomain.com;

    # API endpoints (short timeout)
    location /v1/download/initiate {
        limit_req zone=api_limit burst=20 nodelay;

        proxy_pass http://api_backend;
        proxy_http_version 1.1;

        # Short timeouts for async endpoints
        proxy_connect_timeout 10s;
        proxy_send_timeout 30s;
        proxy_read_timeout 30s;

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header Connection "";

        # Disable buffering for faster response
        proxy_buffering off;
    }

    location /v1/download/status {
        limit_req zone=status_limit burst=50 nodelay;

        proxy_pass http://api_backend;
        proxy_http_version 1.1;

        # Very short timeout for status checks
        proxy_connect_timeout 5s;
        proxy_send_timeout 10s;
        proxy_read_timeout 10s;

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header Connection "";

        # Cache status responses briefly
        proxy_cache status_cache;
        proxy_cache_valid 200 2s;
        proxy_cache_key "$request_uri|$http_authorization";
    }

    location /v1/download/cancel {
        proxy_pass http://api_backend;
        proxy_http_version 1.1;

        proxy_connect_timeout 5s;
        proxy_send_timeout 15s;
        proxy_read_timeout 15s;

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
    }

    # Health check
    location /health {
        proxy_pass http://api_backend;
        proxy_connect_timeout 2s;
        proxy_read_timeout 5s;
        access_log off;
    }
}

# S3/RustFS proxy (optional, for internal routing)
server {
    listen 80;
    server_name storage.yourdomain.com;

    location / {
        proxy_pass http://rustfs: 9000;

        # Long timeout for actual file downloads
        proxy_connect_timeout 10s;
        proxy_send_timeout 300s;
        proxy_read_timeout 300s;

        # Enable buffering for file downloads
        proxy_buffering on;
        proxy_buffer_size 128k;
        proxy_buffers 8 128k;
        proxy_busy_buffers_size 256k;

        # Large body size for uploads
        client_max_body_size 500M;
    }
}
```

### 4.3 Docker Compose nginx Integration

Update your `docker/compose.prod.yml`:

```yaml
nginx:
  image: nginx:alpine
  ports:
    - "80:80"
    - "443:443"
  volumes:
    - ../nginx/nginx.prod.conf:/etc/nginx/nginx.conf:ro
    - ../nginx/conf.d:/etc/nginx/conf.d:ro
  depends_on:
    delineate-prod-app:
      condition: service_healthy
  networks:
    - prodnet
  deploy:
    resources:
      limits:
        memory: 512M
```

## 5. Frontend Integration (React/Next.js)

### 5.1 React Hook for Download Management

```typescript
// hooks/useDownload.ts
import { useState, useEffect, useCallback, useRef } from "react";

interface DownloadJob {
  jobId: string;
  status: "pending" | "processing" | "completed" | "failed" | "cancelled";
  progress: number;
  downloadUrl?: string;
  error?: string;
  metadata: {
    fileName: string;
    fileSize: number;
  };
}

interface UseDownloadReturn {
  job: DownloadJob | null;
  isLoading: boolean;
  error: string | null;
  initiateDownload: (fileId: number) => Promise<void>;
  cancelDownload: () => Promise<void>;
  retry: () => Promise<void>;
}

export function useDownload(
  fileId?: number,
  options?: {
    pollInterval?: number;
    onComplete?: (downloadUrl: string) => void;
    onError?: (error: string) => void;
    autoDownload?: boolean;
  },
): UseDownloadReturn {
  const [job, setJob] = useState<DownloadJob | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pollIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  const pollInterval = options?.pollInterval || 5000;

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (pollIntervalRef.current) {
        clearInterval(pollIntervalRef.current);
      }
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, []);

  // Poll for job status
  const pollStatus = useCallback(
    async (jobId: string) => {
      try {
        abortControllerRef.current = new AbortController();

        const response = await fetch(`/v1/download/status/${jobId}`, {
          signal: abortControllerRef.current.signal,
        });

        if (!response.ok) {
          throw new Error(`Status check failed: ${response.status}`);
        }

        const updatedJob: DownloadJob = await response.json();
        setJob(updatedJob);

        // Stop polling if job is terminal
        if (["completed", "failed", "cancelled"].includes(updatedJob.status)) {
          if (pollIntervalRef.current) {
            clearInterval(pollIntervalRef.current);
            pollIntervalRef.current = null;
          }

          if (updatedJob.status === "completed") {
            options?.onComplete?.(updatedJob.downloadUrl!);

            // Auto-download if enabled
            if (options?.autoDownload && updatedJob.downloadUrl) {
              window.location.href = updatedJob.downloadUrl;
            }
          } else if (updatedJob.status === "failed") {
            const errorMsg = updatedJob.error || "Download failed";
            setError(errorMsg);
            options?.onError?.(errorMsg);
          }
        }
      } catch (err: any) {
        if (err.name !== "AbortError") {
          console.error("Poll error:", err);
          // Don't stop polling on transient errors
        }
      }
    },
    [options],
  );

  // Initiate download
  const initiateDownload = useCallback(
    async (targetFileId: number) => {
      setIsLoading(true);
      setError(null);

      try {
        const response = await fetch("/v1/download/initiate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ file_id: targetFileId }),
        });

        if (!response.ok) {
          throw new Error(`Failed to initiate download: ${response.status}`);
        }

        const newJob: DownloadJob = await response.json();
        setJob(newJob);

        // Start polling
        pollIntervalRef.current = setInterval(() => {
          pollStatus(newJob.jobId);
        }, pollInterval);

        // Immediate first poll
        pollStatus(newJob.jobId);
      } catch (err: any) {
        const errorMsg = err.message || "Failed to start download";
        setError(errorMsg);
        options?.onError?.(errorMsg);
      } finally {
        setIsLoading(false);
      }
    },
    [pollStatus, pollInterval, options],
  );

  // Cancel download
  const cancelDownload = useCallback(async () => {
    if (!job) return;

    try {
      await fetch(`/v1/download/cancel/${job.jobId}`, {
        method: "DELETE",
      });

      if (pollIntervalRef.current) {
        clearInterval(pollIntervalRef.current);
        pollIntervalRef.current = null;
      }

      setJob({ ...job, status: "cancelled" });
    } catch (err: any) {
      console.error("Cancel error:", err);
    }
  }, [job]);

  // Retry failed download
  const retry = useCallback(async () => {
    if (job && fileId) {
      await initiateDownload(fileId);
    }
  }, [job, fileId, initiateDownload]);

  return {
    job,
    isLoading,
    error,
    initiateDownload,
    cancelDownload,
    retry,
  };
}
```

### 5.2 Download UI Component

```typescript
// components/DownloadButton.tsx
import React from 'react';
import { useDownload } from '../hooks/useDownload';

interface DownloadButtonProps {
  fileId: number;
  fileName: string;
}

export function DownloadButton({ fileId, fileName }: DownloadButtonProps) {
  const { job, isLoading, error, initiateDownload, cancelDownload, retry } = useDownload(
    fileId,
    {
      pollInterval: 5000,
      autoDownload: true,
      onComplete: (url) => {
        console.log('Download ready:', url);
        // Optional: Show toast notification
      },
      onError:  (err) => {
        console.error('Download failed:', err);
        // Optional:  Show error toast
      },
    }
  );

  const handleClick = () => {
    if (!job) {
      initiateDownload(fileId);
    } else if (job.status === 'completed' && job.downloadUrl) {
      window.location.href = job. downloadUrl;
    }
  };

  // Render different states
  if (error) {
    return (
      <div className="download-error">
        <p className="error-message">❌ {error}</p>
        <button onClick={retry} className="btn-retry">
          Retry Download
        </button>
      </div>
    );
  }

  if (job?.status === 'cancelled') {
    return (
      <div className="download-cancelled">
        <p>Download cancelled</p>
        <button onClick={() => initiateDownload(fileId)} className="btn-restart">
          Start Again
        </button>
      </div>
    );
  }

  if (job?.status === 'completed') {
    return (
      <div className="download-complete">
        <p className="success-message">✅ Ready to download! </p>
        <a
          href={job.downloadUrl}
          download={fileName}
          className="btn-download"
        >
          Download {fileName}
        </a>
        <p className="expiry-notice">
          Link expires in 24 hours
        </p>
      </div>
    );
  }

  if (job && ['pending', 'processing'].includes(job.status)) {
    return (
      <div className="download-progress">
        <div className="progress-bar">
          <div
            className="progress-fill"
            style={{ width: `${job.progress}%` }}
          />
        </div>
        <p className="progress-text">
          {job.status === 'pending' ?  'Queued.. .' : `Processing ${job.progress}%`}
        </p>
        <p className="file-info">
          {fileName} ({formatFileSize(job.metadata.fileSize)})
        </p>
        <button onClick={cancelDownload} className="btn-cancel">
          Cancel
        </button>
      </div>
    );
  }

  return (
    <button
      onClick={handleClick}
      disabled={isLoading}
      className="btn-primary"
    >
      {isLoading ? 'Starting...' : `Download ${fileName}`}
    </button>
  );
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
```

### 5.3 Download Manager Component (Multiple Downloads)

```typescript
// components/DownloadManager.tsx
import React, { useEffect, useState } from 'react';

interface DownloadJob {
  jobId: string;
  status: string;
  progress: number;
  fileId:  number;
  metadata: {
    fileName: string;
  };
}

export function DownloadManager() {
  const [jobs, setJobs] = useState<DownloadJob[]>([]);
  const [filter, setFilter] = useState<'all' | 'active' | 'completed'>('active');

  useEffect(() => {
    fetchJobs();
    const interval = setInterval(fetchJobs, 10000); // Refresh every 10s
    return () => clearInterval(interval);
  }, [filter]);

  const fetchJobs = async () => {
    try {
      const statusFilter = filter === 'active' ?  'pending,processing' : filter === 'completed' ? 'completed' : '';
      const response = await fetch(`/v1/download/list?status=${statusFilter}`);
      const data = await response.json();
      setJobs(data. jobs);
    } catch (err) {
      console.error('Failed to fetch jobs:', err);
    }
  };

  return (
    <div className="download-manager">
      <h2>Downloads</h2>

      <div className="filter-tabs">
        <button onClick={() => setFilter('active')} className={filter === 'active' ? 'active' :  ''}>
          Active ({jobs. filter(j => ['pending', 'processing'].includes(j.status)).length})
        </button>
        <button onClick={() => setFilter('completed')} className={filter === 'completed' ? 'active' : ''}>
          Completed
        </button>
        <button onClick={() => setFilter('all')} className={filter === 'all' ? 'active' : ''}>
          All
        </button>
      </div>

      <div className="job-list">
        {jobs. map((job) => (
          <DownloadJobCard key={job.jobId} job={job} onUpdate={fetchJobs} />
        ))}
        {jobs.length === 0 && (
          <p className="empty-state">No downloads {filter !== 'all' && `(${filter})`}</p>
        )}
      </div>
    </div>
  );
}
```

### 5.4 Next.js API Route (Optional Server-Side)

```typescript
// app/api/download/route.ts (Next.js 13+ App Router)
import { NextRequest, NextResponse } from "next/server";

export async function POST(request: NextRequest) {
  try {
    const { file_id } = await request.json();

    // Forward to backend API
    const response = await fetch(
      `${process.env.BACKEND_URL}/v1/download/initiate`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // Forward auth headers if needed
          ...(request.headers.get("authorization") && {
            Authorization: request.headers.get("authorization")!,
          }),
        },
        body: JSON.stringify({ file_id }),
      },
    );

    const data = await response.json();

    return NextResponse.json(data, { status: response.status });
  } catch (error) {
    return NextResponse.json(
      { error: "Failed to initiate download" },
      { status: 500 },
    );
  }
}
```

## 6. Additional Considerations

### 6.1 Handling Browser Close

**Problem:** User closes browser mid-download

**Solution:** Job continues processing server-side

- Jobs tracked in Redis persist across browser sessions
- User can retrieve job status later using the `jobId` (stored in localStorage or user's account)
- Frontend can check for "orphaned" jobs on page load

```typescript
// Store jobId in localStorage
const initiateDownload = async (fileId: number) => {
  const job = await api.initiateDownload(fileId);

  // Save to localStorage
  const activeJobs = JSON.parse(
    localStorage.getItem("activeDownloads") || "[]",
  );
  activeJobs.push({ jobId: job.jobId, fileId, timestamp: Date.now() });
  localStorage.setItem("activeDownloads", JSON.stringify(activeJobs));
};

// On app load, check for active jobs
useEffect(() => {
  const activeJobs = JSON.parse(
    localStorage.getItem("activeDownloads") || "[]",
  );
  activeJobs.forEach(({ jobId }) => {
    checkJobStatus(jobId); // Resume polling if still active
  });
}, []);
```

### 6.2 Concurrent Downloads Per User

**Strategy:** Rate limiting + quota system

```typescript
// Middleware to enforce concurrent download limits
app.post("/v1/download/initiate", async (req, res) => {
  const userId = req.user.id;

  // Check active jobs for this user
  const activeJobIds = await redis.smembers(`user:${userId}:jobs`);
  const activeJobs = await Promise.all(activeJobIds.map((id) => getJob(id)));

  const processingCount = activeJobs.filter((j) =>
    ["pending", "processing"].includes(j.status),
  ).length;

  // Enforce limit based on user tier
  const maxConcurrent = req.user.tier === "premium" ? 10 : 3;

  if (processingCount >= maxConcurrent) {
    return res.status(429).json({
      error: "Too many concurrent downloads",
      max_concurrent: maxConcurrent,
      active_count: processingCount,
      retry_after: 30,
    });
  }

  // Proceed with job creation
  const job = await createJob(req.body.file_id, userId);
  res.status(201).json(job);
});
```

### 6.3 Cost Analysis

**Estimated Monthly Costs (1M downloads/month):**

| Service                    | Usage                         | Cost                 |
| -------------------------- | ----------------------------- | -------------------- |
| **Redis (Upstash/Render)** | 10GB storage, 50M commands    | $20-40               |
| **S3/RustFS Storage**      | 500GB temp storage (24h TTL)  | $12-15               |
| **S3 Data Transfer**       | 1TB egress (direct downloads) | $90                  |
| **Compute (Workers)**      | 10 workers @ 2GB RAM          | $50-100              |
| **API Servers**            | 3 instances @ 1GB RAM         | $30-60               |
| **Total**                  |                               | **~$200-$300/month** |

**Cost Optimizations:**

1. Use presigned URLs for direct S3 downloads (saves API bandwidth)
2. Set aggressive S3 lifecycle policies (delete after 24h)
3. Cache status checks in CDN (reduce Redis load)
4. Auto-scale workers based on queue depth

### 6.4 Monitoring & Observability

```typescript
// Key metrics to track
const metrics = {
  // Queue metrics
  'queue. jobs. pending': () => downloadQueue.getWaitingCount(),
  'queue.jobs.active': () => downloadQueue.getActiveCount(),
  'queue.jobs.completed': () => downloadQueue.getCompletedCount(),
  'queue.jobs.failed': () => downloadQueue.getFailedCount(),

  // Performance metrics
  'download.duration. avg': () => /* Calculate average job duration */,
  'download. duration.p95': () => /* 95th percentile */,
  'download.success_rate': () => /* Completed / Total */,

  // User experience metrics
  'poll.requests.per_job': () => /* Average status checks per job */,
  'download.cancellation_rate': () => /* Cancelled / Total */,

  // Resource metrics
  'worker.utilization': () => /* Active jobs / Total workers */,
  'redis.memory_used': () => /* Redis memory usage */,
  's3.storage_size': () => /* Total temp storage size */,
};

// Export to monitoring service (Datadog, Prometheus, etc.)
setInterval(() => {
  Object.entries(metrics).forEach(([name, fn]) => {
    const value = fn();
    console.log(`metric:${name}:${value}`);
    // Send to your monitoring service
  });
}, 60000); // Every minute
```

## 7. Implementation Roadmap

### Phase 1: MVP (Week 1-2)

- ✅ Set up Redis + BullMQ
- ✅ Implement `/initiate` and `/status` endpoints
- ✅ Basic worker with mocked processing
- ✅ React hook + basic UI component
- ✅ nginx reverse proxy config

### Phase 2: Production Ready (Week 3-4)

- ✅ S3/RustFS integration with presigned URLs
- ✅ Error handling + retry logic
- ✅ Rate limiting + concurrent job limits
- ✅ Monitoring + alerting
- ✅ Load testing (handle 100 concurrent downloads)

### Phase 3: Enhancements (Week 5+)

- ✅ User dashboard for download history
- ✅ Webhook support (for server-to-server integrations)
- ✅ Priority queue (premium users)
- ✅ Download resume support (partial downloads)
- ✅ Multi-region workers for global performance

## 8. Testing Strategy

```bash
# Load test with 100 concurrent requests
artillery quick --count 100 -n 1 \
  --method POST \
  --data '{"file_id": 70000}' \
  http://localhost:3000/v1/download/initiate

# Simulate proxy timeout scenarios
curl -X POST http://localhost:3000/v1/download/initiate \
  --max-time 10 \  # Force timeout after 10s
  -H "Content-Type: application/json" \
  -d '{"file_id": 70000}'

# Test polling behavior
for i in {1..20}; do
  curl http://localhost:3000/v1/download/status/$JOB_ID
  sleep 5
done

# Test cancellation
curl -X DELETE http://localhost:3000/v1/download/cancel/$JOB_ID
```

## 9. Security Considerations

1. **Presigned URL Security:**
   - Short expiry (24 hours)
   - IP-based restrictions (optional)
   - One-time download tokens (advanced)

2. **Rate Limiting:**
   - Per-user download quotas
   - IP-based rate limiting for anonymous users
   - CAPTCHA for suspected abuse

3. **Job Authorization:**
   - Verify user owns the jobId before returning status
   - Include HMAC signature in jobId to prevent enumeration

```typescript
// Verify job ownership
app.get("/v1/download/status/: jobId", authenticateUser, async (req, res) => {
  const job = await getJob(req.params.jobId);

  if (job.userId !== req.user.id) {
    return res.status(403).json({ error: "Forbidden" });
  }

  res.json(job);
});
```

## 10. Conclusion

This hybrid polling architecture provides:

- ✅ **Scalability:** Handle 1000+ concurrent downloads
- ✅ **Reliability:** Survives proxy timeouts and user disconnects
- ✅ **UX:** Real-time progress updates without blocking
- ✅ **Cost-Efficiency:** ~$200-300/month for 1M downloads
- ✅ **Simplicity:** No WebSocket infrastructure needed
- ✅ **CDN-Friendly:** Works behind Cloudflare, nginx, etc.

**Key Takeaways:**

1. Never block HTTP connections for long-running operations
2. Use background jobs + polling for async processing
3. Offload bandwidth to S3 with presigned URLs
4. Monitor queue depth and worker utilization
5. Implement graceful degradation and retry logic

---

**Next Steps:**

1. Review this architecture with your team
2. Set up Redis + BullMQ locally
3. Implement the `/initiate` endpoint
4. Build the React hook
5. Deploy to staging with nginx proxy
6. Load test with production-like delays

Questions? Let's discuss implementation details! 🚀
