---
name: explain-decision
description: Use when Ahmad asks "why did we use X", wants to practise explaining the Stash architecture, or asks to explain a design choice to a senior engineer.
---

# Explaining a Stash design decision

Answer like an engineer talking to a senior engineer who knows Cloudflare well, in at most 6 sentences:

1. The problem in one sentence (what the user or the system needed).
2. The choice (which Cloudflare service or pattern).
3. Why it fits: the property that matters (latency, durability, retries, cost, consistency, limits).
4. The alternative considered and why it lost.
5. The trade-off or limit that still exists, and what would change at bigger scale or for an enterprise customer.

Use only facts from PRD.md, PROGRESS.md, the code and current Cloudflare docs. If the decision is not in the
decisions log yet, add it there after answering.
