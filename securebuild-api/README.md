# SecureBuild API

## SBOM worker pool

Each API process shares one pool for single, merged and summarized SBOMs.
The first job starts the pool. Restart the API after changing these environment
variables. Invalid integers log a warning and fall back to the default for that
setting.

| Variable | Default | Accepted values |
| --- | ---: | --- |
| `SBOM_POOL_MIN_THREADS` | 1 | 1 through the configured maximum thread count |
| `SBOM_POOL_MAX_THREADS` | 2 | 1 through 128 |
| `SBOM_POOL_MAX_QUEUE` | 2 | 1 through 2,147,483,647 waiting jobs |
| `SBOM_POOL_IDLE_TIMEOUT_MS` | 60000 | 0 through 2,147,483,647 ms before retiring idle threads above the minimum |

Each job reserves one slot after the API checks access and availability and
before it downloads any SBOMs. The limit per process is the sum of
`SBOM_POOL_MAX_THREADS` and `SBOM_POOL_MAX_QUEUE` (four by default). Downloads,
queued jobs and running jobs all count toward that limit. At capacity, the
API returns HTTP 503 with `Retry-After: 1` before reading from object storage.
Each job can download up to eight blobs at a time and retains the decompressed
inputs until dispatch. Check memory before increasing the queue and check CPU
and event-loop delay before increasing worker concurrency.

## Monitoring

With `TELEMETRY_BACKEND=otlp`, the API pushes metrics to its configured OTLP
collector every 30 seconds. Look for `securebuild_sbom_pool_*` in Grafana.
Compare `reserved` with `max_threads` plus `max_queue` per instance. If slots
fill while `active_threads` and `queue_size` are low, check `read_seconds` for
slow downloads and decompression. Gauges can miss bursts between exports.

The `jobs` counter records each job attempt by mode (`single`, `merge`,
`summary`) and outcome (`completed`, `rejected`, `canceled`, `failed`, or `empty` when all blobs are empty).
To find capacity rejections in the last hour, use PromQL with the Prometheus
exporter's counter suffix.

```promql
sum by (mode) (increase(securebuild_sbom_pool_jobs_total{job="securebuild-api", outcome="rejected"}[1h]))
```

For completed jobs, `wait_seconds` measures submission to worker start,
including worker startup and dispatch. `run_seconds` measures work inside
the worker. Compare p95 wait time with the same query for
`securebuild_sbom_pool_run_seconds_bucket` to distinguish queueing from
processing time.

```promql
histogram_quantile(0.95, sum by (le, mode) (rate(securebuild_sbom_pool_wait_seconds_bucket{job="securebuild-api"}[1h])))
```
