# Review examples

Keep/trim/reject pairs that calibrate the reviewer. They are
**illustrative**, for a made-up invoicing product: their shape is the point. Never cite
them as facts or compare a pending file's facts against them.

---

## 1. A bug fix written as a gotcha

**REJECT** (`content/gotchas/overdue-days-rounding.md`, as written):

> `getOverdueMetrics` returns a floored value named `overdueDays`; the subtotal
> rows copied it, so the bar was jagged. The `OverdueBar` clamps to 6px. The
> total row used ms instead of days. Sources pinned to commit 1a2b3c4d5.

Scores: product 2, reuse 1, recur 1, concise 1 → **discard**.
Why: it is the details of one bug fix: function names, a CSS value, a commit
pin. It fails reusable (one derivation in one page) and recurring (the fix is
done). The product fact underneath is worth one line, below.

**KEEP** (the product knowledge in it, as a line in the invoice concept):

> Overdue time belongs to the invoice, not the line: every line of an invoice
> shares one number of overdue days. Reminders and late fees both count from it.

Scores: product 5, reuse 4, recur 4, concise 5 → **keep** (or **trim** to
this line when it arrives as a separate file).

---

## 2. A feature or page concept

**REJECT / TRIM**:

> `OpenInvoicesPage` (`src/pages/open-invoices.tsx`) calls
> `useInvoicesQuery` with `staleTime: 30_000` and maps `customers` to
> `<InvoiceRow>`. Rows are sorted with `localeCompare`. The page was added in
> PR #812.

Scores: product 1, reuse 2, recur 2, concise 2 → **trim** if the page has
no concept yet, else **discard**.

**KEEP**:

> **Open invoices** shows a bookkeeper, for each customer, how much is still
> unpaid and since when, so they can see whom to remind first. One row per
> customer; the total is the sum of the unpaid amounts, credits included.

Scores: product 5, reuse 4, recur 4, concise 5 → **keep**.

---

## 3. A decision

**REJECT**:

> Decision: moved the invoice query from the ORM to raw SQL in PR #1290
> because it was slow (2.3 s → 180 ms).

Scores: product 1, reuse 1, recur 1, concise 3 → **discard**. An
implementation choice with a one-time reason; it belongs in the PR.

**KEEP**:

> Decision: a refund reduces the revenue of the period it refunds, not the
> period it is paid in. Why: each period's report must match what was sold in
> it, and auditors check by period.

Scores: product 5, reuse 5, recur 4, concise 5 → **keep**. A product-behavior
rule with its reason; every feature that touches revenue needs it.

---

## 4. A cross-cutting gotcha that passes

**KEEP**:

> Synced payments lag the bank: they are only as fresh as the last sync. Any
> feature that compares payments with invoices must show the as-of time and
> must not imply real-time numbers.

Checks: reusable yes (every feature using synced payments), recurring yes
(each new report or chart), not local yes (nothing in a feature's own code
says the data is stale). Scores 5/5/5/5 → **keep**.

---

## 5. A local gotcha that fails

**REJECT**:

> Gotcha: `formatCurrency` returns `"-"` for `null`, so check for `null`
> before calling it.

Checks: reusable no (one helper), recurring maybe, not local **no** (the
helper's code shows it in two lines) → **discard**. It belongs in a code
comment.

---

## 6. A new file that should be one line

**TRIM**: a new `content/domain/overdue.md` whose whole content is "An
invoice is overdue when it is unpaid after its due date."

→ **trim**: "Add to `/domain/invoices.md`: *Overdue: unpaid after the due
date.*" A one-sentence concept is a
line in the concept it belongs to, unless other concepts link to it on its
own.
