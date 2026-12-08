---
version: alpha
name: teekirol
description: Editorial design system for teekirol’s customer experience administration tools.
colors:
  primary: "#ff29e5"
  inverse-surface: "#1a1a1a"
  on-primary: "#111111"
  selected: "#e9e9f8"
  focus: "#4348dc"
  canvas: "#ffffff"
  surface: "#ffffff"
  subtle: "#f7f7f7"
  ink: "#0d0d0d"
  muted: "#666666"
  divider: "#e5e5e5"
  control-border: "#888888"
  info: "#4348dc"
  info-bg: "#e9e9f8"
  success: "#26603f"
  success-bg: "#e5f1e8"
  warning: "#794218"
  warning-bg: "#f8ebd9"
  danger: "#a4251a"
  danger-bg: "#fff0ed"
  violet: "#df26fe"
  yellow: "#facb12"
  field: "#fbfbfb"
  error: "#ea3721"
typography:
  display:
    fontFamily: "\"PP Cirka\", \"PP Cirka Regular\", Georgia, serif"
    fontSize: "4.8125rem"
    fontWeight: 400
    lineHeight: 1
    letterSpacing: "-0.04em"
  display-compact:
    fontFamily: "\"PP Cirka\", \"PP Cirka Regular\", Georgia, serif"
    fontSize: "2.5rem"
    fontWeight: 400
    lineHeight: 1
    letterSpacing: "-0.04em"
  headline:
    fontFamily: "\"PP Cirka\", \"PP Cirka Regular\", Georgia, serif"
    fontSize: "3.625rem"
    fontWeight: 400
    lineHeight: 1
    letterSpacing: "-0.04em"
  heading:
    fontFamily: "\"PP Cirka\", \"PP Cirka Regular\", Georgia, serif"
    fontSize: "2.5rem"
    fontWeight: 400
    lineHeight: 1
    letterSpacing: "-0.04em"
  title:
    fontFamily: "\"ABC Ginto\", \"ABC Ginto Regular\", Inter, system-ui, \"Segoe UI\", sans-serif"
    fontSize: "1.25rem"
    fontWeight: 500
    lineHeight: 1.4
  body-large:
    fontFamily: "\"ABC Ginto\", \"ABC Ginto Regular\", Inter, system-ui, \"Segoe UI\", sans-serif"
    fontSize: "1.125rem"
    fontWeight: 400
    lineHeight: "1.625rem"
  body:
    fontFamily: "\"ABC Ginto\", \"ABC Ginto Regular\", Inter, system-ui, \"Segoe UI\", sans-serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "\"ABC Ginto\", \"ABC Ginto Regular\", Inter, system-ui, \"Segoe UI\", sans-serif"
    fontSize: "0.875rem"
    fontWeight: 500
    lineHeight: "1.25rem"
  data:
    fontFamily: "\"Fragment Mono\", ui-monospace, \"SFMono-Regular\", Consolas, monospace"
    fontSize: "0.75rem"
    fontWeight: 400
    lineHeight: "1rem"
    letterSpacing: "0.02em"
rounded:
  control: "0.625rem"
  panel: "1.5rem"
  pill: "9999px"
  media: "1.625rem"
spacing:
  step-1: "0.25rem"
  step-2: "0.5rem"
  step-3: "0.75rem"
  step-4: "1rem"
  step-5: "1.25rem"
  step-6: "1.5rem"
  step-8: "2rem"
  step-10: "2.5rem"
  step-12: "3rem"
  step-16: "4rem"
components:
  button-primary:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.surface}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    padding: "0.5rem 1.5rem"
    height: "2.5rem"
  button-primary-hover:
    backgroundColor: "{colors.inverse-surface}"
  button-secondary:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    padding: "0.5rem 1.5rem"
    height: "2.5rem"
  button-secondary-hover:
    backgroundColor: "{colors.subtle}"
  button-gradient-outline:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    padding: "0.5rem 1.5rem"
    height: "2.5rem"
  button-gradient-outline-hover:
    backgroundColor: "{colors.selected}"
  panel:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.panel}"
    padding: "{spacing.step-6}"
  field:
    backgroundColor: "{colors.field}"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "0.5rem 0.75rem"
    height: "2.75rem"
  status:
    backgroundColor: "{colors.subtle}"
    textColor: "{colors.muted}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    padding: "0.25rem 0.5rem"
---

# teekirol design and brand kit

## Overview

teekirol is a customer experience administration tool. The visual direction pairs large, regular-weight editorial serif headlines with a quiet sans-serif interface. White surfaces, near-black controls, and generous spacing keep the workspace calm. A magenta-to-yellow gradient gives the brand one expressive accent.

Use the lowercase **teekirol** text wordmark in ink. Lead workflow pages with the records and actions operators need. Write direct, outcome-led copy and substantiate product claims with evidence.

| Reference | Use it for |
| --- | --- |
| [Brand kit preview](docs/brand/index.html) | Open directly in a browser to see the visual system and workflow examples |
| [CSS tokens](apps/web/app/styles/tokens.css) | Consume `--teekirol-*` properties in implementation. Import this sheet once from the Remix root. |
| [Web root](apps/web/app/root.tsx) and [shared UI package](packages/ui/src/index.ts) | Attach global styles in the web app and place shared presentational React primitives in `packages/ui` |
| [Workflow data model](packages/db/prisma/schema.prisma) | Confirm status values, nullable timestamps, execution snapshots, and trace fields |

## Colors

Use white `canvas` and `surface`, near-white `subtle` for table headers, and `field` for inputs. Use `ink` for text and primary action fills, `muted` for secondary text, `divider` for structure, and `control-border` for input boundaries.

Use the `accent-gradient` from magenta through violet to yellow on an outline or a decorative element clear of body copy. Use the near-black pill for the dominant action. Indigo `focus` provides a legible keyboard outline and link color. Use the soft lavender `selected` with ink for current navigation.

Use `error` on invalid field borders and dark `danger` for its explanatory text. Use indigo for active progress, green for success, and amber for warnings. Pair each state with a visible label and its corresponding background.

## Typography

Use PP Cirka Regular for display headings at weight 400, with Georgia as the built-in fallback. Use 77px on roomy brand covers, 58px for major headlines, and 40px for compact display and section headings. Tight tracking belongs to the serif display roles.

Use ABC Ginto at weights 400 and 500 for interface text and controls. Use 20px for compact product titles, 16px for body copy, and 14px for button labels. Use 18px introductory copy where the measure supports it. The sans stack uses Inter when available, then the system sans. Use Fragment Mono at 12px for IDs and code, with system monospace as the fallback. Keep ordinary timestamps and counts in the sans with tabular numerals.

The standalone preview uses the declared fallback stacks when the reference fonts are absent. Add self-hosted font files through the app’s stylesheet when licensed files are available. [PP Cirka](https://pangrampangram.com/products/cirka) · [ABC Ginto](https://abcdinamo.com/typefaces/ginto)

## Layout

Use the spacing scale for consistent grouping. Cap content at 1280px with 24px desktop gutters and 16px narrow-screen gutters. Use generous vertical space around editorial covers, with up to 96px above and below. Keep operational pages compact. Keep controls related to one operation together. A route normally starts with its title and primary action, then controls for the main content, then a white work surface with a border and compact rows.

For an execution detail, place the workflow name and execution status near the top, followed by timestamps and the trace. Keep input, output, errors, and the saved definition available where the record supports those fields. Maintain the same reading order when stacking at narrow widths. Let action groups and filters wrap. Keep true tables semantic, with horizontal overflow contained in a labeled, keyboard-accessible table region when needed. Keep row identification and status easy to find in narrow views.

## Elevation & Depth

Use white surfaces and hairlines to group content at rest. Use `shadow-hairline` under navigation and `shadow-raised` for floating elements such as menus. Keep gradient accents separate from text surfaces and respect reduced-motion preferences wherever movement is used.

## Shapes

Use fully rounded pills for actions and compact status labels. Use 24px corners for panels, 26px for media frames, and 10px for fields. Use a light divider between table rows and keep borders and corners consistent within a component family.

## Components

| Pattern | Implementation guidance |
| --- | --- |
| Primary action | Use a 40px minimum near-black pill with a verb-led label such as “Create workflow”. Use a button for an operation and a link for navigation. |
| Secondary action | Use an ink-on-white pill with a neutral outline and a near-white hover. Use the gradient outline for an occasional brand-facing action. |
| Field | Provide a persistent label. Keep guidance and errors beside the field, associate them using `aria-describedby`, and apply `aria-invalid` on validation errors. |
| Navigation | Show the current location with `aria-current="page"`, the selected background, and an emphasized label. Give any icon-only action an accessible name. |
| Table | Use real headings and rows. Give sort buttons accessible names and apply `aria-sort` to the currently sorted column header when sorting is supported. Put an explicit link in the row for detail navigation. |
| Status | Use a non-interactive text badge. Keep execution status wording aligned with the schema and use the same mapping in lists and details. |
| Alert | Lead with what happened and follow with the next action the UI supports. Use destructive confirmation when an irreversible operation needs a deliberate decision. |

| Execution value | Visible label | Color pair |
| --- | --- | --- |
| `PENDING` | Pending | Muted on subtle |
| `RUNNING` | Running | Info on info background |
| `SUCCEEDED` | Succeeded | Success on success background |
| `FAILED` | Failed | Danger on danger background |
| `CANCELLED` | Cancelled | Muted on subtle |

Use a visible label and keep the triggering control in place during a pending action. Prevent duplicate submission where relevant. Keep form values after a recoverable error. For an empty execution list, use “No executions yet”. For a filtered empty list, name the active constraint or provide a clear-filters action. Show a local time or a labeled timezone for timestamps and describe a missing event as “Not started” or “Not finished” as appropriate. Use the saved definition when showing what a past execution ran.

Use sentence case for labels and plain language for recovery. “Enter a workflow name” works as a field error. “Couldn’t load executions. Try again.” works when the screen provides a retry action.

## Do's and Don'ts

- Start with the existing tokens and search `packages/ui` for a reusable primitive. When adding a durable role, update the CSS, this guide, and any affected preview example in the same change.
- Keep the accent gradient on outlines and decorative elements. Apply semantic colors to visible state labels.
- Verify representative populated, empty, pending, and error states when the feature can produce them. Check layout at narrow and wide widths, keyboard navigation, visible focus, and text contrast.
- Use sample data in previews and make the sample label visible. Ground product claims and state transitions in the corresponding implementation.
