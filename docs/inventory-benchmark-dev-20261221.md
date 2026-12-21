# Dev inventory benchmark, 2026-12-21

Catalog image: `dev-inventory-opt-20261221`, derived from the previously deployed image with the local inventory service change. This image is not built from a committed source revision.

The k6 job ran inside the EKS cluster against catalog-service with a target ramp up to 50 iterations/s. Each successful iteration reserves and releases one ticket from a dedicated fixture. The updated script sends the reservation ID when releasing; therefore this is not an identical workload to the earlier run.

| Metric | Before, user-reported | After |
| --- | ---: | ---: |
| Reserve p95 | 18.13 s | 4.93 s |
| Reserve p99 | 20.04 s | 6.53 s |
| Completed iterations | 1,200 | 2,489 |
| Dropped iterations | 2,999 | 1,710 |
| HTTP failure rate | 0% | 0% |

The updated job failed its thresholds: p95 must be below 400 ms, p99 below 750 ms, and dropped iterations must be zero. Teardown completed without reporting inventory drift. This reserve/release test does not establish that overselling is impossible; a separate contention test is required.

During the run, catalog HPA increased the deployment from two to four replicas. Pod count and release behavior differ between runs, so the result cannot isolate the effect of the code change. Further measurements of Atlas resource usage, MongoDB operation latency and connection pool waits are needed before identifying the remaining bottleneck.

## Subsequent user-reported run

The subsequent run reported reserve p95 of 3.78 s, p99 of 5.62 s, 2,911 completed iterations, 1,288 dropped iterations and 0% HTTP failures. All 8,733 checks passed, but the latency and dropped-iteration thresholds failed. These numbers do not establish oversell safety or sustained capacity at the target rate.
