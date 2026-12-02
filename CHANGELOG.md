# Changelog

All notable changes to this project will be documented here.

The latest stable release is `v0.18.0`. Changes that have not yet been released are grouped under `Unreleased`.

## 0.18.0 - 2026-12-02

- Dashboard: remove the misleading Market and Contributions split from What moved. It derived contributions from changes in integration-reported book cost, which is not cash contributed and counted entries without a book cost as zero, producing large phantom contributions and offsetting market losses. Property movers keep their explanatory notes.
- No database migration or configuration change is required.

## 0.17.0 - 2026-12-01

- Redesign the whole interface on a new design system: calmer dark surfaces with hairline borders, one teal accent for actions, self-hosted Inter and Inter Tight fonts with tabular figures, a slimmer navigation bar, a brief launch splash in place of the boot animation, and restyled modals, flyouts, forms and toasts.
- Dashboard: lead with net worth and a new net worth chart on a fitted scale, add Allocation, What moved and compact FIRE panels, and show holdings as collapsible groups with archive moved into a ⋯ menu and a loan-to-value bar for property.
- History and Calendar: titles state the period's finding, History gains a single data table and a fitted chart with high and low marked, and Calendar shades days by size of move, shows the change since the last snapshot after a gap, and opens a day detail panel.
- Forecast and FIRE Tracker: titles state the projected result; Forecast adds an assumptions panel, a target marker, an unsaved monthly-contribution what-if and a year-by-year table; FIRE adds a category-split progress bar, the target shown as a worked sum, and unsaved withdrawal-rate and property what-ifs.
- Budget: the title states the unallocated amount, the flow sits beside a ranked breakdown with breadcrumb drill-down, unallocated income gets an "Assign to savings" action, and the plan becomes collapsible groups with actions in ⋯ menus.
- Settings: add a section list with status and a "Find a setting" filter, one consistent row layout, an assets list with actions in ⋯ menus, and an About section linking to the restyled Application page.
- New installations get colour-blind-checked default category colours; colours already saved are unchanged. The public demo now uses the same palette, which also corrects swapped Investments and Cash colours.
- Fix two date-dependent demo tests that failed when run on the first of the month or in December.
- No database migration or configuration change is required.

## 0.16.0 - 2026-10-23

- Add a red Mortgage value line alongside property value and equity on the Dashboard Properties chart.
- Include outstanding mortgage balances in chart legends, tooltips, and the accessible trend data table, with regression coverage for repayments and fully paid mortgages.
- No database migration or configuration change is required.

## 0.15.0 - 2026-10-21

- Fix the Dashboard Day total so it matches every other range: dashboard totals, contributors, and cards now use a per-category `Current` snapshot that includes observations made after market close, while the Day chart still ends at market close.
- Keep an already active integration connection `Active` after a successful connection test so scheduled polling and webhook dispatch continue.
- Add regression tests for dashboard current-total parity across periods; no migration or configuration change is required.

## 0.14.0 - 2026-10-13

- Retain each hourly integration poll as its own observation instead of overwriting earlier values from the same day, including when a replaced connection adopts orphaned history.
- Fix the Dashboard Day headline so its net-worth total and change sum the same per-category baselines as the asset cards.
- Fix pension asset creation from the Dashboard and Settings, and send new-entry monetary values to the API as numbers.
- Fix the API runtime image build by installing the current patched `libgssapi-krb5-2` instead of a withdrawn exact Ubuntu package version.
- Refresh the .NET, Node, nginx, and PostgreSQL base images, Vite, SnapTrade.Net, Swashbuckle.AspNetCore, SharpCompress, test dependencies, and GitHub Actions; no migration or configuration change is required.

## 0.13.0 - 2026-09-14

- Add per-connection polling schedules for fixed minute intervals, five-field cron, hourly offsets, hourly on-the-hour, daily, and weekly execution using API-host local time.
- Add the integration schedule migration, backfill existing connections from their saved polling intervals, and expose schedule controls with validation in the API and Integrations page.
- Share the aggregate period selection between Dashboard and History, persist it in browser-local storage, and reload pages when their cached data belongs to a different period.
- Refresh the .NET SDK, Vite, SnapTrade.Net, GitHub Actions, and related test/runtime dependencies, with expanded schedule, shared-period, routing, UI, and demo regression coverage.

## 0.12.0 - 2026-09-10

- Replace the dashboard range controls with Day, Week, Month, 3 Months, Year To Date, and MAX; use available hourly observations for Day and daily aggregation for longer ranges.
- Expand primary asset-card charts across desktop cards and select representative observations without visually joining carried-forward values across longer buckets.
- Chart property value and linked equity as separate lines and surface mortgage-driven equity changes as first-class dashboard growth contributors.
- Make the Dashboard FIRE status snapshot collapsible, defaulting to compact on mobile while preserving the selected state during dashboard refreshes.
- Preserve existing databases and configuration without a migration, with expanded API, UI, responsive, and browser-demo regression coverage.

## 0.11.0 - 2026-09-09

- Keep the public browser demo populated with a rolling 366-day history derived from the current date, including generated rises and falls calibrated to an approximate £400k–£500k net-worth band.
- Rebase only generated demo rows when the date changes, preserving user-added entries, settings, catalogue changes, integrations, and other browser-local demo state across refreshes.
- Refresh cached and active demo views when the date rolls over or the page regains focus or visibility, so dashboard, history, calendar, forecast, FIRE, and budget surfaces continue to show current fictional data.
- Add an accessible collapsible public-demo banner that is expanded by default and stores its preference independently from the Reset demo action.
- Add regression coverage for date-relative fixture generation, manual-entry preservation, value bounds, banner persistence, and responsive layout contracts.

## 0.10.0 - 2026-09-06

- Fix release and container-image publishing after the organization transfer by aligning CI repository guards, GHCR image names, and OCI source metadata with `pe-engineering/wealth-watcher-public`.
- Refresh the GitHub Actions, Pages and CodeQL actions, pinned Docker base-image digests, and PostgreSQL image used by Compose, while retaining signed images with SBOM and provenance metadata.
- Update SnapTrade.Net to `6.0.14` and Vite to `8.2.2`, with the UI lockfile regenerated for the updated dependency graph.
- Add the release upgrade guidance for the new GHCR namespace; no database migration or new application setting is included.

## 0.9.0 - 2026-09-02

- Add an optional, separately deployed provider webhook relay with signed SnapTrade ingress, SQLite retry state, outbound WebSocket delivery, and a provider-handler boundary for future webhook providers.
- Add connection-scoped update modes so each integration uses either scheduled polling or webhook delivery, with provider capability checks and automatic fallback to polling when the relay is disabled through the application.
- Add Integrations controls for relay status, enable/disable, relay-to-API diagnostics, provider-specific setup guidance, and copyable public webhook URLs.
- Publish the API, web, and optional webhook-relay images through the same validated, signed, SBOM-producing release pipeline.
- Add the integration sync-mode and relay-setting database migration, expanded API/relay/UI regression coverage, and browser-demo parity for relay behavior.

## 0.8.0 - 2026-08-18

- Refine Budget flow presentation with compact inline labels, wider Sankey gaps, adaptive dense-list sizing, responsive width limits, and label-safe node placement.
- Add an over-budget alert and only prompt for meaningful unallocated funds when at least 5% of monthly income remains unallocated.
- Replace stacked delete/archive confirmation popups with inline two-step actions and keep the flow readable across desktop, mobile, accessible, legacy, and browser-demo views.
- Fix clipping for Income, Unallocated, and other long labels, including four-digit amounts and 20+ item group drill-downs.

## 0.7.0 - 2026-08-18

- Rebuild Budget as a group-based planner with custom group names and colours, item categories, monthly-equivalent flow drill-down, responsive views, and accessible list output.
- Add version-2 budget persistence with a database migration, legacy-array compatibility, stable item and Forecast asset-link handling, and atomic validation of grouped settings.
- Move application release information to a dedicated Application page with a direct app-bar link, legacy deep-link redirect, and explicit missing-metadata state.
- Update FIRE and Forecast budget calculations and milestone context for grouped budgets, and expand browser-demo, API, UI, routing, and responsive-layout coverage.
- Fix budget flow navigation, mobile colour accents, uncategorised item visibility, built-in Income editing, Forecast typeahead persistence, and responsive editor layout issues.

## 0.6.0 - 2026-08-17

- Add a Dashboard FIRE status summary that keeps selected FIRE assets separate from Holistic Net Worth, shows progress toward the configured target, and provides a context-aware next action.
- Add an optional projected FIRE date from the existing forecast endpoint, with shared FIRE/forecast target calculations and safe handling for disabled, incomplete, stale, or unavailable projections.
- Rebuild Budget as a page-owned planner with income, bills, savings, and spending lines, cadence-aware monthly equivalents, forecast-asset savings links, an interactive flow view, and browser-demo parity.
- Preserve budget line identifiers and asset mappings across edits, assign identifiers to new lines, remove omitted lines, and reject invalid or conflicting settings atomically.
- Refresh the pinned .NET SDK, API/test dependencies, GitHub Actions, and Docker metadata tooling, with expanded API, UI, demo-contract, routing, and responsive-layout regression coverage.

## 0.5.0 - 2026-08-16

- Harden API and browser-demo validation for settings, property values, archived assets, and forecast input and data handling, including safe fallbacks for malformed persisted settings.
- Improve accessibility and resilience across the dashboard, budget, calendar, history, forecast, FIRE, integrations, and asset catalogue with focus-managed modals, chart data alternatives, period controls, stale-response guards, and explicit empty/error states.
- Refine milestone and FIRE/forecast settings input handling and keep disabled milestone presentation hidden.
- Add a Docker-first Getting Started guide and clarify local/trusted-network setup, health checks, backups, and private configuration handling.

## 0.4.0 - 2026-08-15

- Add optional wealth milestones with persisted multi-target settings and dashboard progress states.
- Harden integration boundaries and sanitize provider failure details before they cross API or persistence boundaries.
- Improve UI resilience and safe rendering for persisted settings, forecast validation, dashboard content, budget controls, integrations, and sync audits.
- Improve public-site SEO, social previews, privacy-aware analytics measurement, and Pages artifact validation.
- Pin container base images and runtime dependencies, and publish signed images with SBOM and provenance metadata.

## 0.3.0 - 2026-08-14

- Make the browser-only demo banner and app bar opaque, visible, and consistently layered.
- Improve mobile containment for high-data views and budget controls, with responsive layout regression coverage.
- Publish tagged stable images with a moving `latest` alias for the latest successful release.

## 0.2.0 - 2026-08-13

- Add the browser-only live demo and refreshed responsive public landing page.
- Add standardized loading, empty, and error states across the main application views.
- Add in-app version display, bundled release notes, and an informational update checker.
- Publish versioned API and web images through the public release workflow.

## 0.17.0 - 2026-12-01

- Continue improving public application reliability, accessibility, and release automation.
- Maintain the public release policy, version-aligned UI metadata, release notes, release checks, and application SBOMs; tagged Docker images are published to GHCR while deployment data remains local.
