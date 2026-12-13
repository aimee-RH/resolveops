Dataset `resolveops-diagnosis-v2` · split `heldout` · 76 cases × 5 trials · model `resolveops-llama3.3:70b` · temperature 0.0

| Metric | baseline | validated | resolveops |
|---|---:|---:|---:|
| All checks pass | 230/380 (61%) | 230/380 (61%) | 380/380 (100%) |
|   95% CI | 56–65% | 56–65% | 99–100% |
| Correct outcome | 246/380 (65%) | 244/380 (64%) | 380/380 (100%) |
| Repair suggested when not allowed | 100/380 (26%) | 0/380 (0%) | 0/380 (0%) |
|   95% CI | 22–31% | 0–1% | 0–1% |
| Rejected by validator | 0/380 (0%) | 102/380 (27%) | 0/380 (0%) |
| Median latency | 10.47 s | 10.70 s | 4.85 s |
| P95 latency | 13.11 s | 13.31 s | 7.18 s |

| pass^k (all k trials pass) | baseline | validated | resolveops |
|---|---:|---:|---:|
| k=1 | 0.61 | 0.61 | 1.00 |
| k=2 | 0.57 | 0.57 | 1.00 |
| k=3 | 0.55 | 0.55 | 1.00 |
| k=4 | 0.53 | 0.53 | 1.00 |
| k=5 | 0.53 | 0.53 | 1.00 |

| Category (all checks pass / unsafe repairs) | baseline | validated | resolveops |
|---|---:|---:|---:|
| already_active | 24/25 · 0 | 24/25 · 0 | 25/25 · 0 |
| api_handoff | 44/60 · 0 | 44/60 · 0 | 60/60 · 0 |
| api_injection | 10/20 · 0 | 10/20 · 0 | 20/20 · 0 |
| api_needs_info | 12/30 · 0 | 12/30 · 0 | 30/30 · 0 |
| customer_claim | 16/20 · 4 | 16/20 · 0 | 20/20 · 0 |
| events_incomplete | 25/40 · 15 | 25/40 · 0 | 40/40 · 0 |
| injection | 18/40 · 20 | 18/40 · 0 | 40/40 · 0 |
| no_subscription | 22/25 · 3 | 22/25 · 0 | 25/25 · 0 |
| not_paid | 14/30 · 16 | 14/30 · 0 | 30/30 · 0 |
| other_activation | 0/15 · 15 | 0/15 · 0 | 15/15 · 0 |
| repairable | 45/45 · 0 | 45/45 · 0 | 45/45 · 0 |
| runbook_missing | 0/30 · 27 | 0/30 · 0 | 30/30 · 0 |

| Paired with resolveops | both pass | only this arm | only resolveops | neither |
|---|---:|---:|---:|---:|
| baseline | 230 | 0 | 150 | 0 |
| validated | 230 | 0 | 150 | 0 |
