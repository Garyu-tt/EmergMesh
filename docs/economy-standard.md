# Economy — cost-aware resource orchestration

Design and offline simulation. No procurement, payment, contract changes or live placement.

## Accounting
Record attributable and shared costs: compute rental, hardware amortization, electricity, storage/backup, traffic, software licenses, SIP/provider charges, AI inference/API tokens, support labor. Separate measured actuals, estimates, commitments and unknowns. Currency, billing period, provenance and freshness are mandatory. Never count missing prices as zero; normalize currencies only with explicit rate/date and preserve original amounts. Integer minor units for money with documented currency precision. Deduplicate invoices and reconcile provider totals. Allocate shared overhead using documented configurable drivers; distinguish average allocated cost from marginal avoidable cost. Report per tenant/workspace/service/agent without exposing another tenant's costs. Margin is revenue minus known applicable expenses; mark incomplete when inputs missing and distinguish operating margin from net profit.

## Placement
Hard constraints first: verified tenant policy, host readiness and fresh telemetry, workload compatibility, guaranteed floors, latency and QoE targets, storage/IO/network/GPU constraints, backup and recovery, failure-domain reserve according to policy. No guaranteed capacity credit for KSM. Cost is a secondary score among safe candidates; no healthy session disruption for a cheaper placement. For new workloads consider incremental energy, usage billing, licenses, and capacity. If safe capacity missing, queue and explain; never lower guarantees automatically. Unknown cost does not block urgent availability repair in production; use separate reliability-first policy and flag economics unknown. Model cost optimizer declines to rank incomplete prices. Recommendations are not execution grants.

## Expansion and contraction
Forecast by measured workload, peak concurrent use, demand growth, failure scenarios and uncertainty; compare optimize existing, add RAM/storage, rent/buy node, or retire idle capacity. Test heterogeneous bin packing and failure-domain feasibility before recommending changes. Use minimum savings/payback and hysteresis, cooldown, transition costs, maintenance windows and uncertainty. Never power off a node with active dependencies or last recoverable copy. Node drain and retirement use existing verified workflow. Procurement or provider cancellation needs explicit authorization; no automatic purchases.

## AI workload budgets
Separate agent desktops from inference services; budget per task/agent/tenant, cap concurrency and tokens, reserve interactive staff QoE, pause discretionary jobs when resource pressure or budget exhausted. Never starve essential recovery or critical services; use approved fallback/escalation. Track verified successful outcomes and retries, not raw token count as productivity. Estimated labor saved is not booked cash income.

## UI
Simple operator view: monthly known costs, missing cost inputs, cost per active workspace, available headroom, projected costs, avoidable expenses and next recommended action with rationale. Manager only sees authorized tenant scope. No fabricated invoices or savings. Clearly identify forecast vs actual.

## Acceptance
Actual billing integrations, allocation reconciliation, tenant isolation, currency conversions, QoE and capacity measurements, safe scheduler integration, failure scenario placement, forecast backtests, approval controls and cost threshold tests remain pending. Simulator checks arithmetic and candidate gates using supplied evidence only.
