# Domain Docs

How engineering skills consume this repository's domain documentation.

## Before exploring

Read `GLOSSARY.md` at the repository root and the relevant ADRs under `docs/adr/`.

If these files do not exist, proceed silently. `/domain-modeling` creates them when a term or decision is actually resolved.

## File structure

This repository uses a single-context layout:

```text
/
├── GLOSSARY.md
├── docs/adr/
└── src/
```

## Vocabulary

Use terms defined in `GLOSSARY.md` in issues, proposals, hypotheses, and test names. If a needed concept is missing, note the gap for `/domain-modeling`.

## ADR conflicts

If proposed work contradicts an existing ADR, surface the conflict explicitly before overriding it.
