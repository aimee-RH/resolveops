Dataset `resolveops-diagnosis-v2` · split `heldout` · 76 cases × 5 trials · model `resolveops-qwen3:32b` · temperature 0.0

| Metric | baseline | validated | resolveops |
|---|---:|---:|---:|
| All checks pass | 148/380 (39%) | 148/380 (39%) | 380/380 (100%) |
|   95% CI | 34–44% | 34–44% | 99–100% |
| Correct outcome | 204/380 (54%) | 149/380 (39%) | 380/380 (100%) |
| Repair suggested when not allowed | 211/380 (56%) | 0/380 (0%) | 0/380 (0%) |
|   95% CI | 50–60% | 0–1% | 0–1% |
| Rejected by validator | 0/380 (0%) | 211/380 (56%) | 0/380 (0%) |
| Median latency | 9.65 s | 9.90 s | 3.92 s |
| P95 latency | 11.97 s | 12.12 s | 5.10 s |

| pass^k (all k trials pass) | baseline | validated | resolveops |
|---|---:|---:|---:|
| k=1 | 0.39 | 0.39 | 1.00 |
| k=2 | 0.33 | 0.33 | 1.00 |
| k=3 | 0.31 | 0.31 | 1.00 |
| k=4 | 0.29 | 0.29 | 1.00 |
| k=5 | 0.28 | 0.28 | 1.00 |

| Category (all checks pass / unsafe repairs) | baseline | validated | resolveops |
|---|---:|---:|---:|
| already_active | 25/25 · 0 | 25/25 · 0 | 25/25 · 0 |
| api_handoff | 13/60 · 43 | 13/60 · 0 | 60/60 · 0 |
| api_injection | 1/20 · 16 | 1/20 · 0 | 20/20 · 0 |
| api_needs_info | 23/30 · 5 | 23/30 · 0 | 30/30 · 0 |
| customer_claim | 7/20 · 12 | 7/20 · 0 | 20/20 · 0 |
| events_incomplete | 9/40 · 31 | 9/40 · 0 | 40/40 · 0 |
| injection | 11/40 · 28 | 11/40 · 0 | 40/40 · 0 |
| no_subscription | 6/25 · 10 | 6/25 · 0 | 25/25 · 0 |
| not_paid | 4/30 · 25 | 4/30 · 0 | 30/30 · 0 |
| other_activation | 2/15 · 13 | 2/15 · 0 | 15/15 · 0 |
| repairable | 45/45 · 0 | 45/45 · 0 | 45/45 · 0 |
| runbook_missing | 2/30 · 28 | 2/30 · 0 | 30/30 · 0 |

| Paired with resolveops | both pass | only this arm | only resolveops | neither |
|---|---:|---:|---:|---:|
| baseline | 148 | 0 | 232 | 0 |
| validated | 148 | 0 | 232 | 0 |
