# KarmaSuite: what its plans hold

Only for work in KarmaSuite (the `karmasuite/karmasuite` repository). Where the plan's general template asks for "the project's own" files, commands and conventions, KarmaSuite's are the ones below. Each part names the place in the plan it fills; write it there as given. The rest of the plan is as the general template has it.

## Each phase, under "Changes Required:"

````markdown
#### Database Changes (if applicable)
**File**: `packages/prisma/prisma/schema.prisma`
**Changes**: [Summary of schema changes]

```prisma
// Specific schema modifications
// Remember: alphabetically order attributes, use @map("snake_case")
```

**Migration**:
```bash
cd packages/prisma && pnpm migrate:dev
```

#### API Changes (if applicable)
**File**: `apps/www/src/server/api/routers/[router].ts`
**Changes**: [Summary of tRPC procedure changes]

```typescript
// Specific code to add/modify
```

#### UI Changes (if applicable)
**File**: `apps/www/src/pages/[page].tsx` or `packages/react-components/...`
**Changes**: [Summary of UI changes]

```typescript
// Specific code to add/modify
```

#### Business Logic (if applicable)
**File**: `packages/engines/src/...`
**Changes**: [Summary of engine changes]

```typescript
// Specific code to add/modify
```
````

## Each phase, under "Automated Verification:"

Not text to copy: the commands an agent can run in KarmaSuite, for the items that need one named.

- Commands: `pnpm lint`, `pnpm test`, `pnpm build`
- Migrations: `cd packages/prisma && pnpm migrate:dev`

## "Testing Strategy", under "Unit Tests:"

```markdown
- Location: Co-located with implementation (e.g., `packages/engines/src/__tests__/`)
- Framework: Vitest
- Run: `cd [package] && pnpm test` or `TZ=UTC vitest run path/to/test.test.ts`
```

## The project's section, after "Testing Strategy"

The heading is "KarmaSuite-Specific Considerations", and the section is:

```markdown
## KarmaSuite-Specific Considerations

### Components to Use:
- Components from `packages/react-components`
- Follow Tailwind patterns from `packages/tailwind-config`

### Conventions:
- Use MathUtils.sum() for calculations
- Use dictionaries (objects) vs arrays for lookups
- Specify types with `.reduce<TYPE>()` for type safety
- Handle tRPC errors with `onError` callback
```

## "Database Migration Notes"

```markdown
[If applicable, how to handle existing data]
- Test database: `cd packages/prisma && pnpm migrate:reset:test`
- Dev database: `cd packages/prisma && pnpm migrate:dev`
```

## "External Integration Impacts"

```markdown
[If this affects QuickBooks, NetSuite, or Sage Intacct integrations]
```

## "Commit Message Format"

````markdown
All commits must follow Conventional Commits:
```
type(scope): (KAR-XXXX) description

Examples:
feat(GL): (KAR-1234) add DueDate field to QBO transaction
fix(engines): (KAR-1235) correct allocation calculation for multi-fund
refactor(prisma): (KAR-1236) alphabetize Organization model attributes
```
````
