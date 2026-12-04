# Universal UX contract — employee, manager, operator

Status: proposed design, not implemented UI. Applies to every EmergMesh module and future adapter.
Goal: users can complete routine work without technical knowledge or administrator intervention.

## Shared design system
- Use a single component library and design tokens, consistent spacing, typography, icons with text labels, responsive layouts, light/dark themes and localization.
- WCAG 2.2 AA as acceptance target; keyboard operation, visible focus, screen-reader labels, adequate contrast; do not rely on color alone. No hidden essential actions in hover-only menus.
- Progressive disclosure: show the next useful action and state first, details on demand. No internal IDs, IPs, API errors, or stack traces in ordinary employee views.
- One primary action per context. Use clear verbs, confirmations for destructive actions, prevent double submissions, show pending/verified/failed outcomes separately. Never promise a successful action before authoritative readback.
- Tables: readable labels, search, useful default filters, role-scoped columns, meaningful status, empty and stale states, expandable detail. Never use client-side hiding as authorization. Default sort by relevance; expose pagination and accessible mobile alternatives.
- Dashboards: role-scoped, no unnecessary metrics. Operator can drill from a symptom to the affected graph path, evidence, dependencies and allowed actions; graph is not mandatory for routine operations.
- Errors: explain what happened, whether user action is required, next safe action and incident reference. Avoid blaming users. Do not retry destructive operations blindly.
- All interface variants share authoritative policy, server-side authorization and audit.

## Employee landing
My workspace: connect (primary), current status, start/shutdown/restart, help. If multiple assigned workspaces, select by friendly name.
Connection and power are independent channels. Power request goes via authenticated broker or scoped Local Core endpoint to the authoritative hypervisor adapter, never directly from employee to hypervisor API.
Normal shutdown/restart uses guest ACPI/agent when available, with bounded timeout and clear outcome. Force restart is separate, confirmed, and never an automatic fallback. User may lose unsaved work. Permit only explicitly assigned workspace and allowed capabilities; scoped to tenant. No platform admin privileges. Backend checks current placement/epoch, exclusive ownership, maintenance, storage and boot guard; movable workspace requires current grant to start/restart. Serialize requests, deduplicate by operation ID, limit disruptive actions (60 seconds is a simulator default, configurable), persist operation state and audit. Revalidate at execution, read back authoritative VM state, distinguish timeout/unknown from failure. Reconcile before retry. UI remains usable if guest is hung, provided independent control path is healthy.
Help: guided troubleshooting for audio, connection, apps, slow desktop; privacy-safe diagnostics, optional screenshot consent, incident reference; human escalation only when automation cannot safely resolve the issue. No unapproved access or arbitrary fixes.

## Manager landing
Employees, workspace availability, incidents, assigned resources, onboarding/offboarding as granted. No infrastructure access by job title alone; no cross-tenant information. No employee screen surveillance by default.

## Operator landing
Exceptions first: affected users, impact, probable cause with evidence, safe next step. Search by employee/workspace/service; graph and detailed telemetry on demand. Node enrollment, drain, resources, recovery and policies use explicit preview/dry-run and scoped approvals. Local offline control is available only within verified ownership and authorization boundaries.

## Acceptance examples
New user can locate and connect to their workspace without documentation; reboot only own assigned machine; understand a blocked action and follow a safe recovery path. Keyboard and mobile flows, localization and accessibility reviewed. Fault injection: hanging guest, stale status, duplicate clicks, partition, lost responses, permissions revoked while request queued. No real power command is sent by the simulation. UI implementation and usability testing are pending.
