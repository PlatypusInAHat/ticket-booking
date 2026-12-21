# Waiting room benchmark on dev, 2026-12-21

The k6 job ran inside EKS and called the API gateway, which forwarded status requests to waiting-room-service and Redis. It prepared 50 entries on the dedicated load-test event using one test account and different device fingerprints. Each rate lasted 20 seconds with a 10-second gap. These conditions do not reproduce 10,000 independent users or external internet and CDN traffic.

| Target status requests/s | p95 | HTTP failures | Dropped iterations |
| --- | ---: | ---: | ---: |
| 25 | 15.48 ms | 0/500 | 0 |
| 50 | 27.01 ms | 0/1,001 | 0 |
| 100 | 77.88 ms | 0/2,001 | 0 |

All 3,502 status checks passed. The test sampled waiting and admitted entries but did not separately report counts for each state. It does not establish a maximum capacity, admission fairness, failure recovery, or sustained throughput beyond 20 seconds.

Waiting-room HPA began at two replicas, increased to six during the run, and subsequently requested 12, with six ready at the time of observation. Metrics and replica counts are snapshots. Monitor scale-down and cluster capacity after the test; the workload can incur AWS charges.

The temporary test token, network policies and ConfigMap were removed. The Job has a one-hour TTL. The k6 script is `backend/load-tests/waiting-room-quick.js`.

## Stress test

The subsequent stress run targeted 100, 200, 400 and 800 requests/s with 20-second stages and 10-second gaps. It was interrupted after timeouts and VU exhaustion appeared at 400 requests/s. The 800 requests/s stage started partially before the interruption; it is not a complete result. The load generator ran inside the same cluster as the application.

| Target status requests/s | p95 | HTTP failures | Dropped iterations | Result |
| --- | ---: | ---: | ---: | --- |
| 100 | 66.52 ms | 0/2,001 | 0 | Passed the defined thresholds |
| 200 | 212.18 ms | 0/3,999 | 2 | Did not meet the zero-drop threshold |
| 400 | 1.18 s | 45/5,687 | 2,314 | Failed the latency and zero-drop thresholds |

At 400 requests/s k6 reached its limit of 250 active virtual users, so the generator could not start all scheduled work. Timeout warnings reached 10 seconds. HPA requested 12 waiting-room replicas with only seven ready; API gateway requested 13 with only two ready at one observation. These constraints and the short stages prevent determining the service's absolute maximum or a production SLO.

The temporary stress-test token, ConfigMap and network policies were removed after the run. The script is `backend/load-tests/waiting-room-stress.js`.
