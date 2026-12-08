# teekirol agent instructions

## Branch naming

- Name every new Git branch with the prefix `MichaelF/`.

## Web implementation

- Read [DESIGN.md](DESIGN.md) before changing the web UI, including interaction states and user-facing copy.
- Use the [brand kit preview](docs/brand/index.html) to see the visual patterns and [the CSS tokens](apps/web/app/styles/tokens.css) for implementation values.
- Look in `packages/ui` for a shared component before adding a variant. Keep Remix routes, data fetching, and product-specific composition in `apps/web`.
- Derive workflow and execution behavior from the implementation and schema. Examples in the kit illustrate presentation and use sample data.
